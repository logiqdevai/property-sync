import {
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
