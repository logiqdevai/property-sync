import type { PrismaService } from '@/core/databases/prisma/prisma.service';

// A site that switches its listing links between `/property/585/` and
// `/property/585` must not get every listing re-created: SourceProperty is keyed
// on the exact source_url, so the new spelling looked like a brand-new listing,
// which made a second Property + UserProperty per listing (and, when the price
// had changed since, a second EstateWeb ad) while the old rows went stale and
// tripped the removal-spike guard (bougla/casadicreta/ktimatikieretrias/staspro,
// 2026-11-23).

// The same URL with the trailing slash of its path toggled, or null when there is
// nothing to toggle (root path, unparsable URL).
export function trailingSlashVariant(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const path = parsed.pathname;
  if (!path || path === '/') return null;
  parsed.pathname = path.endsWith('/') ? path.replace(/\/+$/, '') : `${path}/`;
  if (!parsed.pathname || parsed.pathname === '/') return null;
  // Keep the caller's exact spelling for everything but the path.
  const variant = parsed.href;
  return variant === url ? null : variant;
}

// Renames stored rows whose URL differs from a freshly crawled URL only by the
// trailing slash, so the upsert that follows updates the existing listing
// instead of creating a duplicate. Skipped when both spellings were crawled, or
// both are already stored (that pair needs a manual merge). Returns the number
// of rows renamed.
export async function adoptTrailingSlashVariants(
  prisma: PrismaService,
  sourceAgencyId: string,
  crawledUrls: string[],
): Promise<number> {
  const crawled = new Set(crawledUrls);
  const variantByUrl = new Map<string, string>();
  for (const url of crawled) {
    const variant = trailingSlashVariant(url);
    if (variant && !crawled.has(variant)) variantByUrl.set(url, variant);
  }
  if (variantByUrl.size === 0) return 0;

  const lookup = [...variantByUrl.keys(), ...variantByUrl.values()];
  const stored = new Set<string>();
  for (let i = 0; i < lookup.length; i += 500) {
    const rows = await prisma.sourceProperty.findMany({
      where: {
        source_agency_id: sourceAgencyId,
        source_url: { in: lookup.slice(i, i + 500) },
      },
      select: { source_url: true },
    });
    for (const row of rows) stored.add(row.source_url);
  }

  let renamed = 0;
  for (const [url, variant] of variantByUrl) {
    if (stored.has(url) || !stored.has(variant)) continue;
    const result = await prisma.sourceProperty.updateMany({
      where: { source_agency_id: sourceAgencyId, source_url: variant },
      data: { source_url: url },
    });
    renamed += result.count;
  }
  return renamed;
}

// A site that renames a listing's link (adamktimatiki changed
// ".../ανω-πατησια.../5811" to ".../πατησια.../5811", 2026-11-28) must not get a
// second listing: SourceProperty is keyed on source_url, so the new link made a
// second Property, UserProperty and EstateWeb ad while the old one went stale.
// Renames the stored row to the new link when the listing's code identifies it
// beyond doubt:
//  - the code has a digit and appears on exactly one item of this crawl;
//  - the new link is not stored yet, and exactly one stored row of the agency
//    with that code was seen within RENAMED_LINK_WINDOW_DAYS (older rows, e.g.
//    copies already cleaned up as REMOVED, are ignored): a real rename shows
//    the new link 1-4 days after the old one vanishes, while a code reused for
//    another listing weeks later (openhousechania: a 142 m² and an 82 m² flat,
//    26 days apart) must not inherit the old listing's history and CRM ad;
//  - that row's link was not crawled this run (the old link is really gone).
// Returns the number of rows renamed.
export const RENAMED_LINK_WINDOW_DAYS = 10;
export async function adoptRenamedListingUrls(
  prisma: PrismaService,
  sourceAgencyId: string,
  items: Array<{ source_url: string; code: string | null | undefined }>,
  now: Date = new Date(),
): Promise<number> {
  const seenSince = new Date(
    now.getTime() - RENAMED_LINK_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  );
  const crawled = new Set(items.map((item) => item.source_url));
  const codeCount = new Map<string, number>();
  for (const item of items) {
    const code = item.code?.trim();
    if (code && /\d/.test(code)) {
      codeCount.set(code, (codeCount.get(code) ?? 0) + 1);
    }
  }
  const candidates = items
    .map((item) => ({ url: item.source_url, code: item.code?.trim() ?? '' }))
    .filter((item) => codeCount.get(item.code) === 1);
  if (candidates.length === 0) return 0;

  const storedUrls = new Set<string>();
  const byCode = new Map<
    string,
    Array<{ id: string; source_url: string; last_seen_at: Date | null }>
  >();
  for (let i = 0; i < candidates.length; i += 500) {
    const chunk = candidates.slice(i, i + 500);
    const urlRows = await prisma.sourceProperty.findMany({
      where: {
        source_agency_id: sourceAgencyId,
        source_url: { in: chunk.map((c) => c.url) },
      },
      select: { source_url: true },
    });
    for (const row of urlRows) storedUrls.add(row.source_url);
    const codeRows = await prisma.sourceProperty.findMany({
      where: {
        source_agency_id: sourceAgencyId,
        property_id: { in: chunk.map((c) => c.code) },
      },
      select: {
        id: true,
        source_url: true,
        last_seen_at: true,
        property_id: true,
      },
    });
    for (const row of codeRows) {
      const list = byCode.get(row.property_id) ?? [];
      list.push(row);
      byCode.set(row.property_id, list);
    }
  }

  let renamed = 0;
  for (const { url, code } of candidates) {
    if (storedUrls.has(url)) continue;
    const recent = (byCode.get(code) ?? []).filter(
      (row) => row.last_seen_at !== null && row.last_seen_at >= seenSince,
    );
    if (recent.length !== 1) continue;
    const old = recent[0];
    if (crawled.has(old.source_url)) continue;
    const result = await prisma.sourceProperty.updateMany({
      where: { id: old.id, source_url: old.source_url },
      data: { source_url: url },
    });
    renamed += result.count;
  }
  return renamed;
}
