// Test học từ LaziBook trên Worker:
// 1. HTTP HEAD & Range (206 Partial Content / 416) cho /api/novels/:slug/epub trên R2
// 2. Bounded Range đọc chương (≤ 512 KB) dùng hạn mức đọc chương (không vướng trần tải full EPUB 10/giờ)
// 3. Progressive SSR HTML (.hd-ssr) bơm vào #root cho /novel/:slug và /novel/:slug/read/:chapter + escape XSS
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

async function setup(t, { withAssets = false } = {}) {
  const opts = {
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { SITE_ORIGIN: 'https://hacdaotruyen.com' },
  };
  if (withAssets) {
    opts.serviceBindings = {
      ASSETS: async (request) => {
        const u = new URL(request.url);
        if (u.pathname === '/index.html' || u.pathname === '/') {
          return new Response(
            '<!doctype html><html><head><title>Hắc Đạo Truyện</title><meta name="description" content="site" /></head><body><div id="root"><div class="boot-skel"></div></div></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('Not found', { status: 404 });
      },
    };
  }
  const mf = new Miniflare(opts);
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  await db.prepare(
    `INSERT INTO novels (slug, title, original_title, author, genre, synopsis, published, has_epub, rating_sum, rating_count)
     VALUES ('demo-book', 'Kiếm Lai <script>x</script>', '剑来', 'Phong Hỏa', 'Tiên Hiệp, Kiếm Hiệp', 'Tóm tắt <b>hay</b> về Trần Bình An.', 1, 1, 24, 5)`
  ).run();
  await db.prepare(
    `INSERT INTO novels (slug, title, published, has_epub) VALUES ('hidden-book', 'Ẩn', 0, 1)`
  ).run();

  const r2 = await mf.getR2Bucket('CHAPTERS');
  const payload = new Uint8Array(256);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i;
  await r2.put('demo-book/book.epub', payload);
  await r2.put('hidden-book/book.epub', payload);
  return { mf, db, r2, payload };
}

test('EPUB endpoint hỗ trợ HEAD và HTTP Range (206 / 416 / suffix) trên R2', async t => {
  const { mf, payload } = await setup(t);

  // HEAD trả Content-Length + Accept-Ranges: bytes, không có body
  const headRes = await mf.dispatchFetch('http://test.invalid/api/novels/demo-book/epub', {
    method: 'HEAD',
    headers: { 'CF-Connecting-IP': '10.1.1.1' },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(headRes.headers.get('Content-Length'), String(payload.length));
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // Range: bytes=10-25 → 206 Partial Content chính xác 16 byte
  const r1 = await mf.dispatchFetch('http://test.invalid/api/novels/demo-book/epub', {
    headers: { Range: 'bytes=10-25', 'CF-Connecting-IP': '10.1.1.1' },
  });
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('Content-Range'), `bytes 10-25/${payload.length}`);
  assert.equal(r1.headers.get('Content-Length'), '16');
  const b1 = new Uint8Array(await r1.arrayBuffer());
  assert.deepEqual([...b1], [...payload.subarray(10, 26)]);

  // Suffix Range: bytes=-32 → 32 byte cuối file (dùng để đọc ZIP EOCD)
  const r2 = await mf.dispatchFetch('http://test.invalid/api/novels/demo-book/epub', {
    headers: { Range: 'bytes=-32', 'CF-Connecting-IP': '10.1.1.1' },
  });
  assert.equal(r2.status, 206);
  assert.equal(r2.headers.get('Content-Range'), `bytes 224-255/${payload.length}`);
  const b2 = new Uint8Array(await r2.arrayBuffer());
  assert.deepEqual([...b2], [...payload.subarray(224, 256)]);

  // Range ngoài phạm vi → 416 Range Not Satisfiable
  const rBad = await mf.dispatchFetch('http://test.invalid/api/novels/demo-book/epub', {
    headers: { Range: 'bytes=500-600', 'CF-Connecting-IP': '10.1.1.1' },
  });
  assert.equal(rBad.status, 416);
  assert.equal(rBad.headers.get('Content-Range'), `bytes */${payload.length}`);

  // Truyện đã takedown → 404 cả HEAD lẫn Range
  const rHidden = await mf.dispatchFetch('http://test.invalid/api/novels/hidden-book/epub', {
    method: 'HEAD',
    headers: { 'CF-Connecting-IP': '10.1.1.1' },
  });
  assert.equal(rHidden.status, 404);
});

test('Lát Range nhỏ đọc chương (≤ 512 KB) không bị dính trần tải full EPUB 10/giờ', async t => {
  const { mf } = await setup(t);
  for (let i = 0; i < 15; i += 1) {
    const res = await mf.dispatchFetch('http://test.invalid/api/novels/demo-book/epub', {
      headers: { Range: 'bytes=0-31', 'CF-Connecting-IP': '10.2.2.2' },
    });
    assert.equal(res.status, 206, `Range #${i + 1} phải thành công`);
  }
});

test('injectNovelSeo bơm HTML ngữ nghĩa .hd-ssr vào #root cho trang truyện & trang chương và escape XSS', async t => {
  const { mf } = await setup(t, { withAssets: true });

  const novelRes = await mf.dispatchFetch('http://test.invalid/novel/demo-book', {
    headers: { Accept: 'text/html', 'CF-Connecting-IP': '10.3.3.3' },
  });
  assert.equal(novelRes.status, 200);
  const novelHtml = await novelRes.text();
  assert.match(novelHtml, /<div id="root"><article class="hd-ssr">/);
  assert.match(novelHtml, /<h1>Kiếm Lai &lt;script&gt;x&lt;\/script&gt;<\/h1>/);
  assert.doesNotMatch(novelHtml, /<h1>Kiếm Lai <script>/);
  assert.match(novelHtml, /Tác giả: Phong Hỏa/);
  assert.match(novelHtml, /Tiên Hiệp, Kiếm Hiệp/);
  assert.match(novelHtml, /4\.8\/5 \(5 đánh giá\)/);
  assert.match(novelHtml, /\/novel\/demo-book\/read\/1/);

  const chapRes = await mf.dispatchFetch('http://test.invalid/novel/demo-book/read/5', {
    headers: { Accept: 'text/html', 'CF-Connecting-IP': '10.3.3.3' },
  });
  assert.equal(chapRes.status, 200);
  const chapHtml = await chapRes.text();
  assert.match(chapHtml, /<article class="hd-ssr">/);
  assert.match(chapHtml, /<h1>Chương 5 — Kiếm Lai &lt;script&gt;x&lt;\/script&gt;<\/h1>/);
  assert.match(chapHtml, /Về mục lục/);
});
