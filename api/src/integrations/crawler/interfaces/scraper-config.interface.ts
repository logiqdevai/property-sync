import type { Page } from 'playwright';

export type FieldType = 'text' | 'href' | 'src' | 'background_image';

export interface FieldDef {
  selector: string;
  type: FieldType;
}

export type PaginationType =
  | 'next_button'
  | 'load_more'
  | 'infinite_scroll'
  | 'url_param'
  | 'none'
  | 'NEXT_BUTTON'
  | 'LOAD_MORE'
  | 'INFINITE_SCROLL'
  | 'URL_PARAM'
  | 'NONE';

export interface PaginationConfig {
  type: PaginationType;
  selector?: string;
  url_param?: string;
}

export interface DetailPageConfig {
  image_selector?: string;
  // 'href' reads the matched element's own href attribute -- for lightbox/gallery
  // patterns where a thumbnail <img> is wrapped in an <a href="full-size.jpg">
  // and only the anchor exposes the full-resolution URL (the <img src> is a tiny
  // thumbnail). Point image_selector at the anchor itself in that case.
  image_type?: 'src' | 'background_image' | 'href';
  description_selector?: string;
  // When true, description_selector's EVERY match is used (document order,
  // joined by a blank line) instead of only the first. For sites that split
  // the text over several blocks, e.g. a generated summary plus an optional
  // hand-written "detailed description" that only some listings have; list
  // each block in the selector, comma-separated.
  description_join_all?: boolean;
  specs_selector?: string;
  features_selector?: string;
  external_id_source?: 'url_path' | 'selector';
  external_id_selector?: string;
  // Read this attribute of the external_id_selector element instead of its text
  // (e.g. 'class' on 'body', where WordPress writes "postid-42520").
  external_id_attribute?: string;
  // Regex applied to that text/attribute; the first capture group is the code
  // (e.g. 'postid-(\\d+)'). No match means no code (URL fallback).
  external_id_pattern?: string;
  // When set, overrides raw.title / raw.price with the (usually more complete/clean)
  // text found on the detail page, since listing cards often have shorter/dirtier text.
  title_selector?: string;
  price_selector?: string;
  location_selector?: string;
  // Put the listing card's photo first instead of last. For sites whose
  // detail gallery leaves out the agency's main (featured) photo, which then
  // only arrives from the listing card and would otherwise end up last.
  listing_image_first?: boolean;
  // Query params added to the URL when a detail page is OPENED (never to the
  // stored source_url, which is the listing's identity). For sites that pick
  // the page language from a cookie/param and default a cookie-less visitor
  // (every detail page opens in a fresh browser context) to another language,
  // e.g. { language: 'gr' }. Pair with the same param on start_url.
  url_query?: Record<string, string>;
}

export interface ScraperConfig {
  start_url: string;
  // More listing-walk entry points on the SAME site, walked in order after
  // start_url within the same crawl run (same listing_selector, fields,
  // pagination and detail_page). For sites whose search can only return one
  // category/section per URL. The run succeeds only if EVERY sweep succeeds, so
  // a failed sweep can never make its listings look removed. Ignored by the
  // desktop/Chrome-MCP crawls, which only read start_url.
  extra_start_urls?: string[];
  // Query params to KEEP on each listing's stored source_url (its identity);
  // every other param is dropped. For sites whose card links carry the search
  // state (page number, filters), which would change a listing's URL whenever
  // it moves to another results page and make it look new + removed. E.g.
  // ['id'] turns /pdetails?purpose=1&p=3&id=X into /pdetails?id=X. The detail
  // page is then opened at that shorter URL, so check it still loads.
  source_url_keep_params?: string[];
  listing_selector: string;
  fields?: Record<string, string | FieldDef>;
  pagination?: PaginationConfig;
  detail_page?: DetailPageConfig;
  // When true, a property about to be marked REMOVED (missing from the current crawl) is first
  // checked for a "SOLD" stamp baked into the pixels of its primary image (agencies that don't
  // expose sold status as page text/markup, only as a burned-in watermark on the cover photo) —
  // see property-normalization.service.ts#detectRemovalsAndReappearances.
  sold_watermark_check?: boolean;
}

export interface CrawlItem {
  source_url: string;
  raw: Record<string, unknown>;
}

export interface CrawlStep {
  ts: string;
  msg: string;
  [key: string]: unknown;
}

export interface CrawlResult {
  items: CrawlItem[];
  steps: CrawlStep[];
  success: boolean;
  errorSummary?: string | null;
  networkError?: boolean;
  zeroListingsPage0?: boolean;
}

// Distinguishes "pagination legitimately ended" (last page reached, button gone) from
// "pagination was cut short by a real error" (e.g. a non-2xx response on a later page) --
// the latter must fail the crawl run with the real error instead of silently reporting
// whatever was scraped so far as a complete success.
export interface PaginationAdvanceResult {
  advanced: boolean;
  networkError?: boolean;
  errorMessage?: string;
  // Set only when a dead managed-browser session forced a reconnect mid-
  // pagination (see CrawlerService.reconnectManagedPage) -- the caller must
  // use this Page (and its BrowserContext) for every subsequent operation
  // instead of the one it originally passed in, which is now closed.
  page?: Page;
}
