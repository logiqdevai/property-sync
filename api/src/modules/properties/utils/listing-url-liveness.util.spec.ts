import {
  buildMissingListingUrl,
  checkListingLiveness,
  siteReportsMissingListings,
} from './listing-url-liveness.util';

const respond = (
  status: number,
  finalUrl: string,
  body = '<title>Flat for rent</title>',
) =>
  (async () =>
    ({
      status,
      url: finalUrl,
      text: async () => body,
    }) as unknown as Response) as unknown as typeof fetch;

const URL_A = 'https://site.gr/property/123/';

describe('checkListingLiveness', () => {
  it('404 and 410 are gone', async () => {
    expect(
      await checkListingLiveness(URL_A, { fetchImpl: respond(404, URL_A) }),
    ).toBe('gone');
    expect(
      await checkListingLiveness(URL_A, { fetchImpl: respond(410, URL_A) }),
    ).toBe('gone');
  });

  it('redirect to the homepage or a /404 page is gone', async () => {
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(200, 'https://site.gr/'),
      }),
    ).toBe('gone');
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(200, 'https://site.gr/404'),
      }),
    ).toBe('gone');
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(200, 'https://site.gr/el-GR'),
      }),
    ).toBe('gone');
  });

  it('a 200 on the same URL is live', async () => {
    expect(
      await checkListingLiveness(URL_A, { fetchImpl: respond(200, URL_A) }),
    ).toBe('live');
  });

  it('a redirect to another real page (slug change) is live', async () => {
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(200, 'https://site.gr/property/123-new-slug/'),
      }),
    ).toBe('live');
  });

  it('a 200 page titled "not found" is gone', async () => {
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(200, URL_A, '<title>Page not found</title>'),
      }),
    ).toBe('gone');
  });

  it('a bot-challenge page is unknown, not live', async () => {
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(
          200,
          'https://site.gr/__browser-challenge?token=x',
          '<title>Browser verification</title>',
        ),
      }),
    ).toBe('unknown');
    expect(
      await checkListingLiveness(URL_A, {
        fetchImpl: respond(200, URL_A, '<title>Just a moment...</title>'),
      }),
    ).toBe('unknown');
  });

  it('blocked, throttled, erroring or unreachable is unknown', async () => {
    for (const status of [403, 405, 429, 500, 503]) {
      expect(
        await checkListingLiveness(URL_A, {
          fetchImpl: respond(status, URL_A),
        }),
      ).toBe('unknown');
    }
    const failing = (async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    expect(await checkListingLiveness(URL_A, { fetchImpl: failing })).toBe(
      'unknown',
    );
  });
});

describe('buildMissingListingUrl', () => {
  it('replaces every number in the path, keeping the query', () => {
    expect(
      buildMissingListingUrl(
        'https://www.adamktimatiki.gr/property/sale-flat-athens/5811?lang=el',
      ),
    ).toBe(
      'https://www.adamktimatiki.gr/property/sale-flat-athens/987654321?lang=el',
    );
    expect(
      buildMissingListingUrl('https://site.gr/akinita/flat-120-sqm-4521/'),
    ).toBe('https://site.gr/akinita/flat-987654321-sqm-987654321/');
  });

  it('replaces a leading id and any other number in the slug', () => {
    expect(
      buildMissingListingUrl(
        'https://cretahouses.gr/properties/1720-house-2-bedrooms',
      ),
    ).toBe(
      'https://cretahouses.gr/properties/987654321-house-987654321-bedrooms',
    );
  });

  it('replaces an id query parameter', () => {
    expect(
      buildMissingListingUrl('https://site.gr/pdetails?id=%CE%A3-145'),
    ).toBe('https://site.gr/pdetails?id=987654321');
  });

  it('replaces the last segment when there is no number', () => {
    expect(
      buildMissingListingUrl('https://site.gr/listing/sea-view-villa/'),
    ).toBe('https://site.gr/listing/listing-987654321/');
    expect(buildMissingListingUrl('not a url')).toBeNull();
  });
});

describe('siteReportsMissingListings', () => {
  it('false when the site calls a made-up listing live (SPA)', async () => {
    const spa = (async (url: string) =>
      ({
        status: 200,
        url,
        text: async () => '<title>Adam</title>',
      }) as unknown as Response) as unknown as typeof fetch;
    expect(await siteReportsMissingListings(URL_A, { fetchImpl: spa })).toBe(
      false,
    );
  });

  it('true when the made-up listing is gone or the answer is unclear', async () => {
    expect(
      await siteReportsMissingListings(URL_A, {
        fetchImpl: respond(404, URL_A),
      }),
    ).toBe(true);
    expect(
      await siteReportsMissingListings(URL_A, {
        fetchImpl: respond(200, 'https://site.gr/'),
      }),
    ).toBe(true);
    expect(
      await siteReportsMissingListings(URL_A, {
        fetchImpl: respond(503, URL_A),
      }),
    ).toBe(true);
  });
});
