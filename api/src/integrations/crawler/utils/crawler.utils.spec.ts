import {
  canonicalSourceUrl,
  extractInternalIdFromSpecs,
  extractInternalIdFromText,
  extractSourcePropertyIds,
  withQueryParams,
} from './crawler.utils';

describe('extractInternalIdFromSpecs', () => {
  it('reads a numeric-category-prefixed code from a "Κωδικός" specs row', () => {
    expect(extractInternalIdFromSpecs({ Κωδικός: '4-2569' })).toBe('4-2569');
  });

  it('reads the abbreviated "Κωδ." label', () => {
    expect(extractInternalIdFromSpecs({ 'Κωδ.': 'GE3618 S' })).toBe('GE3618 S');
  });

  it('reads "Κωδικός Ακινήτου"', () => {
    expect(extractInternalIdFromSpecs({ 'Κωδικός Ακινήτου': 'PI-2901' })).toBe(
      'PI-2901',
    );
  });

  it('reads "Code"/"Reference"/"Property ID" labels', () => {
    expect(extractInternalIdFromSpecs({ Code: 'AB123' })).toBe('AB123');
    expect(extractInternalIdFromSpecs({ Reference: 'REF-9' })).toBe('REF-9');
    expect(extractInternalIdFromSpecs({ 'Property ID': '4308' })).toBe('4308');
  });

  it('ignores unrelated spec rows', () => {
    expect(
      extractInternalIdFromSpecs({ Εμβαδόν: '115 τ.μ', Όροφος: 'Ισόγειο' }),
    ).toBeNull();
  });

  it('is null when there are no specs', () => {
    expect(extractInternalIdFromSpecs(null)).toBeNull();
  });
});

describe('extractInternalIdFromText (unchanged free-text behaviour)', () => {
  it('still matches a labeled code in prose', () => {
    expect(extractInternalIdFromText('Κωδικός: AP 419, τιμή 100000€')).toBe(
      'AP419',
    );
  });

  it('returns null when nothing matches', () => {
    expect(
      extractInternalIdFromText('Πωλείται διαμέρισμα στο κέντρο'),
    ).toBeNull();
  });
});

describe('extractSourcePropertyIds', () => {
  it('prefers a specs-table code over the URL slug, keeping its category prefix (regression: docs/CLIENT-ISSUES-2026-10-01.md #4)', () => {
    const result = extractSourcePropertyIds(
      'https://www.bitsimis-real-homes.gr/property/2569/',
      {
        _detail_text: 'Περιγραφή\n\nΠΩΛΕΙΤΑΙ ΚΑΤΑΣΤΗΜΑ 115τμ...',
        _detail_specs: { Κωδικός: '4-2569' },
      },
    );

    expect(result).toEqual({ property_id: '2569', internal_id: '4-2569' });
  });

  it('falls back to the free-text code when there is no specs table', () => {
    const result = extractSourcePropertyIds(
      'https://example.gr/listing/some-slug',
      { _detail_text: 'Κωδικός: PI 29423. Διαμέρισμα 80τμ.' },
    );

    // A non-numeric URL slug ("some-slug") is overridden by the page code for
    // both fields (pre-existing behaviour -- see the WordPress/JetEngine note
    // in extractSourcePropertyIds).
    expect(result).toEqual({ property_id: 'PI29423', internal_id: 'PI29423' });
  });

  it('falls back to the URL slug when specs has no code-like label and text has none either', () => {
    const result = extractSourcePropertyIds('https://example.gr/property/555', {
      _detail_specs: { Εμβαδόν: '80 τ.μ' },
    });

    expect(result).toEqual({ property_id: '555', internal_id: '555' });
  });

  it('still prefers an explicit raw internal_id field over the specs table', () => {
    const result = extractSourcePropertyIds('https://example.gr/property/1', {
      _internal_id: 'OVERRIDE-1',
      _detail_specs: { Κωδικός: '4-2569' },
    });

    expect(result).toEqual({ property_id: '1', internal_id: 'OVERRIDE-1' });
  });

  it('never keeps a query string in a URL-derived code (adamktimatiki "6198?lang=el")', () => {
    const result = extractSourcePropertyIds(
      'https://www.adamktimatiki.gr/property/%CF%80%CF%89%CE%BB%CE%B7%CF%83%CE%B7/6198?lang=el',
      {},
    );

    expect(result).toEqual({ property_id: '6198', internal_id: '6198' });
  });

  it('ignores a #fragment in the URL', () => {
    expect(
      extractSourcePropertyIds('https://example.gr/property/777#gallery', {}),
    ).toEqual({ property_id: '777', internal_id: '777' });
  });

  it('uses an id query parameter when the path has no number (samoshome "pdetails?id=Σ-145")', () => {
    const result = extractSourcePropertyIds(
      'https://www.samoshome.gr/pdetails?id=%CE%A3-145',
      {},
    );

    expect(result).toEqual({ property_id: 'Σ-145', internal_id: 'Σ-145' });
  });

  it('keeps preferring the page code over a query id', () => {
    const result = extractSourcePropertyIds(
      'https://www.samoshome.gr/pdetails?id=145',
      {
        _internal_id: 'Σ-145',
      },
    );

    expect(result).toEqual({ property_id: '145', internal_id: 'Σ-145' });
  });
});

describe('withQueryParams', () => {
  it('adds params without touching the path', () => {
    expect(
      withQueryParams('https://www.staspro.gr/property/4790/', {
        language: 'gr',
      }),
    ).toBe('https://www.staspro.gr/property/4790/?language=gr');
  });

  it('overrides an existing value and keeps other params', () => {
    expect(
      withQueryParams('https://a.com/p?x=1&language=en', { language: 'gr' }),
    ).toBe('https://a.com/p?x=1&language=gr');
  });

  it('returns the url unchanged with no params or an unparseable url', () => {
    expect(withQueryParams('https://a.com/p', undefined)).toBe(
      'https://a.com/p',
    );
    expect(withQueryParams('https://a.com/p', {})).toBe('https://a.com/p');
    expect(withQueryParams('not a url', { a: 'b' })).toBe('not a url');
  });
});

describe('canonicalSourceUrl', () => {
  const longUrl =
    'https://www.site.gr/pdetails?purpose=1&category=&p=3&id=%CE%A3%2D822&requestpage=search';

  it('keeps only the configured params', () => {
    expect(
      canonicalSourceUrl(longUrl, { source_url_keep_params: ['id'] }),
    ).toBe('https://www.site.gr/pdetails?id=%CE%A3-822');
  });

  it('gives the same url whatever results page the card was on', () => {
    const config = { source_url_keep_params: ['id'] };
    expect(canonicalSourceUrl(longUrl, config)).toBe(
      canonicalSourceUrl(longUrl.replace('p=3', 'p=7'), config),
    );
  });

  it('keeps a non-UTF-8 (windows-1253) value byte-for-byte', () => {
    expect(
      canonicalSourceUrl(
        'https://www.samoshouse.gr/pdetails.asp?lng=&p=2&id=%CB%2D1070&requestpage=search.asp',
        { source_url_keep_params: ['id'] },
      ),
    ).toBe('https://www.samoshouse.gr/pdetails.asp?id=%CB%2D1070');
  });

  it('drops the query entirely when no kept param is present', () => {
    expect(
      canonicalSourceUrl('https://a.com/x?p=2', {
        source_url_keep_params: ['id'],
      }),
    ).toBe('https://a.com/x');
  });

  it('leaves the url alone without the option or when unparseable', () => {
    expect(canonicalSourceUrl(longUrl, null)).toBe(longUrl);
    expect(canonicalSourceUrl(longUrl, {})).toBe(longUrl);
    expect(
      canonicalSourceUrl('not a url', { source_url_keep_params: ['id'] }),
    ).toBe('not a url');
  });
});
