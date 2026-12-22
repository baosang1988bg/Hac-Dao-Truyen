// Test GET /api/covers/:slug — phục vụ ảnh bìa lưu trên R2 (độc lập host ngoài).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

const HTML = '<!doctype html><html><head><title>Hắc Đạo Truyện</title><meta name="description" content="x"></head><body></body></html>';
// Minimal valid JPEG bytes (SOI + APP0 marker)
const SAMPLE_JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const SAMPLE_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

async function setup(t) {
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
        ? new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        : new Response('nf', { status: 404 }),
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  const r2 = await mf.getR2Bucket('CHAPTERS');
  return { mf, db, r2 };
}

test('GET /api/covers/:slug trả ảnh từ R2 (ưu tiên webp, fallback jpg), có edge cache và 404 khi thiếu', async t => {
  const { mf, r2 } = await setup(t);
  await r2.put('covers/truyen-webp.webp', SAMPLE_WEBP, { httpMetadata: { contentType: 'image/webp' } });
  await r2.put('covers/truyen-jpg.jpg', SAMPLE_JPG, { httpMetadata: { contentType: 'image/jpeg' } });

  const r1 = await mf.dispatchFetch('http://test.invalid/api/covers/truyen-webp');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('content-type'), 'image/webp');
  assert.match(r1.headers.get('cache-control'), /max-age=2592000/);
  assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');

  const r2Res = await mf.dispatchFetch('http://test.invalid/api/covers/truyen-jpg');
  assert.equal(r2Res.status, 200);
  assert.equal(r2Res.headers.get('content-type'), 'image/jpeg');

  const rMiss = await mf.dispatchFetch('http://test.invalid/api/covers/khong-ton-tai');
  assert.equal(rMiss.status, 404);

  const rBad = await mf.dispatchFetch('http://test.invalid/api/covers/Bad%20Slug!');
  assert.equal(rBad.status, 400);
});

test('SEO og:image dùng trực tiếp /api/covers/:slug (không bọc proxy-cover) và robots.txt cho phép /api/covers/', async t => {
  const { mf, db } = await setup(t);
  await db.prepare(
    `INSERT INTO novels (slug, title, cover_url, published) VALUES ('demo-r2', 'Truyện Bìa R2', '/api/covers/demo-r2', 1)`,
  ).run();

  const html = await (await mf.dispatchFetch('http://test.invalid/novel/demo-r2')).text();
  assert.match(html, /property="og:image" content="https:\/\/hacdaotruyen\.com\/api\/covers\/demo-r2"/);

  const robots = await (await mf.dispatchFetch('http://test.invalid/robots.txt')).text();
  assert.match(robots, /Allow: \/api\/covers\//);
});
