export const DEFAULT_MAX_PAGES = 50;
export const DEFAULT_PAGE_TIMEOUT_MS = 30_000;
export const DEFAULT_SELECTOR_TIMEOUT_MS = 15_000;
export const DEFAULT_SCROLL_PAUSE_MS = 1_500;
// Some infinite-scroll sites take a couple seconds to fetch/render the next
// batch after the scroll event fires -- polling repeatedly (instead of a single
// fixed wait) lets fast sites finish early while still giving slow ones enough
// time to actually load more cards before we give up on pagination.
export const INFINITE_SCROLL_MAX_WAIT_MS = 20_000;
export const INFINITE_SCROLL_POLL_INTERVAL_MS = 400;
export const INFINITE_SCROLL_STEP_VIEWPORT_RATIO = 0.75;
export const DEFAULT_DETAIL_CONCURRENCY = 2;
export const DEFAULT_DETAIL_DELAY_MS = 1_500;
// Lowered from 5 after a production JS heap OOM (2026-09-15): that many
// concurrent crawl jobs, each opening its own detail-enrichment pages on top
// of the listing-page walk, exhausted an 8GB container when several
// agencies' scheduled crawls landed in the same jitter window. See also
// DEFAULT_MAX_CONCURRENT_BROWSER_PAGES, which now caps the platform-wide sum
// regardless of this per-worker value.
export const DEFAULT_CRAWL_WORKER_CONCURRENCY = 3;
export const DEFAULT_CRAWL_JOB_TIMEOUT_MS = 30 * 60_000;
// A crashed worker (OOM kill, restart) leaves its job's BullMQ lock unrenewed, so
// BullMQ's stalled-job check hands it to the next available worker for a fresh
// attempt -- this is what actually recovers a run within ~30-60s instead of waiting
// on CrawlRunWatchdogCron's 35-minute DB-timestamp fallback. See CrawlProcessor's
// reclaimableStatuses logic, which is what makes a retry of an already-RUNNING run
// safe instead of a silent no-op.
export const DEFAULT_CRAWL_JOB_ATTEMPTS = 3;
export const DEFAULT_CRAWL_JOB_BACKOFF_MS = 60_000;
export const DEFAULT_CHROMIUM_MAX_CONTEXTS_BEFORE_RESTART = 250;
// Confirmed via production incident: DEFAULT_CRAWL_WORKER_CONCURRENCY (5)
// crawl jobs, each running its own detail-enrichment lanes on top of the
// listing-page walk, landed in the same scheduler jitter window and stacked
// enough simultaneous browser contexts/pages to blow the container's 8GB
// limit with a JS heap OOM. Per-job concurrency knobs only bound one job at
// a time; this caps the SUM across every job platform-wide (see
// StealthBrowserService.pageSemaphore). Sized conservatively below the prior
// unbounded worst case (5 workers x up to 3 detail lanes each = 15).
export const DEFAULT_MAX_CONCURRENT_BROWSER_PAGES = 8;
export const CONTEXT_CLOSE_TIMEOUT_MS = 10_000;
// How long before the hard crawl_job_timeout_ms detail enrichment stops picking
// up new pages. Lanes only check the deadline BETWEEN pages, so this must cover
// the slowest single in-flight page: managed-browser page timeout (120s) +
// block-handling wait (20s) + HTML snapshot upload (30s). At the old 15s, a page
// still loading when the soft deadline passed let the hard timeout fire first,
// failing the whole run and discarding every page already fetched
// (housemarket-realestate, 2026-10-06).
export const DETAIL_ENRICHMENT_SOFT_STOP_BUFFER_MS = 180_000;
export const DETAIL_HTML_UPLOAD_TIMEOUT_MS = 30_000;
// Some sites render a fallback graphic (the agency's own header logo, a "no photo
// available" banner, ...) inside a photo-less listing's image slot, using an opaque
// CDN URL that gives no textual hint it isn't a real photo (unlike "logo.png"). A
// genuine property photo essentially never repeats verbatim across unrelated
// listings, so any image URL seen this many times or more across one crawl's items
// is treated as a shared placeholder and stripped from every item, not just filtered
// by URL keyword matching.
export const SHARED_PLACEHOLDER_IMAGE_MIN_OCCURRENCES = 3;
// A single connection-level blip (net::ERR_HTTP2_PROTOCOL_ERROR, a timed-out
// handshake, ...) on the initial page.goto is often just that site having one
// bad moment, not it actually being down -- retrying in-process a couple times
// before giving up on the whole crawl attempt avoids inflating a scraper's
// consecutive_failures (and eventually marking it BROKEN) over pure flakiness.
export const START_PAGE_GOTO_MAX_ATTEMPTS = 3;
export const START_PAGE_GOTO_RETRY_DELAY_MS = 3_000;
// Pause before the single reload when the listing selector never appears on page 0.
export const PAGE0_SELECTOR_RETRY_DELAY_MS = 5_000;
// Same reasoning as above, applied to the "click the next/load-more control and
// wait for the page to change" step -- a click that resolves but whose resulting
// navigation stalls (locator.click: Timeout ...ms exceeded) is the same kind of
// one-off site slowness, not evidence pagination has actually ended.
export const PAGINATION_CLICK_MAX_ATTEMPTS = 3;
export const PAGINATION_CLICK_RETRY_DELAY_MS = 3_000;
// Bright Data's own docs and code examples set page.goto() timeouts to 2
// minutes for the Scraping Browser specifically: "Default timeouts (30s) are
// too short -- complex anti-bot procedures take time," with "anything below
// 60 seconds risks premature timeouts on difficult sites." The platform-wide
// page_timeout_ms default (30s) is fine for the local Chromium; every
// managed-browser navigation should use at least this floor instead.
export const MANAGED_BROWSER_MIN_PAGE_TIMEOUT_MS = 120_000;
// Confirmed live and via production logs: Bright Data's own challenge-solving
// for a Cloudflare "Just a moment..." interstitial took ~22s in a normal
// run, but a real failed production run logged 4 internal navigations and
// ran the full 64s before we gave up -- session-to-session variance is wide
// enough that the challenge-clearance wait needs the SAME budget as the page
// load itself (page_timeout_ms) for managed-browser crawls, not a smaller
// fixed sub-ceiling (the platform default 20s/15s, which is fine for a local
// browser's near-instant redirect). See waitForBotChallengeClearance call
// sites in crawler.service.ts and detail-enrichment.service.ts.

// Residential proxies are slower than a direct connection and may have to
// clear a bot challenge first, so proxy-browser navigations get a longer floor
// than the local default -- but far below MANAGED_BROWSER_MIN_PAGE_TIMEOUT_MS
// (Bright Data solves captchas remotely; here the challenge is JS-only).
export const PROXY_BROWSER_MIN_PAGE_TIMEOUT_MS = 60_000;
// Ceiling on how long to wait for a bot challenge to clear on a proxy page
// (the local-browser defaults, 15-20s, are too short for a cold-context solve
// over a residential proxy).
export const PROXY_BROWSER_CHALLENGE_WAIT_MS = 45_000;

// waitForSelector resolves on the FIRST matching card, but a listing page keeps
// filling the DOM after that -- so counting immediately undercounts the page.
// Measured live on hellashomes.gr through a residential proxy: 14 cards the
// instant the selector matched, 19 a second later, and stable at 19 from then
// on. Reading the count too early silently drops those listings from the crawl
// (and, worse, makes a full page look like a partial one downstream). So poll
// until the count stops growing, then move on.
export const LISTING_COUNT_SETTLE_POLL_MS = 400;
export const LISTING_COUNT_SETTLE_MAX_MS = 6_000;
