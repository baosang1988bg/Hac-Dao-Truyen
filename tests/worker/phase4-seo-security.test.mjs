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
