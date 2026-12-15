import {
  adoptRenamedListingUrls,
  adoptTrailingSlashVariants,
  trailingSlashVariant,
} from './source-url-variant.util';

describe('trailingSlashVariant', () => {
  it('toggles the trailing slash of the path', () => {
    expect(trailingSlashVariant('https://a.gr/property/585/')).toBe(
      'https://a.gr/property/585',
    );
    expect(trailingSlashVariant('https://a.gr/property/585')).toBe(
      'https://a.gr/property/585/',
    );
  });

  it('keeps the query string', () => {
    expect(trailingSlashVariant('https://a.gr/p/1?language=gr')).toBe(
      'https://a.gr/p/1/?language=gr',
    );
  });

  it('returns null for the root path or an invalid URL', () => {
    expect(trailingSlashVariant('https://a.gr/')).toBeNull();
    expect(trailingSlashVariant('not a url')).toBeNull();
  });
});

describe('adoptTrailingSlashVariants', () => {
  function makePrisma(storedUrls: string[]) {
    const stored = new Set(storedUrls);
    const renames: Array<[string, string]> = [];
    const prisma = {
      sourceProperty: {
        findMany: jest.fn(
          async ({ where }: { where: { source_url: { in: string[] } } }) =>
            where.source_url.in
              .filter((url) => stored.has(url))
              .map((source_url) => ({ source_url })),
        ),
        updateMany: jest.fn(
          async ({
            where,
            data,
          }: {
            where: { source_url: string };
            data: { source_url: string };
          }) => {
            renames.push([where.source_url, data.source_url]);
            return { count: 1 };
          },
        ),
      },
    };
    return { prisma: prisma as never, renames };
  }

  it('renames a stored row whose URL only differs by the trailing slash', async () => {
    const { prisma, renames } = makePrisma(['https://a.gr/property/1/']);
    const count = await adoptTrailingSlashVariants(prisma, 'agency', [
      'https://a.gr/property/1',
    ]);
    expect(count).toBe(1);
    expect(renames).toEqual([
      ['https://a.gr/property/1/', 'https://a.gr/property/1'],
    ]);
  });

  it('leaves exact matches alone', async () => {
    const { prisma, renames } = makePrisma(['https://a.gr/property/1']);
    await adoptTrailingSlashVariants(prisma, 'agency', [
      'https://a.gr/property/1',
    ]);
    expect(renames).toEqual([]);
  });

  it('does not rename when both spellings are already stored', async () => {
    const { prisma, renames } = makePrisma([
      'https://a.gr/property/1',
      'https://a.gr/property/1/',
    ]);
    await adoptTrailingSlashVariants(prisma, 'agency', [
      'https://a.gr/property/1',
    ]);
    expect(renames).toEqual([]);
  });

  it('does not rename when both spellings were crawled', async () => {
    const { prisma, renames } = makePrisma(['https://a.gr/property/1/']);
    await adoptTrailingSlashVariants(prisma, 'agency', [
      'https://a.gr/property/1',
      'https://a.gr/property/1/',
    ]);
    expect(renames).toEqual([]);
  });
});

describe('adoptRenamedListingUrls', () => {
  type Row = {
    id: string;
    source_url: string;
    last_seen_at: Date | null;
    property_id: string;
  };
  function makePrisma(rows: Row[]) {
    const renames: Array<[string, string]> = [];
    const prisma = {
      sourceProperty: {
        findMany: jest.fn(
          async ({
            where,
          }: {
            where: {
              source_url?: { in: string[] };
              property_id?: { in: string[] };
            };
          }) =>
            rows.filter((r) =>
              where.source_url
                ? where.source_url.in.includes(r.source_url)
                : where.property_id!.in.includes(r.property_id),
            ),
        ),
        updateMany: jest.fn(
          async ({
            where,
            data,
          }: {
            where: { id: string; source_url: string };
            data: { source_url: string };
          }) => {
            renames.push([where.source_url, data.source_url]);
            return { count: 1 };
          },
        ),
      },
    };
    return { prisma: prisma as never, renames };
  }
  const OLD = 'https://adam.gr/property/sale-flat-ano-patisia/5811?lang=el';
  const NEW = 'https://adam.gr/property/sale-flat-patisia/5811?lang=el';
  const row = (over: Partial<Row> = {}): Row => ({
    id: 'sp1',
    source_url: OLD,
    last_seen_at: new Date('2026-11-27'),
    property_id: '5811',
    ...over,
  });

  it('moves the stored listing to its new link when the code matches', async () => {
    const { prisma, renames } = makePrisma([row()]);
    expect(
      await adoptRenamedListingUrls(
        prisma,
        'a',
        [{ source_url: NEW, code: '5811' }],
        new Date('2026-11-28'),
      ),
    ).toBe(1);
    expect(renames).toEqual([[OLD, NEW]]);
  });

  it('adopts only a listing seen in the last 10 days', async () => {
    const NOW = new Date('2026-11-28');
    const recent = makePrisma([row()]);
    expect(
      await adoptRenamedListingUrls(
        recent.prisma,
        'a',
        [{ source_url: NEW, code: '5811' }],
        NOW,
      ),
    ).toBe(1);
    const reused = makePrisma([row({ last_seen_at: new Date('2026-10-12') })]);
    expect(
      await adoptRenamedListingUrls(
        reused.prisma,
        'a',
        [{ source_url: NEW, code: '5811' }],
        new Date('2026-11-07'),
      ),
    ).toBe(0);
  });

  it('ignores an old row of the same code not seen for weeks', async () => {
    const { prisma, renames } = makePrisma([
      row(),
      row({
        id: 'sp0',
        source_url: OLD + '&p=3',
        last_seen_at: new Date('2026-10-01'),
      }),
    ]);
    expect(
      await adoptRenamedListingUrls(
        prisma,
        'a',
        [{ source_url: NEW, code: '5811' }],
        new Date('2026-11-28'),
      ),
    ).toBe(1);
    expect(renames).toEqual([[OLD, NEW]]);
  });

  it('does nothing when the code is ambiguous or the old link was crawled too', async () => {
    const twins = makePrisma([
      row(),
      row({ id: 'sp2', source_url: OLD + '&x' }),
    ]);
    expect(
      await adoptRenamedListingUrls(
        twins.prisma,
        'a',
        [{ source_url: NEW, code: '5811' }],
        new Date('2026-11-28'),
      ),
    ).toBe(0);
    const bothCrawled = makePrisma([row()]);
    expect(
      await adoptRenamedListingUrls(
        bothCrawled.prisma,
        'a',
        [
          { source_url: NEW, code: '5811' },
          { source_url: OLD, code: '5811' },
        ],
        new Date('2026-11-28'),
      ),
    ).toBe(0);
    const sameCodeTwice = makePrisma([row()]);
    expect(
      await adoptRenamedListingUrls(
        sameCodeTwice.prisma,
        'a',
        [
          { source_url: NEW, code: '5811' },
          { source_url: NEW + '&y', code: '5811' },
        ],
        new Date('2026-11-28'),
      ),
    ).toBe(0);
  });

  it('does nothing when the new link is already stored or the code has no digit', async () => {
    const stored = makePrisma([
      row(),
      row({ id: 'sp2', source_url: NEW, property_id: 'x' }),
    ]);
    expect(
      await adoptRenamedListingUrls(
        stored.prisma,
        'a',
        [{ source_url: NEW, code: '5811' }],
        new Date('2026-11-28'),
      ),
    ).toBe(0);
    const noDigit = makePrisma([row({ property_id: 'villa' })]);
    expect(
      await adoptRenamedListingUrls(
        noDigit.prisma,
        'a',
        [{ source_url: NEW, code: 'villa' }],
        new Date('2026-11-28'),
      ),
    ).toBe(0);
  });
});
