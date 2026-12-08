import { CrawlerService } from './crawler.service';
import { ScraperConfig } from '../interfaces/scraper-config.interface';

jest.mock('../block-handling/block-handling.utils', () => ({
  classifyPageAccess: jest.fn().mockResolvedValue('ok'),
  waitForBotChallengeClearance: jest.fn().mockResolvedValue(undefined),
}));

const config: ScraperConfig = {
  start_url: 'https://x.test/results',
  listing_selector: '.card',
};

function build(cardsAppearedSequence: boolean[], cardCount = 0) {
  const crawlerConfig = {
    max_pages: 5,
    page_timeout_ms: 1000,
    selector_timeout_ms: 10,
    scroll_pause_ms: 0,
  };
  const service = new CrawlerService(
    {} as never,
    {} as never,
    { dumpDebugInfo: jest.fn() } as never,
    { getCrawlerConfig: () => Promise.resolve(crawlerConfig) } as never,
    {} as never,
  );
  const page = {
    url: () => config.start_url,
    waitForTimeout: jest.fn().mockResolvedValue(undefined),
    locator: () => ({ count: () => Promise.resolve(cardCount) }),
  };
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.gotoWithRetry = jest
    .fn()
    .mockResolvedValue({ page, response: { ok: () => true } });
  internals.dismissCookieConsent = jest.fn().mockResolvedValue(undefined);
  internals.settleListingCount = jest.fn().mockResolvedValue(undefined);
  const wait = jest.fn();
  cardsAppearedSequence.forEach((v) => wait.mockResolvedValueOnce(v));
  internals.waitForListingCards = wait;
  return { service, page, internals, wait };
}

const scrape = (service: CrawlerService, page: unknown) =>
  (
    service as unknown as {
      scrapeListingPages: (
        p: unknown,
        c: ScraperConfig,
      ) => Promise<{ errorSummary: string | null; steps: { msg: string }[] }>;
    }
  ).scrapeListingPages(page, config);

describe('CrawlerService page-0 selector retry', () => {
  it('reloads the start page once and recovers when the cards show up', async () => {
    const { service, page, internals, wait } = build([false, true], 0);
    const res = await scrape(service, page);
    expect(internals.gotoWithRetry).toHaveBeenCalledTimes(2); // initial + retry
    expect(wait).toHaveBeenCalledTimes(2);
    expect(res.errorSummary).not.toMatch(/not found on page 0/);
    expect(res.steps.map((s) => s.msg)).toContain('selector_timeout_retry');
  });

  it('still fails with the same error when the retry finds nothing either', async () => {
    const { service, page, internals, wait } = build([false, false]);
    const res = await scrape(service, page);
    expect(internals.gotoWithRetry).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(res.errorSummary).toBe(
      'listing_selector ".card" not found on page 0',
    );
  });

  it('does not retry when the cards appear on the first try', async () => {
    const { service, page, internals } = build([true], 0);
    await scrape(service, page);
    expect(internals.gotoWithRetry).toHaveBeenCalledTimes(1);
  });
});
