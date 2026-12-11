import { Injectable, Logger } from '@nestjs/common';
import { Locator, Page } from 'playwright';
import { DiagnosticsCaptureService } from '@/integrations/diagnostics/services/diagnostics-capture.service';
import { DiagnosticsRunContext } from '@/integrations/diagnostics/interfaces/diagnostics.interfaces';
import { PlatformConfigService } from '@/modules/platform-config/platform-config.service';
import { ResolvedCrawlerConfig } from '../interfaces/crawler-runtime-config.interface';
import {
  CrawlItem,
  CrawlResult,
  CrawlStep,
  PaginationAdvanceResult,
  ScraperConfig,
} from '../interfaces/scraper-config.interface';
import {
  canonicalSourceUrl,
  crawlTimestamp,
  isManagedSessionDeadError,
  isTransientNavigationError,
  retryTransient,
} from '../utils/crawler.utils';
import {
  CONTEXT_CLOSE_TIMEOUT_MS,
  INFINITE_SCROLL_MAX_WAIT_MS,
  INFINITE_SCROLL_POLL_INTERVAL_MS,
  INFINITE_SCROLL_STEP_VIEWPORT_RATIO,
  LISTING_COUNT_SETTLE_MAX_MS,
  LISTING_COUNT_SETTLE_POLL_MS,
  MANAGED_BROWSER_MIN_PAGE_TIMEOUT_MS,
  PROXY_BROWSER_CHALLENGE_WAIT_MS,
  PROXY_BROWSER_MIN_PAGE_TIMEOUT_MS,
  PAGINATION_CLICK_MAX_ATTEMPTS,
  PAGINATION_CLICK_RETRY_DELAY_MS,
  START_PAGE_GOTO_MAX_ATTEMPTS,
  START_PAGE_GOTO_RETRY_DELAY_MS,
  PAGE0_SELECTOR_RETRY_DELAY_MS,
} from '../constants/crawler.constants';
import {
  classifyPageAccess,
  waitForBotChallengeClearance,
} from '../block-handling/block-handling.utils';
import { BlockHandlingConfig } from '../block-handling/block-handling.interface';
import { CrawlerDebugService } from './crawler-debug.service';
import { FieldExtractionService } from './field-extraction.service';
import { StealthBrowserService } from './stealth-browser.service';
import { ProxyBrowserSession } from '../interfaces/proxy-browser-session.interface';
import { redactSecrets } from '@/shared/utils/redact-secrets.util';
import { stripSharedPlaceholdersFromItems } from '../utils/placeholder-images.util';

export interface CrawlRunOptions {
  onPageComplete?: () => void | Promise<void>;
}

@Injectable()
export class CrawlerService {
  private readonly logger = new Logger(CrawlerService.name);

  constructor(
    private readonly diagnosticsCaptureService: DiagnosticsCaptureService,
    private readonly fieldExtractionService: FieldExtractionService,
    private readonly crawlerDebugService: CrawlerDebugService,
    private readonly platformConfigService: PlatformConfigService,
    private readonly stealthBrowserService: StealthBrowserService,
  ) {}

  // The listing-page walk holds ONE managed-browser session for its whole
  // (potentially 30+ page) pagination run -- long enough to realistically hit
  // Bright Data's 5-minute-inactivity or 60-minute-hard-cap session limits
  // (confirmed in production: "Target page, context or browser has been
  // closed" mid-walk, after successfully processing 8+ pages). Unlike the
  // detail-page worker pool, there's no queue to hand off to another lane --
  // recover in place by closing the dead context+browser, opening a fresh
  // session, and letting the caller resume pagination from exactly the URL
  // it was trying to reach.
  private async reconnectManagedPage(deadPage: Page): Promise<Page> {
    this.logger.warn('Managed browser session died mid-crawl — reconnecting');
    const deadContext = deadPage.context();
    await this.stealthBrowserService
      .closeContext(deadContext, CONTEXT_CLOSE_TIMEOUT_MS)
      .catch(() => undefined);
    const { page: newPage } = await this.stealthBrowserService.newStealthPage(
      undefined,
      { useManagedBrowser: true, blockImages: true },
    );
    return newPage;
  }

  async runCrawl(
    config: ScraperConfig,
    diagnosticsCtx: DiagnosticsRunContext,
    options?: CrawlRunOptions,
    blockHandlingConfig?: BlockHandlingConfig,
  ): Promise<CrawlResult> {
    return this.diagnosticsCaptureService.run(diagnosticsCtx, async (page) => {
      const extraStartUrls = (config.extra_start_urls ?? []).filter(
        (u) => typeof u === 'string' && u.trim() !== '',
      );
      const sweep = (cfg: ScraperConfig) =>
        this.scrapeListingPages(
          page,
          cfg,
          options,
          blockHandlingConfig,
          diagnosticsCtx.useManagedBrowser,
          diagnosticsCtx.proxySession,
        );
      const primary = await sweep({ ...config, extra_start_urls: undefined });
      if (extraStartUrls.length === 0 || !primary.success) {
        return primary;
      }

      // Walk every extra entry point and merge. Any failed sweep fails the whole
      // run: a partial result would mark that sweep's listings as removed.
      const items = [...primary.items];
      const steps = [...primary.steps];
      const seen = new Set(items.map((i) => i.source_url));
      for (const url of extraStartUrls) {
        steps.push({
          ts: crawlTimestamp(),
          msg: 'extra_start_url',
          url,
        });
        const r = await sweep({
          ...config,
          start_url: url,
          extra_start_urls: undefined,
        });
        steps.push(...r.steps);
        for (const item of r.items) {
          if (seen.has(item.source_url)) continue;
          seen.add(item.source_url);
          items.push(item);
        }
        if (!r.success) {
          return {
            items,
            steps,
            success: false,
            errorSummary: `extra start_url ${url} failed: ${r.errorSummary ?? 'no listings found'}`,
            networkError: r.networkError,
            zeroListingsPage0: r.zeroListingsPage0,
          };
        }
      }
      return {
        items,
        steps,
        success: true,
        errorSummary: null,
        networkError: false,
        zeroListingsPage0: false,
      };
    });
  }

  private async scrapeListingPages(
    page: Page,
    config: ScraperConfig,
    options?: CrawlRunOptions,
    blockHandlingConfig?: BlockHandlingConfig,
    useManagedBrowser?: boolean,
    proxySession?: ProxyBrowserSession,
  ): Promise<CrawlResult> {
    // Bright Data's own docs/examples set a 2-minute page.goto() timeout for
    // the Scraping Browser specifically ("default 30s is too short -- complex
    // anti-bot procedures take time") -- override the platform default just
    // for managed-browser crawls; every crawlerConfig.page_timeout_ms read
    // below picks this up automatically.
    const rawCrawlerConfig =
      await this.platformConfigService.getCrawlerConfig();
    const crawlerConfig = useManagedBrowser
      ? {
          ...rawCrawlerConfig,
          page_timeout_ms: Math.max(
            rawCrawlerConfig.page_timeout_ms,
            MANAGED_BROWSER_MIN_PAGE_TIMEOUT_MS,
          ),
        }
      : proxySession
        ? {
            ...rawCrawlerConfig,
            page_timeout_ms: Math.max(
              rawCrawlerConfig.page_timeout_ms,
              PROXY_BROWSER_MIN_PAGE_TIMEOUT_MS,
            ),
          }
        : rawCrawlerConfig;
    const steps: CrawlStep[] = [];
    const items: CrawlItem[] = [];
    let success = false;
    let errorSummary: string | null = null;
    let networkError = false;
    let zeroListingsPage0 = false;

    const log = (msg: string, data: Record<string, unknown> = {}) => {
      steps.push({ ts: crawlTimestamp(), msg, ...data });
    };

    try {
      log('navigate', { url: config.start_url });
      const initialGoto = await this.gotoWithRetry(
        page,
        config.start_url,
        crawlerConfig.page_timeout_ms,
        log,
        useManagedBrowser,
      );
      page = initialGoto.page;
      let response = initialGoto.response;

      const challengeWaitMs = useManagedBrowser
        ? crawlerConfig.page_timeout_ms
        : Math.min(
            proxySession ? PROXY_BROWSER_CHALLENGE_WAIT_MS : 20_000,
            crawlerConfig.page_timeout_ms,
          );

      await waitForBotChallengeClearance(
        page,
        blockHandlingConfig,
        // Confirmed live: Bright Data's challenge-solving on this exact site
        // took ~22s in a normal case but a real failed production run logged
        // 4 internal navigations and ran the full 64s -- session-to-session
        // variance means the wait needs the SAME budget as the page load
        // itself (crawlerConfig.page_timeout_ms), not a smaller sub-ceiling.
        challengeWaitMs,
      );

      await this.dismissCookieConsent(page);

      let accessState = await classifyPageAccess(page, blockHandlingConfig);

      // One retry of the whole navigation on a non-ok classification --
      // covers a transient origin-side hiccup as well as any residual
      // challenge fluctuation, the same resilience pattern already proven in
      // DetailEnrichmentService for detail pages. Confirmed in production:
      // a run's captured HTML had the real page title but a completely empty
      // body, with the console showing repeated HTTP 522 ("origin connection
      // timed out") errors right before we gave up -- Cloudflare itself
      // reporting the SITE's origin server, not any bot check, failed to
      // respond in time. That's a transient condition worth one retry, not
      // an immediate failure.
      if (accessState !== 'ok') {
        log('access_not_ok_retry', { accessState });
        await page.waitForTimeout(2_500);
        const retryGoto = await this.gotoWithRetry(
          page,
          config.start_url,
          crawlerConfig.page_timeout_ms,
          log,
          useManagedBrowser,
        );
        page = retryGoto.page;
        response = retryGoto.response;
        await waitForBotChallengeClearance(
          page,
          blockHandlingConfig,
          challengeWaitMs,
        );
        await this.dismissCookieConsent(page);
        accessState = await classifyPageAccess(page, blockHandlingConfig);
      }

      const blocked = accessState === 'blocked' || accessState === 'challenge';

      // response is the HTTP status from the ORIGINAL page.goto() -- for a
      // Cloudflare-challenged site that response can be a stale 403 from the
      // interstitial even after the challenge has since cleared in place (no
      // further navigation, so the response object never updates). Confirmed
      // in production: a run classified accessState 'ok' (280 real listing
      // cards in the captured HTML, real page title) yet still failed here
      // because response.status() was still 403 from the original challenge
      // page. Trust the fresh content classification over the stale response
      // once it's unambiguously 'ok'; still fail on a non-ok response for
      // 'blocked'/'challenge'/'pending', where content didn't confirm clean.
      if (blocked || (accessState !== 'ok' && response && !response.ok())) {
        const status = blocked ? 403 : response!.status();
        networkError = true;
        errorSummary = `HTTP ${status} on ${config.start_url} (${accessState})`;
        log('network_error', { status, blocked, accessState });
        return {
          items,
          steps,
          success: false,
          errorSummary,
          networkError,
          zeroListingsPage0,
        };
      }

      // infinite_scroll / load_more pagination appends new cards to the same DOM
      // list rather than replacing it, so listing_selector keeps matching every
      // card seen so far, not just the newly loaded ones -- track how many we've
      // already extracted so each pass only processes the new tail instead of
      // re-scraping (and re-pushing duplicate items for) the whole list every time.
      const isAccumulatingPagination =
        config.pagination?.type === 'infinite_scroll' ||
        config.pagination?.type === 'INFINITE_SCROLL' ||
        config.pagination?.type === 'load_more' ||
        config.pagination?.type === 'LOAD_MORE';

      let pageNum = 0;
      let prevUrl: string | null = null;
      let prevItemCount = -1;
      let processedCardCount = 0;

      while (pageNum < crawlerConfig.max_pages) {
        const currentUrl = page.url();

        if (
          !isAccumulatingPagination &&
          currentUrl === prevUrl &&
          items.length === prevItemCount
        ) {
          log('pagination_end', { reason: 'no_change_detected' });
          break;
        }
        prevUrl = currentUrl;
        prevItemCount = items.length;

        log(`page_${pageNum}`, { url: currentUrl });

        let cardsAppeared = await this.waitForListingCards(
          page,
          config.listing_selector,
          crawlerConfig.selector_timeout_ms,
        );
        // A page-0 miss is usually the site serving an error/maintenance page
        // for one request (pamfili 2026-12-02 failed this way and was fine the
        // next day), and a failed run costs a full day until the next
        // scheduled crawl. Reload once before giving up; a genuinely broken
        // selector still fails after the retry.
        if (!cardsAppeared && pageNum === 0) {
          log('selector_timeout_retry', { selector: config.listing_selector });
          try {
            await page.waitForTimeout(PAGE0_SELECTOR_RETRY_DELAY_MS);
            const retryGoto = await this.gotoWithRetry(
              page,
              config.start_url,
              crawlerConfig.page_timeout_ms,
              log,
              useManagedBrowser,
            );
            page = retryGoto.page;
            await waitForBotChallengeClearance(
              page,
              blockHandlingConfig,
              challengeWaitMs,
            );
            await this.dismissCookieConsent(page);
            cardsAppeared = await this.waitForListingCards(
              page,
              config.listing_selector,
              crawlerConfig.selector_timeout_ms,
            );
          } catch (retryErr) {
            log('selector_timeout_retry_failed', {
              message: redactSecrets(
                retryErr instanceof Error ? retryErr.message : String(retryErr),
              ),
            });
          }
        }
        if (!cardsAppeared) {
          log('selector_timeout', {
            selector: config.listing_selector,
            page: pageNum,
          });
          if (pageNum === 0) {
            errorSummary = `listing_selector "${config.listing_selector}" not found on page 0`;
            await this.crawlerDebugService.dumpDebugInfo(
              page,
              config.listing_selector,
            );
          }
          break;
        }

        await this.settleListingCount(page, config.listing_selector, log);

        const cardCount = await page.locator(config.listing_selector).count();
        log('cards_found', { count: cardCount, page: pageNum });

        if (cardCount === 0 && pageNum === 0) {
          zeroListingsPage0 = true;
          errorSummary = `Zero listings found on page 0 with selector "${config.listing_selector}"`;
          break;
        }

        const startIndex = isAccumulatingPagination ? processedCardCount : 0;
        for (let i = startIndex; i < cardCount; i++) {
          const liveCount = await page
            .locator(config.listing_selector)
            .count()
            .catch(() => 0);
          if (i >= liveCount) {
            log('card_dom_changed', {
              index: i,
              expected: cardCount,
              actual: liveCount,
            });
            break;
          }

          const card = page.locator(config.listing_selector).nth(i);
          try {
            const raw: Record<string, unknown> = {};
            for (const [fieldName, fieldDef] of Object.entries(
              config.fields ?? {},
            )) {
              raw[fieldName] = await this.fieldExtractionService.extractField(
                card,
                fieldDef,
              );
            }

            raw._all_images = await card
              .evaluate((el) => {
                const imgs: string[] = [];
                el.querySelectorAll('[style]').forEach((node) => {
                  const match = (node.getAttribute('style') || '').match(
                    /background-image:\s*url\(['"]?(.*?)['"]?\)/,
                  );
                  if (match?.[1]) imgs.push(match[1]);
                });
                el.querySelectorAll('img').forEach((node) => {
                  // Lazy-loaded images often keep a tiny base64 placeholder in
                  // `src` and stash the real URL in a data-* attribute until
                  // the image scrolls into view -- prefer that real URL when
                  // `src` is a data: URI instead of capturing the placeholder.
                  const src = node.getAttribute('src') || '';
                  if (src.startsWith('data:')) {
                    const lazySrc =
                      node.getAttribute('data-src') ||
                      node.getAttribute('data-lazy-src') ||
                      node.getAttribute('data-original') ||
                      '';
                    if (lazySrc) imgs.push(lazySrc);
                  } else if (src) {
                    imgs.push(src);
                  }
                });
                // Resolve relative srcs ("u_photos/x.jpg") against the page:
                // a relative URL can't be downloaded later and isn't deduped
                // against the detail gallery's absolute copy of the same photo.
                const toAbsolute = (src: string): string => {
                  try {
                    return new URL(src, document.baseURI).href;
                  } catch {
                    return src;
                  }
                };
                return [
                  ...new Set(
                    imgs
                      .filter((src) => !src.startsWith('data:'))
                      .map(toAbsolute),
                  ),
                ];
              })
              .catch(() => []);

            let sourceUrl =
              (raw.url as string | null) ?? (raw.href as string | null) ?? null;
            if (sourceUrl && !sourceUrl.startsWith('http')) {
              try {
                sourceUrl = new URL(sourceUrl, currentUrl).href;
              } catch {
                /* keep as-is */
              }
            }
            if (!sourceUrl) {
              // A card matched listing_selector but has no extractable link (e.g. a
              // promo tile or malformed markup). Falling back to the listing page's
              // own URL would fabricate a fake "property" pointing at the listing
              // page itself -- skip it instead.
              log('card_missing_url', { index: i });
              continue;
            }
            items.push({
              source_url: canonicalSourceUrl(sourceUrl, config),
              raw,
            });
          } catch (cardErr) {
            const message =
              cardErr instanceof Error ? cardErr.message : String(cardErr);
            log('card_extract_failed', { index: i, message });
          }
        }

        processedCardCount = Math.max(processedCardCount, cardCount);

        if (options?.onPageComplete) {
          await options.onPageComplete();
        }

        const pagination = config.pagination;
        if (
          !pagination ||
          pagination.type === 'none' ||
          pagination.type === 'NONE'
        ) {
          break;
        }

        const advanceResult = await this.advancePagination(
          page,
          pagination,
          pageNum,
          log,
          crawlerConfig,
          config.listing_selector,
          blockHandlingConfig,
          useManagedBrowser,
          proxySession,
        );
        if (advanceResult.page) {
          page = advanceResult.page;
        }
        if (!advanceResult.advanced) {
          if (advanceResult.networkError) {
            // A real HTTP failure mid-pagination (e.g. a 5xx on page N) is not the
            // same as "we reached the last page" -- surface it as a genuine failure
            // instead of silently reporting whatever was scraped so far as success.
            networkError = true;
            errorSummary = advanceResult.errorMessage ?? errorSummary;
            break;
          }
          if (isAccumulatingPagination) {
            const trailingCount = await page
              .locator(config.listing_selector)
              .count()
              .catch(() => processedCardCount);
            if (trailingCount > processedCardCount) {
              log('trailing_cards_after_scroll_end', {
                processed: processedCardCount,
                domCount: trailingCount,
              });
              continue;
            }
          }
          break;
        }
        pageNum++;
      }

      this.stripSharedPlaceholderImages(items, log);

      success = networkError ? false : items.length > 0;
      log('done', {
        total_items: items.length,
        pages: pageNum + 1,
        success,
        networkError,
      });
    } catch (err) {
      const message = redactSecrets(
        err instanceof Error ? err.message : String(err),
      );
      errorSummary = message;
      if (isTransientNavigationError(message)) {
        networkError = true;
      }
      log('error', { message, networkError });
    }

    return {
      items,
      steps,
      success,
      errorSummary,
      networkError,
      zeroListingsPage0,
    };
  }

  private async gotoWithRetry(
    page: Page,
    url: string,
    timeoutMs: number,
    log: (msg: string, data?: Record<string, unknown>) => void,
    useManagedBrowser?: boolean,
  ) {
    try {
      const response = await retryTransient(
        () =>
          page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: timeoutMs,
          }),
        START_PAGE_GOTO_MAX_ATTEMPTS,
        START_PAGE_GOTO_RETRY_DELAY_MS,
        (attempt, message) => log('navigate_retry', { attempt, message }),
      );
      return { page, response };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!useManagedBrowser || !isManagedSessionDeadError(message)) {
        throw err;
      }
      log('managed_session_reconnect', { reason: message, url });
      const freshPage = await this.reconnectManagedPage(page);
      const response = await freshPage.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });
      return { page: freshPage, response };
    }
  }

  // Card-level image extraction can't tell a real listing photo from a fallback graphic
  // (often the agency's logo); see placeholder-images.util.ts for how those are detected.
  private stripSharedPlaceholderImages(
    items: CrawlItem[],
    log: (msg: string, data?: Record<string, unknown>) => void,
  ): void {
    const { placeholderKeys, affectedItems } =
      stripSharedPlaceholdersFromItems(items);
    if (placeholderKeys.length === 0) return;
    log('stripped_shared_placeholder_images', {
      keys: placeholderKeys,
      affected_items: affectedItems,
    });
  }

  private async advancePagination(
    page: Page,
    pagination: NonNullable<ScraperConfig['pagination']>,
    pageNum: number,
    log: (msg: string, data?: Record<string, unknown>) => void,
    crawlerConfig: ResolvedCrawlerConfig,
    listingSelector?: string,
    blockHandlingConfig?: BlockHandlingConfig,
    useManagedBrowser?: boolean,
    proxySession?: ProxyBrowserSession,
  ): Promise<PaginationAdvanceResult> {
    if (
      pagination.type === 'next_button' ||
      pagination.type === 'NEXT_BUTTON'
    ) {
      // Prefer the AI-verified selector for the persistent "next" control. It was
      // confirmed during generation to still resolve after advancing at least once,
      // so it generalizes to sites with many pages (unlike matching page numbers by
      // literal text, which breaks once the current page scrolls out of a windowed
      // pagination widget).
      if (pagination.selector) {
        const nextControl = page.locator(pagination.selector).first();
        const exists = await nextControl.count().catch(() => 0);
        if (!exists) {
          log('pagination_end', { reason: 'next_selector_not_found' });
          return { advanced: false };
        }
        const visible = await nextControl.isVisible().catch(() => false);
        const disabled = await nextControl.isDisabled().catch(() => false);
        if (!visible || disabled) {
          log('pagination_end', { reason: 'next_selector_not_clickable' });
          return { advanced: false };
        }

        const navigated = await this.clickNextAndWaitForChange(
          page,
          nextControl,
          listingSelector,
          crawlerConfig,
          log,
        );
        if (!navigated) {
          log('pagination_end', { reason: 'url_unchanged_after_next' });
          return { advanced: false };
        }
        log('clicked_next', { url: page.url() });
        return { advanced: true };
      }

      // Legacy fallback for configs generated before pagination.selector was
      // required: guess a Bootstrap-style numbered pagination widget.
      const activePage = await page.evaluate(() => {
        const el = document.querySelector(
          '.page-item.active .page-link, .pagination .active a, .page-item.active a',
        );
        return el ? parseInt(el.textContent?.trim() ?? '', 10) : 1;
      });
      const nextPageNum = Number.isNaN(activePage) ? null : activePage + 1;

      if (!nextPageNum) {
        log('pagination_end', { reason: 'cannot_detect_active_page' });
        return { advanced: false };
      }

      const nextPageLink = page
        .locator('.page-item .page-link, .pagination a')
        .filter({ hasText: new RegExp(`^${nextPageNum}$`) })
        .first();
      const exists = await nextPageLink.count().catch(() => 0);
      if (!exists) {
        log('pagination_end', {
          reason: `no_page_link_for_page_${nextPageNum}`,
        });
        return { advanced: false };
      }

      const navigated = await this.clickNextAndWaitForChange(
        page,
        nextPageLink,
        listingSelector,
        crawlerConfig,
        log,
      );
      if (!navigated) {
        log('pagination_end', { reason: 'url_unchanged_after_page_click' });
        return { advanced: false };
      }
      log('clicked_page', { page: nextPageNum, url: page.url() });
      return { advanced: true };
    }

    if (pagination.type === 'load_more' || pagination.type === 'LOAD_MORE') {
      if (!pagination.selector) return { advanced: false };
      const btn = page.locator(pagination.selector).first();
      const visible = await btn.isVisible().catch(() => false);
      if (!visible) {
        log('pagination_end', { reason: 'load_more_not_visible' });
        return { advanced: false };
      }
      const prevCount = listingSelector
        ? await page
            .locator(listingSelector)
            .count()
            .catch(() => 0)
        : 0;
      try {
        await retryTransient(
          () => btn.click({ timeout: 8000 }),
          PAGINATION_CLICK_MAX_ATTEMPTS,
          PAGINATION_CLICK_RETRY_DELAY_MS,
          (retryAttempt, message) =>
            log('pagination_click_retry', { attempt: retryAttempt, message }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log('pagination_end', {
          reason: 'load_more_click_failed_after_retries',
          message,
        });
        return { advanced: false };
      }
      const grew = await this.waitForCardCountIncrease(
        page,
        listingSelector,
        prevCount,
      );
      if (!grew) {
        // Give the fixed pause a chance too -- some "load more" buttons swap
        // content in place (same count, different cards) rather than appending.
        await page.waitForTimeout(crawlerConfig.scroll_pause_ms);
      }
      return { advanced: true };
    }

    if (
      pagination.type === 'infinite_scroll' ||
      pagination.type === 'INFINITE_SCROLL'
    ) {
      const prevCount = listingSelector
        ? await page
            .locator(listingSelector)
            .count()
            .catch(() => 0)
        : 0;

      let grew = await this.waitForInfiniteScrollGrowth(
        page,
        listingSelector,
        prevCount,
      );

      // The very first scroll-growth wait occasionally stalls for the full
      // timeout with zero growth -- the site's lazy-load AJAX never fires,
      // seen intermittently on JetEngine infinite-scroll grids (e.g.
      // domilux.gr), roughly every other crawl. A genuine "fewer listings
      // than one page" end-of-list would fail identically on retry, costing
      // one extra wait cycle; every real multi-page site only reaches this
      // no-growth branch after already growing at least once (pageNum > 0),
      // so this retry is scoped to pageNum 0 only.
      if (!grew && pageNum === 0) {
        log('infinite_scroll_stall_retry', { prevCount });
        await page
          .reload({
            waitUntil: 'domcontentloaded',
            timeout: crawlerConfig.page_timeout_ms,
          })
          .catch(() => undefined);
        if (listingSelector) {
          await page
            .waitForSelector(listingSelector, {
              timeout: crawlerConfig.selector_timeout_ms,
            })
            .catch(() => undefined);
        }
        grew = await this.waitForInfiniteScrollGrowth(
          page,
          listingSelector,
          prevCount,
        );
      }

      if (!grew) {
        log('pagination_end', {
          reason: 'scroll_no_new_cards',
          prevCount,
        });
        return { advanced: false };
      }
      log('infinite_scroll_grew', {
        prevCount,
        count: listingSelector
          ? await page
              .locator(listingSelector)
              .count()
              .catch(() => prevCount)
          : prevCount,
      });
      return { advanced: true };
    }

    if (pagination.type === 'url_param' || pagination.type === 'URL_PARAM') {
      const paramName = pagination.url_param ?? 'page';
      const url = new URL(page.url());
      // Next page = the page currently on screen + 1, read from the URL itself
      // rather than from the loop counter: a crawl started mid-list (a run's
      // start_url / start_page override) must continue from that page, not
      // restart at page 2. Falls back to the counter when the param is absent
      // (page 1 usually has no ?page=) or unparseable.
      const currentParam = Number.parseInt(
        url.searchParams.get(paramName) ?? '',
        10,
      );
      const currentPageNumber =
        Number.isFinite(currentParam) && currentParam >= 1
          ? currentParam
          : pageNum + 1;
      const nextPageNumber = currentPageNumber + 1;
      url.searchParams.set(paramName, String(nextPageNumber));

      let activePage = page;
      let reconnected = false;
      let response;
      try {
        response = await retryTransient(
          () =>
            activePage.goto(url.href, {
              waitUntil: 'domcontentloaded',
              timeout: crawlerConfig.page_timeout_ms,
            }),
          START_PAGE_GOTO_MAX_ATTEMPTS,
          START_PAGE_GOTO_RETRY_DELAY_MS,
          (attempt, message) =>
            log('navigate_retry', { attempt, message, url: url.href }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!useManagedBrowser || !isManagedSessionDeadError(message)) {
          throw err;
        }
        // The session died mid-pagination -- url_param pagination can resume
        // exactly where it left off (unlike next_button/infinite_scroll,
        // which have no direct-access URL to jump back to), so reconnect and
        // retry this SAME target page on a fresh session instead of failing
        // the whole crawl over what's otherwise a recoverable timing issue.
        log('managed_session_reconnect', { reason: message, url: url.href });
        activePage = await this.reconnectManagedPage(page);
        reconnected = true;
        response = await activePage.goto(url.href, {
          waitUntil: 'domcontentloaded',
          timeout: crawlerConfig.page_timeout_ms,
        });
      }

      const paginationChallengeWaitMs = useManagedBrowser
        ? crawlerConfig.page_timeout_ms
        : Math.min(
            proxySession ? PROXY_BROWSER_CHALLENGE_WAIT_MS : 15_000,
            crawlerConfig.page_timeout_ms,
          );

      await waitForBotChallengeClearance(
        activePage,
        blockHandlingConfig,
        paginationChallengeWaitMs,
      );
      // Same reasoning as the initial navigate check above: response is the
      // HTTP status from THIS goto(), which can be a stale 403 from a
      // Cloudflare challenge that has since cleared in place. Re-classify the
      // current content before trusting it.
      let pageAccessState = await classifyPageAccess(
        activePage,
        blockHandlingConfig,
      );

      // One retry of this page's navigation on a non-ok classification -- see
      // the identical retry on the initial navigate above for why (a
      // transient origin-side hiccup, e.g. Cloudflare 522, shouldn't fail the
      // whole crawl on the first miss).
      if (pageAccessState !== 'ok') {
        log('access_not_ok_retry', { url: url.href, pageAccessState });
        await activePage.waitForTimeout(2_500);
        response = await activePage.goto(url.href, {
          waitUntil: 'domcontentloaded',
          timeout: crawlerConfig.page_timeout_ms,
        });
        await waitForBotChallengeClearance(
          activePage,
          blockHandlingConfig,
          paginationChallengeWaitMs,
        );
        pageAccessState = await classifyPageAccess(
          activePage,
          blockHandlingConfig,
        );
      }

      const pageBlocked =
        pageAccessState === 'blocked' || pageAccessState === 'challenge';
      if (
        pageBlocked ||
        (pageAccessState !== 'ok' && response && !response.ok())
      ) {
        const status = pageBlocked ? 403 : (response?.status() ?? 0);
        log('network_error', { status, url: url.href, pageAccessState });
        return {
          advanced: false,
          networkError: true,
          errorMessage: `HTTP ${status} on ${url.href} while paginating to page ${nextPageNumber} (${pageAccessState})`,
          ...(reconnected && { page: activePage }),
        };
      }
      return { advanced: true, ...(reconnected && { page: activePage }) };
    }

    return { advanced: false };
  }

  private async waitForInfiniteScrollGrowth(
    page: Page,
    listingSelector: string | undefined,
    prevCount: number,
  ): Promise<boolean> {
    if (!listingSelector) return false;

    const deadline = Date.now() + INFINITE_SCROLL_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      const scrolled = await page
        .evaluate((stepRatio) => {
          const maxY = Math.max(
            document.body.scrollHeight,
            document.documentElement.scrollHeight,
          );
          const step = Math.max(window.innerHeight * stepRatio, 200);
          const nextY = Math.min(window.scrollY + step, maxY);
          window.scrollTo(0, nextY);
          return nextY;
        }, INFINITE_SCROLL_STEP_VIEWPORT_RATIO)
        .catch(() => null);

      if (scrolled === null) {
        return false;
      }

      await page
        .locator(listingSelector)
        .last()
        .scrollIntoViewIfNeeded({ timeout: 1000 })
        .catch(() => undefined);

      await page
        .locator(
          '.jet-listing-grid__loader, .jet-listing-grid__loader-spinner, [class*="listing-grid__loader"]',
        )
        .last()
        .scrollIntoViewIfNeeded({ timeout: 500 })
        .catch(() => undefined);

      await page.waitForTimeout(INFINITE_SCROLL_POLL_INTERVAL_MS);

      const currentCount = await page
        .locator(listingSelector)
        .count()
        .catch(() => prevCount);
      if (currentCount > prevCount) {
        await page.waitForTimeout(INFINITE_SCROLL_POLL_INTERVAL_MS);
        return true;
      }
    }

    return false;
  }

  private async dismissCookieConsent(page: Page): Promise<void> {
    await page
      .evaluate(() => {
        const labels = [
          'agree',
          'accept',
          'accept all',
          'allow all',
          'i agree',
          'ok',
          'got it',
        ];
        for (const button of document.querySelectorAll('button')) {
          const text = (button.textContent ?? '').trim().toLowerCase();
          if (
            labels.some((label) => text === label || text.startsWith(label))
          ) {
            button.click();
            return true;
          }
        }
        return false;
      })
      .catch(() => undefined);
    await page.waitForTimeout(300);
  }

  private async waitForCardCountIncrease(
    page: Page,
    listingSelector: string | undefined,
    prevCount: number,
  ): Promise<boolean> {
    if (!listingSelector) return false;
    const deadline = Date.now() + INFINITE_SCROLL_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await page.waitForTimeout(INFINITE_SCROLL_POLL_INTERVAL_MS);
      const currentCount = await page
        .locator(listingSelector)
        .count()
        .catch(() => prevCount);
      if (currentCount > prevCount) return true;
    }
    return false;
  }

  private async clickNextAndWaitForChange(
    page: Page,
    nextControl: Locator,
    listingSelector: string | undefined,
    crawlerConfig: ResolvedCrawlerConfig,
    log: (msg: string, data?: Record<string, unknown>) => void,
  ): Promise<boolean> {
    const urlBefore = page.url();
    const fingerprintBefore = listingSelector
      ? await this.listingFingerprint(page, listingSelector)
      : null;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        const stillThere = await nextControl.count().catch(() => 0);
        if (!stillThere) return false;
        const visible = await nextControl.isVisible().catch(() => false);
        const disabled = await nextControl.isDisabled().catch(() => false);
        if (!visible || disabled) return false;
      }

      try {
        await retryTransient(
          () => nextControl.click({ timeout: 8000 }),
          PAGINATION_CLICK_MAX_ATTEMPTS,
          PAGINATION_CLICK_RETRY_DELAY_MS,
          (retryAttempt, message) =>
            log('pagination_click_retry', { attempt: retryAttempt, message }),
        );
      } catch (err) {
        // The click itself never went through despite retries -- treat this
        // as the end of pagination (like a missing/disabled next control)
        // rather than failing the whole crawl over what we already found.
        const message = err instanceof Error ? err.message : String(err);
        log('pagination_end', {
          reason: 'next_click_failed_after_retries',
          message,
        });
        return false;
      }
      await page
        .waitForLoadState('domcontentloaded', {
          timeout: crawlerConfig.page_timeout_ms,
        })
        .catch(() => undefined);

      const urlChanged = await page
        .waitForFunction((prev) => window.location.href !== prev, urlBefore, {
          timeout: crawlerConfig.selector_timeout_ms,
        })
        .then(() => true)
        .catch(() => false);

      const fingerprintChanged =
        fingerprintBefore && listingSelector
          ? await this.waitForListingFingerprintChange(
              page,
              listingSelector,
              fingerprintBefore,
              crawlerConfig.selector_timeout_ms,
            )
          : false;

      if (!urlChanged && !fingerprintChanged) {
        await page.waitForTimeout(crawlerConfig.scroll_pause_ms);
        continue;
      }

      if (
        urlChanged &&
        fingerprintBefore &&
        listingSelector &&
        !fingerprintChanged
      ) {
        await this.waitForListingFingerprintChange(
          page,
          listingSelector,
          fingerprintBefore,
          crawlerConfig.selector_timeout_ms,
        );
      }

      if (listingSelector) {
        await page
          .waitForSelector(listingSelector, {
            timeout: crawlerConfig.selector_timeout_ms,
          })
          .catch(() => undefined);
      }
      await page.waitForTimeout(1000);
      return true;
    }

    return page.url() !== urlBefore;
  }

  // waitForSelector's default state is 'visible', which a real listing card can
  // legitimately fail: with images blocked (every proxied crawl -- see
  // proxy-resource-blocking.util) a card whose height comes from its photo can
  // measure 0px and never count as visible, timing the whole crawl out on a page
  // that actually rendered. Confirmed live on hellashomes.gr. So fall back to
  // 'attached': cards present in the DOM are extractable whether or not the
  // layout gives them a box.
  private async waitForListingCards(
    page: Page,
    listingSelector: string,
    timeoutMs: number,
  ): Promise<boolean> {
    try {
      await page.waitForSelector(listingSelector, { timeout: timeoutMs });
      return true;
    } catch {
      try {
        await page.waitForSelector(listingSelector, {
          timeout: timeoutMs,
          state: 'attached',
        });
        return true;
      } catch {
        return false;
      }
    }
  }

  // See LISTING_COUNT_SETTLE_*: wait for the card count to stop growing so the
  // page is read whole, not mid-render.
  private async settleListingCount(
    page: Page,
    listingSelector: string,
    log: (event: string, data?: Record<string, unknown>) => void,
  ): Promise<void> {
    const deadline = Date.now() + LISTING_COUNT_SETTLE_MAX_MS;
    let previous = await page
      .locator(listingSelector)
      .count()
      .catch(() => 0);
    const initial = previous;

    while (Date.now() < deadline) {
      await page.waitForTimeout(LISTING_COUNT_SETTLE_POLL_MS);
      const current = await page
        .locator(listingSelector)
        .count()
        .catch(() => previous);
      if (current === previous) {
        if (current !== initial) {
          log('listing_count_settled', { from: initial, to: current });
        }
        return;
      }
      previous = current;
    }

    log('listing_count_still_growing', { from: initial, to: previous });
  }

  private async waitForListingFingerprintChange(
    page: Page,
    listingSelector: string,
    prev: { href: string; count: number },
    timeout: number,
  ): Promise<boolean> {
    return page
      .waitForFunction(
        ({ selector, previous }) => {
          const card = document.querySelector(selector);
          if (!card) return false;
          const href =
            card.querySelector('a')?.getAttribute('href') ??
            card.textContent?.trim() ??
            '';
          const count = document.querySelectorAll(selector).length;
          return href !== previous.href || count !== previous.count;
        },
        { selector: listingSelector, previous: prev },
        { timeout },
      )
      .then(() => true)
      .catch(() => false);
  }

  private async listingFingerprint(
    page: Page,
    listingSelector: string,
  ): Promise<{ href: string; count: number }> {
    return page.evaluate((selector) => {
      const cards = document.querySelectorAll(selector);
      const first = cards[0];
      const href =
        first?.querySelector('a')?.getAttribute('href') ??
        first?.textContent?.trim() ??
        '';
      return { href, count: cards.length };
    }, listingSelector);
  }
}
