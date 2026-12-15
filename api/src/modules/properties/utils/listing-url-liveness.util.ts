import { isAccessBarrierTitle } from '@/integrations/crawler/block-handling/block-handling.utils';

export type ListingLiveness = 'gone' | 'live' | 'unknown';

const NOT_FOUND_TITLE = /404|not\s*found|δεν\s+βρέθηκε|δεν\s+υπάρχει/i;
const CHALLENGE_TITLE =
  /browser\s+verification|verify(ing)?\s+you\s+are\s+(a\s+)?human|attention\s+required|captcha/i;

/**
 * Asks the agency's own site whether a listing page still exists, so a crawl
 * that merely failed to *see* a listing (timeout, pagination hiccup) does not
 * unpublish it.
 *
 *  - 'gone':    404/410, or redirected to the homepage / a 404-looking page, or
 *               a 2xx page whose <title> says not found.
 *  - 'live':    2xx on the same listing (a redirect to another real page, e.g. a
 *               canonical slug change, also counts as live).
 *  - 'unknown': blocked/throttled/erroring/unreachable. The caller falls back to
 *               its previous behaviour, so a bot-protected site never makes
 *               removals *less* likely than before.
 */
export async function checkListingLiveness(
  url: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ListingLiveness> {
  const { timeoutMs = 15_000, fetchImpl = fetch } = options;
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml',
      },
    });

    if (response.status === 404 || response.status === 410) return 'gone';
    if (response.status < 200 || response.status >= 300) return 'unknown';

    const finalUrl = new URL(response.url || url);
    const requested = new URL(url);
    if (finalUrl.href !== requested.href) {
      const path = finalUrl.pathname.replace(/\/+$/, '');
      if (path === '' || /(^|\/)(404|not-?found)(\/|$)/i.test(path)) {
        return 'gone';
      }
      // Language-prefix-only homepages (/el, /el-GR) are also "the homepage".
      if (/^\/[a-z]{2}(-[A-Za-z]{2})?$/.test(path)) return 'gone';
    }

    // A bot-challenge page proves nothing about the listing (cretahouses
    // redirects browser-like requests to /__browser-challenge, 2026-12-15).
    if (/challenge|captcha/i.test(finalUrl.pathname)) return 'unknown';

    const body = await response.text();
    const title = /<title[^>]*>([^<]*)/i.exec(body)?.[1] ?? '';
    if (isAccessBarrierTitle(title) || CHALLENGE_TITLE.test(title)) {
      return 'unknown';
    }
    if (NOT_FOUND_TITLE.test(title)) return 'gone';
    return 'live';
  } catch {
    return 'unknown';
  }
}

const MISSING_LISTING_ID = '987654321';
const ID_QUERY_PARAM = /^(id|property_?id|pid|listing_?id|code|ref)$/i;

/**
 * A URL shaped like `listingUrl` that points at a listing which cannot exist:
 * the id query parameter, else every number in the path, else the last path
 * segment, is replaced by a made-up id. A wrong guess at the URL shape gives a
 * 404, which keeps the site's liveness answers trusted (the old behaviour).
 */
export function buildMissingListingUrl(listingUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(listingUrl);
  } catch {
    return null;
  }
  for (const key of [...url.searchParams.keys()]) {
    if (ID_QUERY_PARAM.test(key)) {
      url.searchParams.set(key, MISSING_LISTING_ID);
      return url.href;
    }
  }
  const path = url.pathname;
  // Every number, not just the last: cretahouses routes
  // "/properties/1720-house-...-2-bedrooms" by its leading id, so swapping only
  // the trailing "2" still opened listing 1720.
  if (/\d/.test(path)) {
    url.pathname = path.replace(/\d+/g, MISSING_LISTING_ID);
    return url.href;
  }
  const trailingSlash = path.endsWith('/');
  const segments = path.replace(/\/+$/, '').split('/');
  segments[segments.length - 1] = `listing-${MISSING_LISTING_ID}`;
  url.pathname = segments.join('/') + (trailingSlash ? '/' : '');
  return url.href;
}

/**
 * Whether `checkListingLiveness` can be trusted on this site: it is asked about
 * a listing that cannot exist, and must not call it live. Single-page-app sites
 * (adamktimatiki, 2026-12-15) answer 200 for any URL, so every listing the
 * agency took down "still loaded" and was never removed.
 */
export async function siteReportsMissingListings(
  sampleListingUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const probe = buildMissingListingUrl(sampleListingUrl);
  if (!probe) return false;
  return (await checkListingLiveness(probe, options)) !== 'live';
}
