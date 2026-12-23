// Kiểm thử hồi quy đợt audit 2026-12-22:
// - Token độc giả (u_...) không còn bypass edge cache / catalog 409 guard / trần OFFSET
// - Route cá nhân hoá (comments, novel-requests/public) vẫn nhận viewer từ token u_...
// - cacheParams chuẩn hoá giá trị query để không tạo vô hạn cache MISS
// - /api/novels/:slug/health yêu cầu quyền admin
// - Chống Soft-404 cho truyện takedown/không tồn tại và tác giả nhiễu
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

const INDEX_HTML = '<!doctype html><html lang="vi"><head><title>Hắc Đạo Truyện</title><meta name="description" content="Mặc định" /><meta property="og:title" content="Hắc Đạo Truyện" /><script type="application/ld+json">{"@type":"WebSite"}</script><link rel="canonical" href="https://hacdaotruyen.com/" /></head><body><div id="root"></div></body></html>';

async function setup(t) {
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: {
      SITE_ORIGIN: 'https://hacdaotruyen.com',
      ADMIN_PASSWORD: 'audit-admin-password',
      AUTH_SECRET: 'audit-secret-key-at-least-16-chars',
    },
    serviceBindings: {
      ASSETS: req => {
        const p = new URL(req.url).pathname;
        if (p === '/' || p === '/index.html') {
          return new Response(INDEX_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        return new Response('not found', { status: 404 });
      },
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const r2 = await mf.getR2Bucket('CHAPTERS');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  await db.prepare(`INSERT INTO novels (slug, title, author, genre, published) VALUES ('truyen-a', 'Truyện A', 'Nhĩ Căn', 'Tiên Hiệp', 1)`).run();
  await db.prepare(`INSERT INTO novels (slug, title, author, genre, published) VALUES ('truyen-go', 'Truyện Đã Gỡ', 'Ẩn Danh', 'Đô Thị', 0)`).run();

  const userToken = `u_${'ab'.repeat(32)}`;
  await db.prepare(`INSERT INTO users (id, email, name, password_hash) VALUES (1, 'reader@test.invalid', 'Độc Giả', 'x')`).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at) VALUES (?, 1, '2999-01-01 00:00:00')`).bind(userToken).run();

  const call = (path, opts = {}) => mf.dispatchFetch(`http://test.invalid/api/${path}`, {
    ...opts,
    headers: { 'CF-Connecting-IP': '203.0.113.22', ...(opts.headers || {}) },
  });
  const raw = (path, opts = {}) => mf.dispatchFetch(`http://test.invalid${path}`, {
    ...opts,
    headers: { 'CF-Connecting-IP': '203.0.113.22', ...(opts.headers || {}) },
  });
  return { mf, db, r2, userToken, call, raw };
}

test('audit P0-1: token độc giả (u_...) không bypass edge cache, catalog 409 guard hay trần OFFSET trên /api/novels & /api/stats', async t => {
  const { r2, userToken, call } = await setup(t);
  const version = 'deadbeef12345678';
  await r2.put('catalog/manifest.json', JSON.stringify({
    v: 1,
    version,
    index_key: `catalog/index-${version}.json`,
    counts: { 'all|0': 1 },
    stats: { total_novels: 99, total_chapters: 500, total_glossary: 10, translated_chapters: 50, translated_novels: 5 },
    genres_raw: ['Tiên Hiệp'],
  }));

  const userHeaders = { Authorization: `Bearer ${userToken}` };
  // Tìm kiếm ?q= với token độc giả vẫn phải bị chặn 409 (dùng R2 Catalog), không quét D1
  const searchRes = await call('novels?q=kiem', { headers: userHeaders });
  assert.equal(searchRes.status, 409);
  assert.equal((await searchRes.json()).use_catalog, true);

  // OFFSET quá sâu với token độc giả vẫn bị chặn 400 (trần NOVELS_PUBLIC_MAX_OFFSET = 5000)
  const deepRes = await call('novels?page=200&limit=48', { headers: userHeaders });
  assert.equal(deepRes.status, 400);

  // /api/stats với token độc giả vẫn dùng cache + manifest (99 truyện từ manifest, không bypass D1)
  const s1 = await call('stats', { headers: userHeaders });
  assert.equal(s1.status, 200);
  assert.notEqual(s1.headers.get('X-Worker-Cache'), 'BYPASS');
  assert.equal((await s1.json()).total_novels, 99);
  const s2 = await call('stats', { headers: userHeaders });
  assert.equal(s2.headers.get('X-Worker-Cache'), 'HIT');

  // Token admin thật vẫn bypass được bình thường
  const loginRes = await call('auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'audit-admin-password' }),
  });
  const { token: adminToken } = await loginRes.json();
  const adminStats = await call('stats', { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(adminStats.headers.get('X-Worker-Cache'), 'BYPASS');
  assert.equal((await adminStats.json()).total_novels, 1);
});

test('audit P0-1: token độc giả vẫn giữ cá nhân hoá trên /comments và /novel-requests/public', async t => {
  const { db, userToken, call } = await setup(t);
  await db.prepare(`INSERT INTO comments (id, user_id, slug, chapter, content) VALUES (10, 1, 'truyen-a', 1, 'Hay quá')`).run();
  await db.prepare(`INSERT INTO comment_reactions (comment_id, user_id, kind) VALUES (10, 1, 'like')`).run();
  await db.prepare(`INSERT INTO novel_requests (id, user_id, url, title, status, vote_count) VALUES (5, 1, 'https://qidian.com/1', 'Bộ Hot', 'pending', 3)`).run();
  await db.prepare(`INSERT INTO novel_request_votes (request_id, user_id) VALUES (5, 1)`).run();

  const userHeaders = { Authorization: `Bearer ${userToken}` };
  const cRes = await call('novels/truyen-a/comments?chapter=1', { headers: userHeaders });
  assert.equal(cRes.headers.get('X-Worker-Cache'), 'BYPASS');
  const cJson = await cRes.json();
  assert.equal(cJson[0].liked_by_me, true);

  const rRes = await call('novel-requests/public?sort=votes', { headers: userHeaders });
  assert.equal(rRes.headers.get('X-Worker-Cache'), 'BYPASS');
  const rJson = await rRes.json();
  assert.equal(rJson[0].voted_by_me, true);
});

test('audit P1-2: cacheParams chuẩn hoá query để tránh cache-busting', async t => {
  const { call } = await setup(t);
  const r1 = await call('rankings/views?period=week&limit=20a');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('X-Worker-Cache'), 'MISS');

  const r2 = await call('rankings/views?period=week&limit=20b');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('X-Worker-Cache'), 'HIT');
});

test('audit P0-3 & P0-4: /health chặn khách/user thường; trang takedown và tác giả nhiễu trả 404 + noindex', async t => {
  const { userToken, call, raw } = await setup(t);
  assert.equal((await call('novels/truyen-a/health')).status, 401);
  assert.equal((await call('novels/truyen-a/health', { headers: { Authorization: `Bearer ${userToken}` } })).status, 401);

  const tdRes = await raw('/novel/truyen-go');
  assert.equal(tdRes.status, 404);
  const tdHtml = await tdRes.text();
  assert.match(tdHtml, /noindex, nofollow/);
  assert.doesNotMatch(tdHtml, /og:title/);
  assert.doesNotMatch(tdHtml, /application\/ld\+json/);

  const junkAuthor = await raw('/tac-gia/Unknown');
  assert.equal(junkAuthor.status, 404);
  assert.match(await junkAuthor.text(), /noindex, nofollow/);
});

test('audit P1-4 & P1-6: SSR giàu dữ liệu từ R2 Catalog cho /, /the-loai/:slug, /tac-gia/:author và /sitemaps/authors-0.xml', async t => {
  const { r2, raw } = await setup(t);
  const version = 'cafebabe12345678';
  await r2.put('catalog/manifest.json', JSON.stringify({
    v: 1,
    version,
    index_key: `catalog/index-${version}.json`,
    authors_key: `catalog/authors-${version}.json`,
    total_novels: 28500,
    total_authors: 1,
    counts: { 'all|0': 28500 },
    stats: { total_novels: 28500, total_chapters: 100000, total_glossary: 500, translated_chapters: 6000, translated_novels: 20 },
    genres_raw: ['Tiên Hiệp'],
    genre_seo: {
      'tien-hiep': {
        c: 420,
        t: [['truyen-a', 'Truyện A', 'Nhĩ Căn', 150]],
      },
    },
  }));
  await r2.put(`catalog/authors-${version}.json`, JSON.stringify({
    v: 1,
    version,
    authors: {
      'nhĩ căn': {
        n: 'Nhĩ Căn',
        c: 5,
        e: 1766000000,
        t: [['truyen-a', 'Truyện A', 150]],
      },
    },
  }));

  // Trang chủ / có canonical, og:url và .hd-ssr; /?q= có noindex
  const homeHtml = await (await raw('/')).text();
  assert.match(homeHtml, /rel="canonical" href="https:\/\/hacdaotruyen\.com\/"/);
  assert.match(homeHtml, /property="og:url" content="https:\/\/hacdaotruyen\.com\/"/);
  assert.match(homeHtml, /<article class="hd-ssr">[\s\S]*\/the-loai\/tien-hiep/);
  const homeSearchHtml = await (await raw('/?q=tien')).text();
  assert.match(homeSearchHtml, /<meta name="robots" content="noindex, follow" \/>/);

  // /the-loai/tien-hiep có số đếm, ItemList JSON-LD và link truyện thật trong .hd-ssr
  const genreHtml = await (await raw('/the-loai/tien-hiep')).text();
  assert.match(genreHtml, /420 truyện/);
  assert.match(genreHtml, /href="\/novel\/truyen-a"/);
  assert.match(genreHtml, /"@type":"ItemList"/);
  assert.match(genreHtml, /\/the-loai\/van-hoc/);

  // /tac-gia/nhĩ căn (viết thường) được chuẩn hoá canonical về Nhĩ Căn + render danh sách truyện
  const authorRes = await raw('/tac-gia/' + encodeURIComponent('nhĩ căn'));
  assert.equal(authorRes.status, 200);
  const authorHtml = await authorRes.text();
  assert.match(authorHtml, /rel="canonical" href="https:\/\/hacdaotruyen\.com\/tac-gia\/Nh%C4%A9%20C%C4%83n"/);
  assert.match(authorHtml, /5 tác phẩm/);
  assert.match(authorHtml, /href="\/novel\/truyen-a"/);

  // Tác giả không có truyện nào trong authors index → 404 + noindex (chống Soft-404)
  const ghostAuthor = await raw('/tac-gia/TacGiaKhongTonTaiXYZ');
  assert.equal(ghostAuthor.status, 404);

  // /sitemaps/authors-0.xml đọc thẳng từ authors-<version>.json (không cần index-<version>.json!)
  const smRes = await raw('/sitemaps/authors-0.xml');
  assert.equal(smRes.status, 200);
  assert.match(await smRes.text(), /https:\/\/hacdaotruyen\.com\/tac-gia\/Nh%C4%A9%20C%C4%83n/);
});
