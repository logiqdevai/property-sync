import { DescriptionLossCounter } from '@/integrations/crawler/utils/description-guard.util';
import { stripSharedPlaceholdersFromItems } from '@/integrations/crawler/utils/placeholder-images.util';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { PrismaService } from '@/core/databases/prisma/prisma.service';
import {
  CRAWL_QUEUE,
  OPENAI_BATCH_QUEUE,
} from '@/core/queues/queues.constants';
import {
  DEFAULT_CRAWL_WORKER_CONCURRENCY,
  DETAIL_ENRICHMENT_SOFT_STOP_BUFFER_MS,
} from '@/integrations/crawler/constants/crawler.constants';
import { PlatformConfigService } from '@/modules/platform-config/platform-config.service';
import { CrawlerService } from '@/integrations/crawler/services/crawler.service';
import {
  applyStoredDetail,
  DetailEnrichmentService,
  DetailEnrichmentSummary,
  getDetailEnrichedAt,
} from '@/integrations/crawler/services/detail-enrichment.service';
import {
  CrawlResult,
  ScraperConfig,
} from '@/integrations/crawler/interfaces/scraper-config.interface';
import {
  createProxyBrowserSession,
  ProxyBrowserSession,
} from '@/integrations/crawler/interfaces/proxy-browser-session.interface';
import { WebshareProxyService } from '@/integrations/webshare/services/webshare-proxy.service';
import { PageCaptchaSolverService } from '@/integrations/captcha/services/page-captcha-solver.service';
import { WebshareUsageService } from '@/modules/cost-logs/services/webshare-usage.service';
import { DiagnosticsRunContext } from '@/integrations/diagnostics/interfaces/diagnostics.interfaces';
import {
  contentHash,
  extractDenormalizedRawFields,
  extractPriceFromText,
  extractSourcePropertyIds,
} from '@/integrations/crawler/utils/crawler.utils';
import {
  buildBlockHandlingConfig,
  isAccessBarrierTitle,
} from '@/integrations/crawler/block-handling/block-handling.utils';
import { PropertyNormalizationService } from '@/modules/properties/services/property-normalization.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { PROPERTY_REMOVAL_SPIKE_ABSOLUTE_THRESHOLD } from '@/modules/notifications/constants/notification.constants';
import { redactSecrets } from '@/shared/utils/redact-secrets.util';
import { ScraperFailureHandlerService } from '@/background/scraper-failure-handler.service';
import {
  CrawlRunStatus,
  JobStatus,
  NotificationSeverity,
  NotificationType,
  Prisma,
  PropertyStatus,
} from 'generated/prisma';

import { MAX_DETAIL_RETRIES } from '@/modules/crawl-runs/crawl-runs.service';
import {
  adoptRenamedListingUrls,
  adoptTrailingSlashVariants,
} from '@/modules/properties/utils/source-url-variant.util';

interface CrawlJobData {
  crawlRunId: string;
  jobLogId?: string;
}

// Source-property lookups for detail reuse/ordering are chunked so a 5k-listing
// agency never builds one giant IN (...) clause.
const STORED_DETAIL_LOOKUP_CHUNK = 500;

// Reads the resume options CrawlRunsService#resolveResumeMetadata stored on a run.
function readResumeMetadata(metadata: unknown): {
  startUrl: string | null;
  reuseDetailHours: number | null;
} {
  const meta =
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  return {
    startUrl: typeof meta.start_url === 'string' ? meta.start_url : null,
    reuseDetailHours:
      typeof meta.reuse_detail_hours === 'number' && meta.reuse_detail_hours > 0
        ? meta.reuse_detail_hours
        : null,
  };
}

@Processor(CRAWL_QUEUE, { concurrency: DEFAULT_CRAWL_WORKER_CONCURRENCY })
export class CrawlProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(CrawlProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crawlerService: CrawlerService,
    private readonly detailEnrichmentService: DetailEnrichmentService,
    private readonly propertyNormalizationService: PropertyNormalizationService,
    private readonly notificationsService: NotificationsService,
    private readonly scraperFailureHandler: ScraperFailureHandlerService,
    private readonly platformConfigService: PlatformConfigService,
    private readonly webshareProxyService: WebshareProxyService,
    private readonly webshareUsageService: WebshareUsageService,
    private readonly pageCaptchaSolverService: PageCaptchaSolverService,
  ) {
    super();
  }

  // @Processor's concurrency option is only readable at class-definition time
  // (before the DB is even connected), so it starts at a hardcoded default --
  // this applies the configured value once the app (and DB) are up. BullMQ's
  // Worker.concurrency setter takes effect immediately, no restart needed.
  async onModuleInit(): Promise<void> {
    const { crawl_worker_concurrency } =
      await this.platformConfigService.getCrawlerConfig();
    this.worker.concurrency = crawl_worker_concurrency;
  }

  async process(job: Job<CrawlJobData>): Promise<void> {
    try {
      await this.processCrawlJob(job);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const run = await this.prisma.crawlRun.findUnique({
        where: { id: job.data.crawlRunId },
        select: { source_agency_id: true, scraper_id: true },
      });
      this.notificationsService.create({
        type: NotificationType.QUEUE_FAILURE,
        severity: NotificationSeverity.CRITICAL,
        title: 'Crawl queue job failed',
        message: `Crawl job ${job.data.crawlRunId} failed: ${message}`,
        crawl_run_id: job.data.crawlRunId,
        source_agency_id: run?.source_agency_id,
        scraper_id: run?.scraper_id ?? undefined,
      });
      throw error;
    }
  }

  private async processCrawlJob(job: Job<CrawlJobData>): Promise<void> {
    const { crawlRunId, jobLogId } = job.data;
    this.logger.log(`crawl job received: ${crawlRunId}`);

    if (!crawlRunId) {
      throw new Error(
        `crawl job ${job.id ?? '(no id)'} has no crawlRunId in its payload: ${JSON.stringify(job.data)}`,
      );
    }

    const run = await this.prisma.crawlRun.findUnique({
      where: { id: crawlRunId },
      include: {
        scraper: {
          include: { active_version: true },
        },
        source_agency: {
          select: {
            name: true,
            block_rules: true,
            block_handling_wait_timeout_ms: true,
            block_handling_min_ready_body_length: true,
          },
        },
      },
    });

    if (!run) {
      this.logger.error(`crawl job ${crawlRunId}: run not found`);
      return;
    }

    const attempt = job.attemptsMade + 1;
    const maxAttempts = job.opts.attempts ?? 1;
    // BullMQ's stalled-job recovery (worker killed by a deploy/crash) re-delivers the job
    // WITHOUT incrementing attemptsMade, so it must be detected via stalledCounter --
    // otherwise the redelivered job sees its own run still RUNNING, is skipped as a
    // "conflict", and the run sits dead until the watchdog fails it (pamfili,
    // 2026-11-22: a deploy 7s after the run started).
    const isRetry = job.attemptsMade > 0 || (job.stalledCounter ?? 0) > 0;

    // A retry (BullMQ backoff or stalled-job recovery after a worker crash) finds the
    // run still sitting in RUNNING or FAILED from the attempt that died mid-flight --
    // that's expected, not a conflict, so it's fair game to reclaim. A first attempt
    // only ever expects QUEUED; anything else means another worker already claimed it
    // or it's in a terminal/cancelled state that shouldn't be touched.
    const reclaimableStatuses: CrawlRunStatus[] = isRetry
      ? [CrawlRunStatus.QUEUED, CrawlRunStatus.RUNNING, CrawlRunStatus.FAILED]
      : [CrawlRunStatus.QUEUED];

    if (!reclaimableStatuses.includes(run.status)) {
      this.logger.warn(
        `crawl job ${crawlRunId}: run is ${run.status}, not reclaimable on attempt ${attempt} — skipping`,
      );
      return;
    }

    if (isRetry && run.status !== CrawlRunStatus.QUEUED) {
      this.logger.warn(
        `crawl job ${crawlRunId}: recovering from ${run.status} on attempt ${attempt}/${maxAttempts}`,
      );
    }

    const startedAt = new Date();
    const logId = await this.markJobActive(
      job,
      crawlRunId,
      jobLogId,
      attempt,
      startedAt,
    );

    const claimed = await this.prisma.crawlRun.updateMany({
      where: { id: crawlRunId, status: { in: reclaimableStatuses } },
      data: {
        status: CrawlRunStatus.RUNNING,
        started_at: startedAt,
        finished_at: null,
        error_message: null,
      },
    });

    if (claimed.count === 0) {
      this.logger.warn(
        `crawl job ${crawlRunId}: could not claim run — skipping`,
      );
      await this.prisma.jobLog.update({
        where: { id: logId },
        data: {
          status: JobStatus.FAILED,
          finished_at: new Date(),
          error_message: 'Crawl run was cancelled before start',
        },
      });
      return;
    }

    try {
      const scraper = run.scraper;
      const activeVersion = scraper?.active_version;

      if (!scraper || !activeVersion?.config) {
        throw new Error(
          'Crawl run has no scraper with an active version config',
        );
      }

      const baseConfig = activeVersion.config as unknown as ScraperConfig;
      if (!baseConfig.start_url || !baseConfig.listing_selector) {
        throw new Error(
          'Active scraper config is missing start_url or listing_selector',
        );
      }
      // A run started "from" a URL/page walks the listings from there instead
      // of from the config's start_url (see CrawlRunsService#resolveResumeMetadata).
      const resumeMeta = readResumeMetadata(run.metadata);
      const config: ScraperConfig = resumeMeta.startUrl
        ? {
            ...baseConfig,
            start_url: resumeMeta.startUrl,
            // A run resumed from a URL/page is a partial walk of that one section.
            extra_start_urls: undefined,
          }
        : baseConfig;
      if (resumeMeta.startUrl) {
        this.logger.log(
          `crawl job ${crawlRunId}: starting listing walk from ${resumeMeta.startUrl}`,
        );
      }

      const useManagedBrowser = scraper.use_managed_browser;
      // The managed (Bright Data) browser wins if both flags are set.
      const proxySession =
        scraper.use_proxy_browser && !useManagedBrowser
          ? await this.openProxySession(scraper.id, config.start_url)
          : undefined;

      const platformCrawlerConfig =
        await this.platformConfigService.getCrawlerConfig();
      // A single global timeout/concurrency can't fit every site: a heavily
      // bot-protected target can legitimately need far more time (or more
      // parallel lanes) per detail page than a fast, unprotected one --
      // raising the platform default to cover the slowest scraper would
      // needlessly loosen every other crawl's budget too.
      const crawl_job_timeout_ms =
        scraper.crawl_job_timeout_ms ??
        platformCrawlerConfig.crawl_job_timeout_ms;
      const detailConcurrencyOverride = scraper.detail_concurrency ?? undefined;

      const diagnosticsCtx: DiagnosticsRunContext = {
        crawlRunId,
        scraperId: scraper.id,
        scraperVersion: activeVersion.version,
        url: config.start_url,
        mode: scraper.diagnostics_mode,
        retryNumber: attempt - 1,
        workerId: job.id ? String(job.id) : undefined,
        useManagedBrowser,
        proxySession,
      };

      const heartbeat = async () => {
        await this.prisma.crawlRun.update({
          where: { id: crawlRunId },
          data: { updated_at: new Date() },
        });
      };

      const baseBlockHandlingConfig = buildBlockHandlingConfig(
        run.source_agency,
      );
      // One shared hook per crawl (its solve budget spans the listing walk and every detail lane).
      let blockHandlingConfig = baseBlockHandlingConfig;
      if (scraper.use_captcha_solver) {
        if (this.pageCaptchaSolverService.isConfigured()) {
          blockHandlingConfig = {
            ...(baseBlockHandlingConfig ?? { version: 1 as const }),
            captcha_solver: this.pageCaptchaSolverService.createHook({
              scraperId: scraper.id,
              crawlRunId,
            }),
          };
        } else {
          this.logger.warn(
            `crawl job ${crawlRunId}: scraper ${scraper.id} has use_captcha_solver=true but CAPTCHA_API_KEY is not set -- crawling without it`,
          );
        }
      }

      let crawlResult: CrawlResult;
      let detailSummary: DetailEnrichmentSummary & { reused: number } = {
        total: 0,
        attempted: 0,
        notAttempted: 0,
        reused: 0,
      };
      try {
        crawlResult = await this.withTimeout(
          this.crawlerService.runCrawl(
            config,
            diagnosticsCtx,
            { onPageComplete: heartbeat },
            blockHandlingConfig,
          ),
          crawl_job_timeout_ms,
          `crawl timed out after ${crawl_job_timeout_ms}ms`,
        );
        const { toFetch, reused } = await this.planDetailFetches(
          crawlResult.items,
          run.source_agency_id,
          config.detail_page,
          resumeMeta.reuseDetailHours,
        );
        const enrichmentSummary = await this.withTimeout(
          this.detailEnrichmentService.enrichDetailPages(
            toFetch,
            config.detail_page,
            run.source_agency_id,
            {
              deadlineAt:
                Date.now() +
                crawl_job_timeout_ms -
                DETAIL_ENRICHMENT_SOFT_STOP_BUFFER_MS,
              onBatchComplete: heartbeat,
              blockHandlingConfig,
              useManagedBrowser,
              proxySession,
              detailConcurrencyOverride,
            },
          ),
          crawl_job_timeout_ms,
          `detail enrichment timed out after ${crawl_job_timeout_ms}ms`,
        );
        detailSummary = { ...enrichmentSummary, reused };
        // Detail pages bring their own gallery images, which the listing-level pass in
        // runCrawl never saw -- run the shared-placeholder check again over the full set.
        const placeholders = stripSharedPlaceholdersFromItems(
          crawlResult.items,
        );
        if (placeholders.placeholderKeys.length > 0) {
          this.logger.log(
            `crawl job ${crawlRunId}: stripped shared placeholder images (${placeholders.placeholderKeys.join(', ')}) from ${placeholders.affectedItems} listings`,
          );
        }
        if (reused > 0 || enrichmentSummary.notAttempted > 0) {
          this.logger.log(
            `crawl job ${crawlRunId}: detail pages — fetched ${enrichmentSummary.attempted}, reused ${reused}, not reached ${enrichmentSummary.notAttempted}`,
          );
        }
      } finally {
        // Log proxy bandwidth whether the crawl succeeded or failed -- a failed
        // crawl still spent it.
        if (proxySession) {
          await this.recordProxyUsage(proxySession, {
            crawlRunId,
            scraperId: scraper.id,
            sourceAgencyId: run.source_agency_id,
          });
        }
      }

      const seenUrls = new Set<string>();
      let totalCreated = 0;
      let totalUpdated = 0;
      const now = new Date();

      // A handful of excluded detail pages is normal (a sold listing redirecting to
      // a marketing page). Many at once means the site is challenging us, not that
      // the listings are gone -- keep those properties alive instead of letting
      // them fall out of the crawl and read as removed.
      const excludedCount = crawlResult.items.filter(
        (item) => item.raw?._crawl_exclude === true,
      ).length;
      const massExclusion =
        excludedCount > PROPERTY_REMOVAL_SPIKE_ABSOLUTE_THRESHOLD;
      if (massExclusion) {
        this.logger.warn(
          `crawl job ${crawlRunId}: ${excludedCount} detail pages excluded — keeping them alive rather than treating them as removed`,
        );
        this.notificationsService.create({
          type: NotificationType.PROPERTY_REMOVAL_SPIKE,
          severity: NotificationSeverity.WARNING,
          title: 'Many detail pages excluded — possible bot challenge',
          message: `${excludedCount} listings redirected away or were blocked during detail enrichment; they were kept active instead of being marked removed.`,
          source_agency_id: run.source_agency_id,
          scraper_id: scraper.id,
          crawl_run_id: crawlRunId,
        });
      }

      const renamedVariants = await adoptTrailingSlashVariants(
        this.prisma,
        run.source_agency_id,
        crawlResult.items.map((item) => item.source_url),
      );
      if (renamedVariants > 0) {
        this.logger.warn(
          `crawl job ${crawlRunId}: ${renamedVariants} stored listings matched by trailing-slash variant -- renamed to the site's new URL spelling`,
        );
      }
      const renamedLinks = await adoptRenamedListingUrls(
        this.prisma,
        run.source_agency_id,
        crawlResult.items
          .filter((item) => item.raw?._crawl_exclude !== true)
          .map((item) => ({
            source_url: item.source_url,
            code: extractSourcePropertyIds(item.source_url, item.raw ?? {})
              .property_id,
          })),
      );
      if (renamedLinks > 0) {
        this.logger.warn(
          `crawl job ${crawlRunId}: ${renamedLinks} stored listings found under a new link (same code) -- link updated instead of creating a duplicate`,
        );
      }

      const descriptionLoss = new DescriptionLossCounter();
      for (const item of crawlResult.items) {
        if (seenUrls.has(item.source_url)) continue;

        const raw = item.raw ?? {};
        if (raw._crawl_exclude === true) {
          if (massExclusion) {
            const kept = await this.prisma.sourceProperty.updateMany({
              where: {
                source_agency_id: run.source_agency_id,
                source_url: item.source_url,
              },
              data: { last_seen_at: now },
            });
            totalUpdated += kept.count;
          }
          continue;
        }

        seenUrls.add(item.source_url);

        const denormalized = extractDenormalizedRawFields(raw);
        const { property_id: propertyId, internal_id: internalId } =
          extractSourcePropertyIds(item.source_url, raw);
        const priceText =
          (raw.price as string | undefined) ??
          extractPriceFromText(
            raw.title as string | undefined,
            raw._detail_text as string | undefined,
          ) ??
          null;
        const rawHtmlPath =
          typeof raw._raw_html_path === 'string' ? raw._raw_html_path : null;
        const hash = contentHash({
          url: item.source_url,
          title: raw.title,
          price: priceText,
        });

        const existing = await this.prisma.sourceProperty.findUnique({
          where: {
            source_agency_id_source_url: {
              source_agency_id: run.source_agency_id,
              source_url: item.source_url,
            },
          },
          select: { id: true, raw_description: true },
        });

        // The detail page was never fetched (crawl deadline hit first), so this
        // item only carries listing-card data. Never let it overwrite a stored
        // listing, and never create a brand-new one from it -- the next
        // (resumed) run picks it up with its full detail data.
        const detailNotAttempted = raw._detail_not_attempted === true;
        const detailFailed =
          detailNotAttempted ||
          (typeof raw._detail_enrichment_error === 'string' &&
            raw._detail_enrichment_error.length > 0);
        const barrierTitle = isAccessBarrierTitle(
          typeof raw.title === 'string' ? raw.title : null,
        );

        if (!existing && detailNotAttempted) {
          seenUrls.delete(item.source_url);
          continue;
        }

        if (existing && (detailFailed || barrierTitle)) {
          await this.prisma.sourceProperty.update({
            where: { id: existing.id },
            data: {
              last_seen_at: now,
              status: PropertyStatus.ACTIVE,
            },
          });
          totalUpdated++;
          continue;
        }

        const safeTitle = barrierTitle
          ? null
          : ((raw.title as string | undefined) ?? null);
        // No description read but one stored: keep it (see description-guard.util).
        descriptionLoss.track(raw, existing?.raw_description);

        await this.prisma.sourceProperty.upsert({
          where: {
            source_agency_id_source_url: {
              source_agency_id: run.source_agency_id,
              source_url: item.source_url,
            },
          },
          create: {
            source_agency_id: run.source_agency_id,
            property_id: propertyId,
            internal_id: internalId,
            source_url: item.source_url,
            raw_title: safeTitle,
            raw_description: (raw._detail_text as string | undefined) ?? null,
            raw_price: priceText,
            raw_location: (raw.location as string | undefined) ?? null,
            ...denormalized,
            raw_data: raw as Prisma.InputJsonValue,
            raw_html_path: rawHtmlPath,
            content_hash: hash,
            first_seen_at: now,
            last_seen_at: now,
            status: PropertyStatus.ACTIVE,
          },
          update: {
            property_id: propertyId,
            internal_id: internalId,
            raw_title: safeTitle,
            raw_description: (raw._detail_text as string | undefined) ?? null,
            raw_price: priceText,
            raw_location: (raw.location as string | undefined) ?? null,
            ...denormalized,
            raw_data: raw as Prisma.InputJsonValue,
            ...(rawHtmlPath ? { raw_html_path: rawHtmlPath } : {}),
            content_hash: hash,
            last_seen_at: now,
            status: PropertyStatus.ACTIVE,
          },
        });

        if (existing) totalUpdated++;
        else totalCreated++;
      }

      await this.prisma.scraperExecutionTrace.create({
        data: {
          scraper_id: scraper.id,
          crawl_run_id: crawlRunId,
          steps: crawlResult.steps as Prisma.InputJsonValue,
          success: crawlResult.success,
          error_summary: crawlResult.errorSummary ?? null,
        },
      });

      const finishedAt = new Date();
      const runFailed = !crawlResult.success;

      // A crawl that ran out of time is finished automatically by
      // DetailRetryCron (reuse-detail re-run, max MAX_DETAIL_RETRIES) once this
      // run's normalization is done; the admin is only notified when the
      // retries are used up.
      const priorRetryAttempt =
        typeof (run.metadata as Record<string, unknown> | null)
          ?.detail_retry_attempt === 'number'
          ? ((run.metadata as Record<string, unknown>)
              .detail_retry_attempt as number)
          : 0;
      const willAutoRetry =
        !runFailed &&
        detailSummary.notAttempted > 0 &&
        priorRetryAttempt < MAX_DETAIL_RETRIES;

      // total_created/total_updated/total_removed/total_failed are rolled up from
      // cms_sync_runs (see CrawlRunsService.recalculateCmsSyncTotals), not set here.
      // total_found/total_new_listings/total_refreshed_listings are the raw scrape
      // counts, independent of any downstream CMS sync outcome.
      const finalized = await this.prisma.crawlRun.updateMany({
        where: { id: crawlRunId, status: CrawlRunStatus.RUNNING },
        data: {
          status: runFailed ? CrawlRunStatus.FAILED : CrawlRunStatus.SUCCESS,
          finished_at: finishedAt,
          duration_ms: finishedAt.getTime() - startedAt.getTime(),
          total_found: crawlResult.items.length,
          total_new_listings: totalCreated,
          total_refreshed_listings: totalUpdated,
          error_message: crawlResult.errorSummary ?? null,
          metadata: {
            ...(typeof run.metadata === 'object' &&
            run.metadata !== null &&
            !Array.isArray(run.metadata)
              ? (run.metadata as Prisma.JsonObject)
              : {}),
            detail_summary: {
              total: detailSummary.total,
              fetched: detailSummary.attempted,
              reused: detailSummary.reused,
              not_reached: detailSummary.notAttempted,
            },
            ...(willAutoRetry ? { detail_retry_pending: true } : {}),
            ...(descriptionLoss.kept > 0
              ? { descriptions_kept: descriptionLoss.summary }
              : {}),
          },
        },
      });

      if (descriptionLoss.shouldAlert) {
        const message = descriptionLoss.alertMessage(run.source_agency.name);
        this.logger.warn(`crawl job ${crawlRunId}: ${message}`);
        this.notificationsService.create({
          type: NotificationType.BROKEN_SCRAPER,
          severity: NotificationSeverity.WARNING,
          title: 'Crawl read no descriptions',
          message,
          source_agency_id: run.source_agency_id,
          scraper_id: scraper.id,
          crawl_run_id: crawlRunId,
        });
      }

      if (detailSummary.notAttempted > 0 && !willAutoRetry) {
        this.notificationsService.create({
          type: NotificationType.PROPERTY_REMOVAL_SPIKE,
          severity: NotificationSeverity.WARNING,
          title: 'Crawl ran out of time before reading every detail page',
          message: `${detailSummary.notAttempted} of ${detailSummary.total} listings were not opened before the crawl deadline; their stored data was kept as-is.${
            priorRetryAttempt > 0
              ? ` ${priorRetryAttempt} automatic retries with "reuse detail data" did not finish the job.`
              : ''
          } Re-run the scraper with "reuse detail data" enabled to fetch only what is still missing.`,
          source_agency_id: run.source_agency_id,
          scraper_id: scraper.id,
          crawl_run_id: crawlRunId,
        });
      }

      if (finalized.count === 0) {
        this.logger.warn(
          `crawl job ${crawlRunId}: run was cancelled — discarding result`,
        );
        await this.prisma.jobLog.update({
          where: { id: logId },
          data: {
            status: JobStatus.FAILED,
            finished_at: finishedAt,
            duration_ms: finishedAt.getTime() - startedAt.getTime(),
            error_message: 'Cancelled by admin',
          },
        });
        return;
      }

      if (runFailed) {
        // A network/block failure is reported by ScraperFailureHandlerService as
        // WEBSITE_UNAVAILABLE (always, since it marks the scraper BROKEN) with the
        // same message -- raising LARGE_CRAWL_FAILURE too doubled every 403 alert.
        if (!crawlResult.networkError) {
          this.notificationsService.create({
            type: NotificationType.LARGE_CRAWL_FAILURE,
            severity: NotificationSeverity.CRITICAL,
            title: 'Crawl run failed',
            message: crawlResult.errorSummary ?? 'Crawl failed',
            source_agency_id: run.source_agency_id,
            scraper_id: scraper.id,
            crawl_run_id: crawlRunId,
          });
        }

        await this.scraperFailureHandler.handle({
          scraper,
          crawlRunId,
          sourceAgencyId: run.source_agency_id,
          zeroListingsPage0: crawlResult.zeroListingsPage0 ?? false,
          networkError: crawlResult.networkError ?? false,
          errorMessage: crawlResult.errorSummary ?? 'Crawl failed',
        });
      } else {
        await Promise.all([
          this.prisma.scraper.update({
            where: { id: scraper.id },
            data: {
              consecutive_failures: 0,
              last_success_at: finishedAt,
            },
          }),
          this.prisma.sourceAgency.update({
            where: { id: run.source_agency_id },
            data: {
              last_success_at: finishedAt,
              last_error_message: null,
            },
          }),
        ]);
      }

      await this.prisma.jobLog.update({
        where: { id: logId },
        data: {
          status: runFailed ? JobStatus.FAILED : JobStatus.COMPLETED,
          finished_at: finishedAt,
          duration_ms: finishedAt.getTime() - startedAt.getTime(),
          result: {
            status: runFailed ? CrawlRunStatus.FAILED : CrawlRunStatus.SUCCESS,
            total_found: crawlResult.items.length,
            total_created: totalCreated,
            total_updated: totalUpdated,
          },
          error_message: runFailed ? crawlResult.errorSummary : null,
        },
      });

      if (!runFailed) {
        try {
          // Kicks off normalization and returns as soon as its work is
          // enqueued/submitted (fanned-out BullMQ chunk jobs for the
          // non-batch path, or an OpenAI Batch API submission) — it no
          // longer awaits full completion in-process. CMS sync enqueue and
          // notifications on that later failure are now owned by
          // PropertyNormalizationService.syncAfterNormalization /
          // finalizeNormalizationChunks, not this closure. This try/catch
          // still covers enqueue-time failures (key resolution, JobLog
          // creation, the addBulk/batch-submit call itself).
          await this.propertyNormalizationService.normalizeForCrawlRun(
            crawlRunId,
          );
        } catch (normalizationError) {
          const normalizationMessage = redactSecrets(
            normalizationError instanceof Error
              ? normalizationError.message
              : String(normalizationError),
          );
          const normalizationStack =
            normalizationError instanceof Error
              ? redactSecrets(normalizationError.stack)
              : undefined;

          this.logger.error(
            `Normalization failed for crawl ${crawlRunId}: ${normalizationMessage}`,
          );

          // The crawl itself succeeded, so it's reported as SUCCESS above — without this,
          // a normalization failure (e.g. the OpenAI batch submission throwing) would be
          // completely invisible: no JobLog, no notification, nothing but a server log line.
          await this.prisma.jobLog.create({
            data: {
              queue_name: OPENAI_BATCH_QUEUE,
              job_name: 'normalization',
              status: JobStatus.FAILED,
              crawl_run_id: crawlRunId,
              started_at: finishedAt,
              finished_at: new Date(),
              error_message: normalizationMessage,
              stack_trace: normalizationStack ?? null,
            },
          });

          this.notificationsService.create({
            type: NotificationType.AI_NORMALIZATION_FAILURE,
            severity: NotificationSeverity.CRITICAL,
            title: 'Property normalization failed',
            message: `Crawl ${crawlRunId} scraped successfully but normalization failed: ${normalizationMessage}`,
            source_agency_id: run.source_agency_id,
            scraper_id: scraper.id,
            crawl_run_id: crawlRunId,
          });
        }
      }

      return;
    } catch (error) {
      const finishedAt = new Date();
      const message = redactSecrets(
        error instanceof Error ? error.message : String(error),
      );
      const stack =
        error instanceof Error
          ? (redactSecrets(error.stack) ?? undefined)
          : undefined;

      const currentRun = await this.prisma.crawlRun.findUnique({
        where: { id: crawlRunId },
        include: {
          scraper: true,
        },
      });

      if (currentRun?.status === CrawlRunStatus.CANCELLED) {
        await this.prisma.jobLog.update({
          where: { id: logId },
          data: {
            status: JobStatus.FAILED,
            finished_at: finishedAt,
            duration_ms: finishedAt.getTime() - startedAt.getTime(),
            error_message: 'Cancelled by admin',
          },
        });
        return;
      }

      const isFinalAttempt = attempt >= maxAttempts;

      let markedFailed = false;
      if (currentRun?.status === CrawlRunStatus.RUNNING) {
        if (isFinalAttempt) {
          await this.prisma.crawlRun.update({
            where: { id: crawlRunId },
            data: {
              status: CrawlRunStatus.FAILED,
              finished_at: finishedAt,
              duration_ms: finishedAt.getTime() - startedAt.getTime(),
              error_message: message,
            },
          });
          markedFailed = true;

          this.notificationsService.create({
            type: NotificationType.LARGE_CRAWL_FAILURE,
            severity: NotificationSeverity.CRITICAL,
            title: 'Crawl run failed',
            message,
            source_agency_id: currentRun.source_agency_id,
            scraper_id: currentRun.scraper_id ?? undefined,
            crawl_run_id: crawlRunId,
          });
        } else {
          // Leave status RUNNING so the next BullMQ retry can reclaim it cleanly --
          // flipping to FAILED here would just get immediately overwritten anyway,
          // and would fire a false-alarm notification for a failure that's about to
          // be retried automatically.
          this.logger.warn(
            `crawl job ${crawlRunId}: attempt ${attempt}/${maxAttempts} failed, will retry: ${message}`,
          );
          await this.prisma.crawlRun.update({
            where: { id: crawlRunId },
            data: {
              error_message: `Attempt ${attempt}/${maxAttempts} failed: ${message} -- retrying`,
            },
          });
        }
      }

      if (markedFailed && currentRun?.scraper) {
        await this.scraperFailureHandler.handle({
          scraper: currentRun.scraper,
          crawlRunId,
          sourceAgencyId: currentRun.source_agency_id,
          zeroListingsPage0: false,
          networkError: false,
          errorMessage: message,
        });
      }

      await this.prisma.jobLog.update({
        where: { id: logId },
        data: {
          status: JobStatus.FAILED,
          finished_at: finishedAt,
          duration_ms: finishedAt.getTime() - startedAt.getTime(),
          error_message: message,
          stack_trace: stack ?? null,
        },
      });

      throw error;
    }
  }

  // Decides which listings' detail pages to open this run, and in what order.
  //  - reuseDetailHours set (a resumed run): listings whose detail data was
  //    fetched within that window get it copied from the stored source
  //    property and are skipped, so the run only spends time on what is missing.
  //  - Always: listings never enriched go first, then the stalest. Without
  //    this, a crawl that keeps hitting its deadline would starve the same
  //    trailing listings on every run.
  private async planDetailFetches(
    items: CrawlResult['items'],
    sourceAgencyId: string,
    detailConfig: ScraperConfig['detail_page'],
    reuseDetailHours: number | null,
  ): Promise<{ toFetch: CrawlResult['items']; reused: number }> {
    if (items.length === 0) return { toFetch: items, reused: 0 };

    const storedByUrl = new Map<string, Record<string, unknown>>();
    const urls = [...new Set(items.map((item) => item.source_url))];
    for (let i = 0; i < urls.length; i += STORED_DETAIL_LOOKUP_CHUNK) {
      const rows = await this.prisma.sourceProperty.findMany({
        where: {
          source_agency_id: sourceAgencyId,
          source_url: { in: urls.slice(i, i + STORED_DETAIL_LOOKUP_CHUNK) },
        },
        select: { source_url: true, raw_data: true, updated_at: true },
      });
      for (const row of rows) {
        if (
          typeof row.raw_data !== 'object' ||
          row.raw_data === null ||
          Array.isArray(row.raw_data)
        ) {
          continue;
        }
        const raw = row.raw_data as Record<string, unknown>;
        // Rows stored before _detail_enriched_at existed: if a detail page was
        // clearly read (detail text present, no error / not-attempted marker),
        // updated_at is the best available stand-in for when.
        const legacyEnriched =
          raw._detail_enriched_at === undefined &&
          typeof raw._detail_text === 'string' &&
          raw._detail_text.length > 0 &&
          raw._detail_not_attempted !== true &&
          raw._detail_enrichment_error === undefined;
        storedByUrl.set(
          row.source_url,
          legacyEnriched
            ? { ...raw, _detail_enriched_at: row.updated_at.toISOString() }
            : raw,
        );
      }
    }

    const reuseCutoff =
      reuseDetailHours != null
        ? Date.now() - reuseDetailHours * 60 * 60 * 1000
        : null;

    const toFetch: CrawlResult['items'] = [];
    let reused = 0;
    for (const item of items) {
      const stored = storedByUrl.get(item.source_url);
      const enrichedAt = getDetailEnrichedAt(stored);
      if (
        reuseCutoff != null &&
        stored &&
        enrichedAt != null &&
        enrichedAt >= reuseCutoff
      ) {
        applyStoredDetail(item, stored, detailConfig);
        reused++;
        continue;
      }
      toFetch.push(item);
    }

    toFetch.sort(
      (a, b) =>
        (getDetailEnrichedAt(storedByUrl.get(a.source_url)) ?? 0) -
        (getDetailEnrichedAt(storedByUrl.get(b.source_url)) ?? 0),
    );
    return { toFetch, reused };
  }

  // Bounds the crawl/enrichment work so a wedged browser call (e.g. a hung context
  // close after Chromium becomes unresponsive) can't leave a CrawlRun stuck in
  // RUNNING forever -- the underlying promise is abandoned, not cancelled, but the
  // job fails cleanly and the run/agency are freed up for the next attempt.
  private withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(timeoutMessage)),
        timeoutMs,
      );
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private async markJobActive(
    job: Job<CrawlJobData>,
    crawlRunId: string,
    jobLogId: string | undefined,
    attempt: number,
    startedAt: Date,
  ): Promise<string> {
    if (jobLogId) {
      await this.prisma.jobLog.update({
        where: { id: jobLogId },
        data: {
          status: JobStatus.ACTIVE,
          attempt,
          job_id: job.id ?? null,
          started_at: startedAt,
          finished_at: null,
          duration_ms: null,
          error_message: null,
          stack_trace: null,
        },
      });
      return jobLogId;
    }

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: CRAWL_QUEUE,
        job_id: job.id ?? null,
        job_name: job.name ?? 'crawl',
        status: JobStatus.ACTIVE,
        attempt,
        max_attempts: job.opts.attempts ?? null,
        crawl_run_id: crawlRunId,
        payload: job.data as object,
        started_at: startedAt,
      },
    });

    return jobLog.id;
  }

  // Keep this much of the Webshare plan in reserve: below it, proxy crawls are
  // refused instead of starting one that could run the allowance dry.
  private static readonly PROXY_MIN_REMAINING_BYTES = 20 * 1024 * 1024;

  // Most a SINGLE crawl may spend, independent of what the plan has left. The
  // plan remainder alone is the wrong ceiling: on the current 1 GB/month
  // residential plan it lets one runaway crawl (a pagination loop, or a site
  // that turns out to have thousands of listings) swallow the entire month in
  // one run, taking every other proxy scraper down with it. A normal run of a
  // few hundred pages with images/media/fonts blocked stays well under this.
  private static readonly PROXY_MAX_BYTES_PER_CRAWL = 150 * 1024 * 1024;

  // Picks ONE Webshare proxy for the whole crawl (same exit IP for the listing
  // walk and every detail page, so a cleared bot challenge stays valid) and
  // caps the crawl at the smaller of the per-crawl budget and what is left of
  // the plan.
  private async openProxySession(
    scraperId: string,
    probeUrl: string,
  ): Promise<ProxyBrowserSession> {
    if (!this.webshareProxyService.isConfigured()) {
      throw new Error(
        'Scraper has use_proxy_browser=true but WEBSHARE_API_KEY is not set',
      );
    }

    let maxBytes = CrawlProcessor.PROXY_MAX_BYTES_PER_CRAWL;
    try {
      const usage = await this.webshareUsageService.getUsage();
      if (
        usage.remaining_bytes !== null &&
        usage.remaining_bytes !== undefined
      ) {
        if (usage.remaining_bytes < CrawlProcessor.PROXY_MIN_REMAINING_BYTES) {
          throw new Error(
            `Webshare bandwidth nearly exhausted (${usage.remaining_bytes} bytes left) -- refusing to start a proxy crawl`,
          );
        }
        maxBytes = Math.min(maxBytes, usage.remaining_bytes);
      }
    } catch (error) {
      // An unreachable usage endpoint must not block crawling; only the
      // deliberate "exhausted" refusal above should.
      if (error instanceof Error && error.message.includes('exhausted')) {
        throw error;
      }
      this.logger.warn(
        `Could not read Webshare usage before proxy crawl (scraper=${scraperId}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Probed against the crawl's own start URL, so the exit we commit the whole
    // run to is known to reach this specific target before Chromium launches.
    const proxy = await this.webshareProxyService.pickWorkingProxy(probeUrl);
    this.logger.log(
      `Proxy crawl for scraper ${scraperId} via Webshare ${proxy.id} (${proxy.country_code ?? '??'}), budget ${maxBytes} bytes`,
    );
    return createProxyBrowserSession(
      this.webshareProxyService.toPlaywrightProxy(proxy),
      maxBytes,
    );
  }

  private async recordProxyUsage(
    session: ProxyBrowserSession,
    ctx: { crawlRunId: string; scraperId: string; sourceAgencyId: string },
  ): Promise<void> {
    if (session.bytes <= 0) return;
    await this.webshareUsageService.recordUsage({
      bytes: session.bytes,
      requests: session.requests,
      crawlRunId: ctx.crawlRunId,
      metadata: {
        scraper_id: ctx.scraperId,
        source_agency_id: ctx.sourceAgencyId,
      },
    });
  }
}
