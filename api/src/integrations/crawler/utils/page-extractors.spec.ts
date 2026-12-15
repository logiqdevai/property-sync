import { chromium, type Browser, type Page } from 'playwright';
import type { CrawlItem } from '../interfaces/scraper-config.interface';
import {
  applyDetailResult,
  extractDetailPage,
  extractListingCards,
} from './page-extractors';

// The desktop crawler app receives these functions as source text (`fn.toString()`) and runs them
// in its own Chrome as `(${source})(${JSON.stringify(arg)})`. Evaluating them the same way here
// proves the compiled functions are self-contained (no helper or import referenced from outside).
const runAsSource = <T>(
  page: Page,
  fn: (arg: never) => unknown,
  arg: unknown,
): Promise<T> =>
  page.evaluate(`(${fn.toString()})(${JSON.stringify(arg)})`) as Promise<T>;

describe('page extractors (served to the desktop crawler as source)', () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
  }, 60_000);

  // Listing urls resolve against the page url (like the server crawler), so load a real url.
  const serve = async (url: string, html: string) => {
    await page.route(url, (route) =>
      route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }),
    );
    await page.goto(url);
  };

  afterAll(async () => {
    await browser?.close();
  });

  it('extracts listing cards, resolving relative urls and lazy images', async () => {
    await serve(
      'https://agency.example/listings/',
      `
      <div class="card">
        <a class="link" href="/property/1">Villa</a>
        <span class="price"><del>€300.000</del> €250.000</span>
        <img src="data:image/gif;base64,R0lGOD" data-src="https://cdn.example/1.jpg">
      </div>
      <div class="card"><span class="price">€100</span></div>
      <div class="card">
        <a class="link" href="https://agency.example/property/2">Flat</a>
        <div style="background-image: url('https://cdn.example/2.jpg')"></div>
        <img src="u_photos/S-2.jpg">
      </div>`,
    );

    const items = await runAsSource<CrawlItem[]>(page, extractListingCards, {
      listingSelector: '.card',
      fields: {
        title: '.link',
        url: { selector: '.link', type: 'href' },
        price: '.price del',
      },
    });

    expect(items).toHaveLength(2); // the card without a link is skipped
    expect(items[0].source_url).toBe('https://agency.example/property/1');
    expect(items[0].raw.title).toBe('Villa');
    expect(items[0].raw.price).toBe('€300.000 €250.000'); // struck price reads the parent
    expect(items[0].raw._all_images).toEqual(['https://cdn.example/1.jpg']);
    expect(items[1].raw._all_images).toEqual([
      'https://cdn.example/2.jpg',
      'https://agency.example/listings/u_photos/S-2.jpg', // relative src resolved
    ]);
  });

  it('extracts a detail page and merges it like a scheduled crawl', async () => {
    await page.setContent(`
      <h1 class="t">Sea view villa</h1>
      <div class="gallery">
        <img src="https://cdn.example/a.jpg"><img src="https://cdn.example/logo.png">
      </div>
      <div class="desc">A lovely villa by the sea.</div>
      <script>var lat = 35.5138; var long = 24.0180;</script>`);

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {
        image_selector: '.gallery img',
        description_selector: '.desc',
        title_selector: '.t',
      },
    );

    expect(detail.images).toEqual(['https://cdn.example/a.jpg']); // logo dropped
    expect(detail.raw_detail_text).toContain('lovely villa');
    expect(detail.title).toBe('Sea view villa');
    expect(detail.latitude).toBeCloseTo(35.5138);

    const item: CrawlItem = {
      source_url: 'https://agency.example/property/1',
      raw: { title: 'Villa', _all_images: ['https://cdn.example/card.jpg'] },
    };
    applyDetailResult(item, detail, { image_selector: '.gallery img' });
    expect(item.raw.title).toBe('Sea view villa');
    expect(item.raw._all_images).toEqual([
      'https://cdn.example/a.jpg',
      'https://cdn.example/card.jpg',
    ]);
    expect(item.raw._lat_lng).toBe(`${detail.latitude},${detail.longitude}`);
  });

  it('reads a photo list kept as a JSON array in a data attribute', async () => {
    await serve(
      'https://agency.example/property/9',
      `<div class="gallery" data-gallery='["/up/1.webp","/up/2.webp",{"image":"/up/3.webp"}]'>
         <img src="/up/1.webp">
       </div>
       <div class="broken" data-gallery="not json"></div>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      { image_selector: '.gallery, .broken', image_type: 'src' },
    );

    expect(detail.images).toEqual([
      'https://agency.example/up/1.webp',
      'https://agency.example/up/2.webp',
      'https://agency.example/up/3.webp',
    ]);
  });

  it('reads coordinates from schema.org JSON-LD geo data', async () => {
    await serve(
      'https://agency.example/property/10',
      `<h1>House</h1>
       <script type="application/ld+json">not json</script>
       <script type="application/ld+json">{"@type":"Product","name":"House","geo":{"@type":"GeoCoordinates","latitude":40.779441,"longitude":"21.407474"}}</script>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {},
    );

    expect(detail.latitude).toBeCloseTo(40.779441, 5);
    expect(detail.longitude).toBeCloseTo(21.407474, 5);
  });

  it('reads coordinates from `var latitude` / `var longitude` script variables', async () => {
    await serve(
      'https://agency.example/property/12',
      `<h1>House</h1>
       <script>var latitude = 37.7547; var longitude = 26.9772; var zoom = 0;</script>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {},
    );

    expect(detail.latitude).toBeCloseTo(37.7547, 5);
    expect(detail.longitude).toBeCloseTo(26.9772, 5);
  });

  it('reads `const lat` / `const lon` script variables', async () => {
    await serve(
      'https://agency.example/property/14',
      `<h1>House</h1><script>const lat = 39.665; const lon = 20.8537;</script>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {},
    );

    expect(detail.latitude).toBeCloseTo(39.665, 5);
    expect(detail.longitude).toBeCloseTo(20.8537, 5);
  });

  it('joins every description block with description_join_all', async () => {
    await serve(
      'https://agency.example/property/15',
      `<div class="main"><p class="sum">Generated summary.</p></div>
       <div class="extra"><p>Hand-written detail.</p></div>
       <div class="extra"><p>Hand-written detail.</p></div>`,
    );

    const joined = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {
        description_selector: '.main .sum, .extra',
        description_join_all: true,
      },
    );
    const first = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      { description_selector: '.main .sum, .extra' },
    );

    expect(joined.raw_detail_text).toBe(
      'Generated summary.\n\nHand-written detail.',
    );
    expect(first.raw_detail_text).toBe('Generated summary.');
  });

  // stathopoulosmesitiko prints its code as "Κωδικός : 42520", "RH-42520-property",
  // or nothing; WordPress's body class always holds the same number.
  it('reads the code from an attribute with a pattern', async () => {
    const cfg = {
      external_id_source: 'selector',
      external_id_selector: 'body',
      external_id_attribute: 'class',
      external_id_pattern: 'postid-(\\d+)',
    };
    await serve(
      'https://agency.example/property/villa-41377/',
      `<html><body class="single postid-41377 property-template"><span class="property-meta-id">Κωδικός :</span></body></html>`,
    );
    const fromBlank = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      cfg,
    );
    await serve(
      'https://agency.example/property/oikopedo-33363/',
      `<html><body class="single postid-33363"><span class="property-meta-id">RH-33363-property</span></body></html>`,
    );
    const fromRh = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      cfg,
    );
    await serve(
      'https://agency.example/property/no-post/',
      `<html><body class="page"></body></html>`,
    );
    const none = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      cfg,
    );

    expect(fromBlank.external_id).toBe('41377');
    expect(fromRh.external_id).toBe('33363');
    expect(none.external_id).toBeNull();
  });

  it('reads "Label: <b>value</b>" rows after an icon', async () => {
    await serve(
      'https://agency.example/property/16',
      `<div class="specs">
         <div><p><i class="fas fa-angle-right"></i> Τιμή: <b>
           97.000€</b></p></div>
         <div><p><i class="fas fa-angle-right"></i> Κωδικός ακινήτου: <b>062</b></p></div>
         <p>Not a row <b>bold</b> text</p>
       </div>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      { specs_selector: '.specs' },
    );

    expect(detail.detail_specs['Κωδικός ακινήτου']).toBe('062');
    expect(detail.detail_specs['Τιμή']).toBe('97.000€');
    expect(detail.detail_specs['Not a row']).toBeUndefined();
  });

  it('ignores a map left at 0,0', async () => {
    await serve(
      'https://agency.example/property/13',
      `<h1>House</h1>
       <script>var map = L.map('map').setView([0, 0], 15); L.marker([0, 0]).addTo(map);</script>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {},
    );

    expect(detail.latitude ?? null).toBeNull();
    expect(detail.longitude ?? null).toBeNull();
  });

  it('reads label/value pairs built from a strong label and a span value', async () => {
    await serve(
      'https://agency.example/property/11',
      `<ul><li><div class="row"><strong>Εμβαδόν</strong> <span>326 τ.μ. - m²</span></div></li>
       <li><div class="row"><strong>Υπνοδωμάτια</strong> <span>3</span></div></li></ul>`,
    );

    const detail = await runAsSource<ReturnType<typeof extractDetailPage>>(
      page,
      extractDetailPage,
      {},
    );

    expect(detail.detail_specs).toMatchObject({
      Εμβαδόν: '326 τ.μ. - m²',
      Υπνοδωμάτια: '3',
    });
  });

  it('marks a failed detail page without touching the card data', () => {
    const item: CrawlItem = {
      source_url: 'https://x.example/1',
      raw: { title: 'Card' },
    };
    applyDetailResult(item, {
      error: 'redirected away',
      excludeFromCrawl: true,
    });
    expect(item.raw).toEqual({
      title: 'Card',
      _detail_enrichment_error: 'redirected away',
      _crawl_exclude: true,
    });
  });
});
