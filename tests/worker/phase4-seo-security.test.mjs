// Test Phase 4: Sitemap Index phủ 28.5k truyện từ R2 (0 lượt đọc D1),
// chặn AI bots trong robots.txt, và rate-limit EPUB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

async function setup(t, { withCatalog = true } = {}) {
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { SITE_ORIGIN: 'https://hacdaotruyen.com' },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  await db.prepare(`INSERT INTO novels (slug, title, published, has_epub) VALUES ('demo', 'Demo', 1, 1)`).run();

  const r2 = await mf.getR2Bucket('CHAPTERS');
  await r2.put('demo/book.epub', new Uint8Array([80, 75, 3, 4]));
  if (withCatalog) {
    const version = 'feedcafe12345678';
    await r2.put('catalog/manifest.json', JSON.stringify({
      v: 1,
      version,
      index_key: `catalog/index-${version}.json`,
      generated_at: '2026-12-04T00:00:00Z',
      counts: { 'all|0': 12000, 'all|1': 12000, 'ongoing|0': 6000, 'ongoing|1': 6000, 'completed|0': 6000, 'completed|1': 6000 },
      stats: { total_novels: 12000, total_chapters: 1000, total_glossary: 10, translated_chapters: 500, translated_novels: 10 },
      genres_raw: ['Tiên Hiệp'],
    }));
    await r2.put(`catalog/index-${version}.json`, JSON.stringify({
      v: 1,
      version,
      fields: ['slug', 'updated_at'],
      rows: [
        ['demo', 1733270400],
        ['truyen-hai', 1733184000],
      ],
    }));
  }
  return { mf, db, r2 };
}

test('robots.txt chặn AI crawlers + trang cá nhân /library, /lich-su', async t => {
  const { mf } = await setup(t);
  const res = await mf.dispatchFetch('http://test.invalid/robots.txt', { headers: { 'CF-Connecting-IP': '1.2.3.4' } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /Disallow: \/library/);
  assert.match(text, /Disallow: \/lich-su/);
  for (const bot of ['GPTBot', 'ClaudeBot', 'CCBot', 'Bytespider', 'Amazonbot']) {
    assert.match(text, new RegExp(`User-agent: ${bot}\\nDisallow: /`));
  }
});

test('sitemap.xml dùng Sitemap Index từ R2 Catalog (phủ 12.000 truyện → 3 shard) và /sitemaps/*.xml', async t => {
  const { mf } = await setup(t, { withCatalog: true });
  const idxRes = await mf.dispatchFetch('http://test.invalid/sitemap.xml', { headers: { 'CF-Connecting-IP': '2.3.4.5' } });
  assert.equal(idxRes.status, 200);
  const idxXml = await idxRes.text();
  assert.match(idxXml, /<sitemapindex/);
  assert.match(idxXml, /https:\/\/hacdaotruyen\.com\/sitemaps\/static\.xml/);
  assert.match(idxXml, /https:\/\/hacdaotruyen\.com\/sitemaps\/novels-0\.xml/);
  assert.match(idxXml, /https:\/\/hacdaotruyen\.com\/sitemaps\/novels-2\.xml/);
  assert.doesNotMatch(idxXml, /novels-3\.xml/);

  // Static shard
  const stRes = await mf.dispatchFetch('http://test.invalid/sitemaps/static.xml', { headers: { 'CF-Connecting-IP': '2.3.4.5' } });
  assert.equal(stRes.status, 200);
  const stXml = await stRes.text();
  assert.match(stXml, /https:\/\/hacdaotruyen\.com\/cho-dich/);

  // Novel shard 0 đọc từ R2 index
  const n0Res = await mf.dispatchFetch('http://test.invalid/sitemaps/novels-0.xml', { headers: { 'CF-Connecting-IP': '2.3.4.5' } });
  assert.equal(n0Res.status, 200);
  const n0Xml = await n0Res.text();
  assert.match(n0Xml, /https:\/\/hacdaotruyen\.com\/novel\/demo/);
  assert.match(n0Xml, /https:\/\/hacdaotruyen\.com\/novel\/truyen-hai/);

  // Shard vượt quá số dòng → 404
  const n9Res = await mf.dispatchFetch('http://test.invalid/sitemaps/novels-9.xml', { headers: { 'CF-Connecting-IP': '2.3.4.5' } });
  assert.equal(n9Res.status, 404);
});

test('GET /api/novels/:slug/epub có rate-limit riêng (chặn kéo hàng loạt > 10/giờ)', async t => {
  const { mf } = await setup(t, { withCatalog: false });
  const headers = { 'CF-Connecting-IP': '9.9.9.9' };
  for (let i = 0; i < 10; i++) {
    const r = await mf.dispatchFetch('http://test.invalid/api/novels/demo/epub', { headers });
    assert.equal(r.status, 200, `lần ${i + 1} phải thành công`);
  }
  const blocked = await mf.dispatchFetch('http://test.invalid/api/novels/demo/epub', { headers });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '60');
});

test('SEO: trang danh mục công khai (/cap-nhat, /epub, /cho-dich, /chinh-sach-bao-mat), /tac-gia/:author và noindex trang cá nhân (0 D1 reads)', async t => {
  const html = '<!doctype html><html><head><title>Hắc Đạo Truyện</title><meta name="description" content="Mặc định"><meta property="og:title" content="Mặc định"><meta name="twitter:card" content="summary_large_image"></head><body><div id="root"></div></body></html>';
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { SITE_ORIGIN: 'https://hacdaotruyen.com' },
    serviceBindings: {
      ASSETS: req => ['/index.html', '/'].includes(new URL(req.url).pathname)
        ? new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        : new Response('nf', { status: 404 }),
    },
  });
  t.after(() => mf.dispose());

  // 1. /epub?genre=Tiên+Hiệp: canonical bỏ query lọc, có CollectionPage + BreadcrumbList + hd-ssr + twitter/og image fallback.
  const epubRes = await mf.dispatchFetch('http://test.invalid/epub?genre=Ti%C3%AAn+Hi%E1%BB%87p&sort=views');
  assert.equal(epubRes.status, 200);
  const epubHtml = await epubRes.text();
  assert.match(epubHtml, /<title>Kho truyện &amp; Lọc truyện EPUB – Hắc Đạo Truyện<\/title>/);
  assert.match(epubHtml, /<link rel="canonical" href="https:\/\/hacdaotruyen\.com\/epub" \/>/);
  assert.match(epubHtml, /property="og:image" content="https:\/\/hacdaotruyen\.com\/og-banner\.jpg"/);
  assert.match(epubHtml, /name="twitter:image" content="https:\/\/hacdaotruyen\.com\/og-banner\.jpg"/);
  assert.match(epubHtml, /name="twitter:title" content="Kho truyện &amp; Lọc truyện EPUB – Hắc Đạo Truyện"/);
  assert.match(epubHtml, /<article class="hd-ssr">/);
  const epubLd = [...epubHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  assert.ok(epubLd.find(b => b['@type'] === 'CollectionPage' && b.url === 'https://hacdaotruyen.com/epub'));
  assert.ok(epubLd.find(b => b['@type'] === 'BreadcrumbList'));

  // 2. /cap-nhat, /cho-dich, /chinh-sach-bao-mat đều có canonical + title riêng.
  for (const [path, titlePart, schemaType] of [
    ['/cap-nhat', 'Mới cập nhật', 'CollectionPage'],
    ['/cho-dich', 'Truyện chờ dịch', 'CollectionPage'],
    ['/chinh-sach-bao-mat', 'Chính sách bảo mật', 'WebPage'],
    ['/ban-quyen', 'Bản quyền &amp; Yêu cầu gỡ bỏ \\(DMCA\\)', 'WebPage'],
    ['/phan-hoi', 'Phản hồi &amp; Góp ý', 'WebPage'],
  ]) {
    const body = await (await mf.dispatchFetch(`http://test.invalid${path}`)).text();
    assert.match(body, new RegExp(`<title>${titlePart} – Hắc Đạo Truyện</title>`), path);
    assert.match(body, new RegExp(`<link rel="canonical" href="https://hacdaotruyen\\.com${path}" />`), path);
    const blocks = [...body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
    assert.ok(blocks.find(b => b['@type'] === schemaType), `${path} thiếu ${schemaType}`);
  }

  // 3. /tac-gia/:author: giải mã UTF-8, escape XSS </script>, có ProfilePage + Person.
  const authorHtml = await (await mf.dispatchFetch('http://test.invalid/tac-gia/' + encodeURIComponent('Ái Tiềm Thủy Đích Ô Tặc </script>'))).text();
  assert.match(authorHtml, /<title>Tác giả Ái Tiềm Thủy Đích Ô Tặc &lt;\/script&gt; – Hắc Đạo Truyện<\/title>/);
  assert.match(authorHtml, /<article class="hd-ssr">/);
  assert.doesNotMatch(authorHtml, /Ô Tặc <\/script>"/);
  const authorLd = [...authorHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  const profile = authorLd.find(b => b['@type'] === 'ProfilePage');
  assert.ok(profile, 'có ProfilePage');
  assert.equal(profile.mainEntity.name, 'Ái Tiềm Thủy Đích Ô Tặc </script>');

  // 4. Route cá nhân / quản trị / epub-reader → chèn noindex, nofollow.
  for (const priv of ['/admin', '/admin/novels', '/login', '/account', '/library', '/lich-su', '/novel/demo/epub-reader']) {
    const body = await (await mf.dispatchFetch(`http://test.invalid${priv}`)).text();
    assert.match(body, /<meta name="robots" content="noindex, nofollow" \/>/, priv);
  }

  // 5. Trang đích thể loại /the-loai/:slug → 200 + CollectionPage + BreadcrumbList 3 cấp; slug lạ → 404 noindex.
  const genreRes = await mf.dispatchFetch('http://test.invalid/the-loai/tien-hiep');
  assert.equal(genreRes.status, 200);
  const genreHtml = await genreRes.text();
  assert.match(genreHtml, /<title>Truyện Tiên Hiệp Hay Nhất – Hắc Đạo Truyện<\/title>/);
  assert.match(genreHtml, /<link rel="canonical" href="https:\/\/hacdaotruyen\.com\/the-loai\/tien-hiep" \/>/);
  assert.match(genreHtml, /<article class="hd-ssr">/);
  const genreLd = [...genreHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  assert.ok(genreLd.find(b => b['@type'] === 'CollectionPage' && b.url === 'https://hacdaotruyen.com/the-loai/tien-hiep'));
  assert.equal(genreLd.find(b => b['@type'] === 'BreadcrumbList').itemListElement.length, 3);

  const badGenre = await mf.dispatchFetch('http://test.invalid/the-loai/khong-ton-tai');
  assert.equal(badGenre.status, 404);
  const badGenreHtml = await badGenre.text();
  assert.match(badGenreHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(badGenreHtml, /<div id="root"><\/div>/);

  // 6. Chống Soft-404: đường dẫn lạ trả HTTP 404 + noindex + title 404 nhưng giữ nguyên HTML SPA.
  for (const unknown of ['/duong-dan-khong-ton-tai-404', '/wp-admin']) {
    const res = await mf.dispatchFetch(`http://test.invalid${unknown}`);
    assert.equal(res.status, 404, unknown);
    const body = await res.text();
    assert.match(body, /<meta name="robots" content="noindex, nofollow" \/>/, unknown);
    assert.match(body, /<title>Không tìm thấy trang \(404\) – Hắc Đạo Truyện<\/title>/, unknown);
    assert.match(body, /<div id="root"><\/div>/, unknown);
  }
});

test('SEO GĐ 2: Sitemap tác giả /sitemaps/authors-*.xml từ R2 Catalog (lọc nhiễu & >=2 truyện) + /sitemaps/static.xml có /the-loai/*', async t => {
  const { mf, r2 } = await setup(t, { withCatalog: false });
  const version = 'a0b1c2d3e4f56789';
  await r2.put('catalog/manifest.json', JSON.stringify({
    v: 1,
    version,
    index_key: `catalog/index-${version}.json`,
    generated_at: '2026-12-08T00:00:00Z',
    total_novels: 10,
    total_authors: 2,
    counts: { 'all|0': 10, 'all|1': 0, 'ongoing|0': 10, 'ongoing|1': 0, 'completed|0': 0, 'completed|1': 0 },
    stats: { total_novels: 10, total_chapters: 100, total_glossary: 0, translated_chapters: 0, translated_novels: 0 },
    genres_raw: ['Tiên Hiệp'],
  }));
  await r2.put(`catalog/index-${version}.json`, JSON.stringify({
    v: 1,
    version,
    fields: ['slug', 'author', 'updated_at'],
    rows: [
      ['t1', 'Thần Đông', 1733270400],
      ['t2', 'thần đông', 1733356800],
      ['t3', 'Thần Đông', 1733184000],
      ['t4', 'Nhĩ Căn', 1733000000],
      ['t5', 'Nhĩ Căn', 1733100000],
      ['t6', 'Tác Giả Một Truyện', 1733100000],
      ['t7', 'Không rõ', 1733100000],
      ['t8', 'Không rõ', 1733200000],
      ['t9', 'Unknown', 1733200000],
      ['t10', 'Unknown', 1733200000],
    ],
  }));

  const idxXml = await (await mf.dispatchFetch('http://test.invalid/sitemap.xml', { headers: { 'CF-Connecting-IP': '5.5.5.1' } })).text();
  assert.match(idxXml, /https:\/\/hacdaotruyen\.com\/sitemaps\/authors-0\.xml/);

  const stXml = await (await mf.dispatchFetch('http://test.invalid/sitemaps/static.xml', { headers: { 'CF-Connecting-IP': '5.5.5.1' } })).text();
  assert.match(stXml, /https:\/\/hacdaotruyen\.com\/the-loai\/tien-hiep/);
  assert.match(stXml, /https:\/\/hacdaotruyen\.com\/the-loai\/huyen-huyen/);

  const a0Res = await mf.dispatchFetch('http://test.invalid/sitemaps/authors-0.xml', { headers: { 'CF-Connecting-IP': '5.5.5.1' } });
  assert.equal(a0Res.status, 200);
  const a0Xml = await a0Res.text();
  const tdEnc = encodeURIComponent('Thần Đông');
  const ncEnc = encodeURIComponent('Nhĩ Căn');
  assert.ok(a0Xml.includes(`/tac-gia/${tdEnc}`), 'có tác giả 3 truyện');
  assert.ok(a0Xml.includes(`/tac-gia/${ncEnc}`), 'có tác giả 2 truyện');
  assert.ok(a0Xml.indexOf(tdEnc) < a0Xml.indexOf(ncEnc), 'sắp theo số truyện giảm dần');
  assert.ok(!a0Xml.includes(encodeURIComponent('Tác Giả Một Truyện')), 'bỏ tác giả chỉ có 1 truyện');
  assert.ok(!a0Xml.includes(encodeURIComponent('Không rõ')), 'bỏ tác giả nhiễu Không rõ');
  assert.ok(!a0Xml.includes('Unknown'), 'bỏ tác giả nhiễu Unknown');

  const a9Res = await mf.dispatchFetch('http://test.invalid/sitemaps/authors-9.xml', { headers: { 'CF-Connecting-IP': '5.5.5.1' } });
  assert.equal(a9Res.status, 404);
});

test('SEO GĐ 2: Book schema có EBook khi has_epub=1, .hd-ssr truyện gắn link tác giả & chương có link trước/sau + Article schema', async t => {
  const html = '<!doctype html><html><head><title>Hắc Đạo Truyện</title></head><body><div id="root"></div></body></html>';
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { SITE_ORIGIN: 'https://hacdaotruyen.com' },
    serviceBindings: {
      ASSETS: req => ['/index.html', '/'].includes(new URL(req.url).pathname)
        ? new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        : new Response('nf', { status: 404 }),
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  await db.prepare(
    `INSERT INTO novels (slug, title, author, genre, synopsis, published, has_epub, total_chapters)
     VALUES ('pham-nhan', 'Phàm Nhân Tu Tiên', 'Vong Ngữ', 'Tiên Hiệp', 'Hành trình tu tiên.', 1, 1, 50)`
  ).run();

  const novelHtml = await (await mf.dispatchFetch('http://test.invalid/novel/pham-nhan')).text();
  const novelLd = [...novelHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  const book = novelLd.find(b => b['@type'] === 'Book');
  assert.equal(book.bookFormat, 'https://schema.org/EBook');
  assert.ok(novelHtml.includes(`/tac-gia/${encodeURIComponent('Vong Ngữ')}`), '.hd-ssr gắn link tới trang tác giả');
  assert.match(novelHtml, /Số chương: 50/);

  const ch5Html = await (await mf.dispatchFetch('http://test.invalid/novel/pham-nhan/read/5')).text();
  const ch5Ld = [...ch5Html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  assert.ok(ch5Ld.find(b => b['@type'] === 'Article' && b.isPartOf?.url === 'https://hacdaotruyen.com/novel/pham-nhan'));
  assert.ok(!ch5Ld.find(b => b['@type'] === 'Book'));
  assert.match(ch5Html, /\/novel\/pham-nhan\/read\/4/);
  assert.match(ch5Html, /\/novel\/pham-nhan\/read\/6/);

  const ch1Html = await (await mf.dispatchFetch('http://test.invalid/novel/pham-nhan/read/1')).text();
  assert.doesNotMatch(ch1Html, /\/novel\/pham-nhan\/read\/0/);
  assert.match(ch1Html, /\/novel\/pham-nhan\/read\/2/);

  const ch50Html = await (await mf.dispatchFetch('http://test.invalid/novel/pham-nhan/read/50')).text();
  assert.match(ch50Html, /\/novel\/pham-nhan\/read\/49/);
  assert.doesNotMatch(ch50Html, /\/novel\/pham-nhan\/read\/51/);
});
