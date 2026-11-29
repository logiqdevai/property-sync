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
