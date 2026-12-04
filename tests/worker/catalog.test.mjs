import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker } from './harness.mjs';

// Catalog snapshot (2026-12-01): khi R2 có catalog/manifest.json hợp lệ,
// khách KHÔNG được chạy truy vấn quét toàn bảng novels trên D1 nữa.

class MemoryCache {
  constructor() { this.entries = new Map(); }
  async match(request) { const r = this.entries.get(request.url); return r ? r.clone() : undefined; }
  async put(request, response) { this.entries.set(request.url, response.clone()); }
}

const VERSION = 'abcdef0123456789';
const MANIFEST = {
  v: 1, version: VERSION, generated_at: '2026-12-01T00:00:00Z',
  index_key: `catalog/index-${VERSION}.json`, total_novels: 3,
  counts: { 'all|0': 3, 'all|1': 1, 'ongoing|0': 2, 'ongoing|1': 0, 'completed|0': 1, 'completed|1': 1 },
  stats: { total_novels: 3, total_chapters: 300, total_glossary: 5, translated_chapters: 7, translated_novels: 1 },
  genres_raw: ['Tiên Hiệp, Hệ Thống', 'cultivation', 'Unknown'],
};
const INDEX = JSON.stringify({ v: 1, version: VERSION, fields: ['slug'], rows: [['a'], ['b'], ['c']] });

function setup(t, { manifest = MANIFEST } = {}) {
  const original = globalThis.caches;
  globalThis.caches = { default: new MemoryCache() };
  t.after(() => { if (original === undefined) delete globalThis.caches; else globalThis.caches = original; });
  const counter = { d1: 0, sql: [], r2: [] };
  const DB = {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        async first() { counter.d1++; counter.sql.push(sql); return /COUNT/.test(sql) ? { cnt: 999 } : null; },
        async all() { counter.d1++; counter.sql.push(sql); return { results: [] }; },
      };
      return stmt;
    },
  };
  const CHAPTERS = {
    async get(key) {
      counter.r2.push(key);
      if (key === 'catalog/manifest.json' && manifest) {
        const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
        return { text: async () => text };
      }
      if (key === `catalog/index-${VERSION}.json`) return { body: INDEX, text: async () => INDEX };
      return null;
    },
  };
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const flush = () => Promise.all(pending.splice(0));
  return { env: { DB, CHAPTERS }, ctx, flush, counter };
}

const req = (path, headers = {}) => new Request(`https://test.invalid${path}`, {
  headers: { 'CF-Connecting-IP': '203.0.113.7', ...headers },
});

test('manifest công khai trỏ tới index theo phiên bản', async t => {
  const worker = await loadWorker();
  const { env, ctx } = setup(t);
  const res = await worker.fetch(req('/api/catalog/manifest'), env, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.index_url, `/api/catalog/index/${VERSION}`);
  assert.equal(body.total_novels, 3);
  assert.equal(body.counts, undefined); // không lộ dữ liệu nội bộ thừa
});

test('index stream từ R2, cache immutable, lần 2 HIT không đọc R2', async t => {
  const worker = await loadWorker();
  const { env, ctx, flush, counter } = setup(t);
  const first = await worker.fetch(req(`/api/catalog/index/${VERSION}`), env, ctx);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('X-Worker-Cache'), 'MISS');
  assert.match(first.headers.get('Cache-Control'), /immutable/);
  assert.equal(await first.text(), INDEX);
  await flush();
  const reads = counter.r2.length;
  const second = await worker.fetch(req(`/api/catalog/index/${VERSION}`), env, ctx);
  assert.equal(second.headers.get('X-Worker-Cache'), 'HIT');
  assert.equal(await second.text(), INDEX);
  assert.equal(counter.r2.length, reads);
  assert.equal(counter.d1, 0);
});

test('index: phiên bản lạ/không có → 404, không đọc R2 với chuỗi rác', async t => {
  const worker = await loadWorker();
  const { env, ctx, counter } = setup(t);
  assert.equal((await worker.fetch(req('/api/catalog/index/..%2Fsecret'), env, ctx)).status, 404);
  assert.equal((await worker.fetch(req('/api/catalog/index/0000000000000000'), env, ctx)).status, 404);
  assert.ok(!counter.r2.some(k => k.includes('secret')));
});

test('có catalog: khách tìm kiếm/lọc thể loại/sort rating|title → 409, 0 rows_read', async t => {
  const worker = await loadWorker();
  const { env, ctx, counter } = setup(t);
  for (const qs of ['q=abc', 'genre=Ti%C3%AAn%20Hi%E1%BB%87p', 'sort=rating', 'sort=title&order=asc']) {
    const res = await worker.fetch(req(`/api/novels?${qs}`), env, ctx);
    assert.equal(res.status, 409, qs);
    assert.equal((await res.json()).use_catalog, true);
  }
  assert.equal(counter.d1, 0);
});

test('có catalog: danh sách thường lấy total từ manifest, KHÔNG COUNT(*)', async t => {
  const worker = await loadWorker();
  const { env, ctx, counter } = setup(t);
  const res = await worker.fetch(req('/api/novels?status=completed&has_epub=1&limit=10'), env, ctx);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).total, 1);
  assert.ok(!counter.sql.some(sql => /COUNT\(\*\)/.test(sql)), counter.sql.join('\n'));
});

test('có catalog: /api/stats và /api/novels/genres không chạm D1', async t => {
  const worker = await loadWorker();
  const { env, ctx, counter } = setup(t);
  const stats = await (await worker.fetch(req('/api/stats'), env, ctx)).json();
  assert.deepEqual(stats, MANIFEST.stats);
  const genres = await (await worker.fetch(req('/api/novels/genres'), env, ctx)).json();
  assert.deepEqual(genres, ['Hệ Thống', 'Tiên Hiệp', 'Tu Tiên']);
  assert.equal(counter.d1, 0);
});

test('chưa có catalog / manifest hỏng → giữ đường D1 cũ', async t => {
  for (const manifest of [null, '{không phải json', JSON.stringify({ ...MANIFEST, version: 'XYZ' })]) {
    const worker = await loadWorker();
    const { env, ctx, counter } = setup(t, { manifest });
    const res = await worker.fetch(req('/api/novels?q=abc'), env, ctx);
    assert.equal(res.status, 200, String(manifest));
    assert.ok(counter.d1 > 0);
    assert.equal((await worker.fetch(req('/api/catalog/manifest'), env, ctx)).status, 404);
  }
});

test('/api/novels/genres bỏ qua chuỗi thể loại lỗi do crawler cũ', async t => {
  const worker = await loadWorker();
  const manifest = JSON.stringify({
    ...MANIFEST,
    genres_raw: ['Tiên Hiệp, Huyền Huyễn, Đô Thị', 'cultivation', 'other'],
  });
  const { env, ctx } = setup(t, { manifest });
  const genres = await (await worker.fetch(req('/api/novels/genres'), env, ctx)).json();
  assert.deepEqual(genres, ['Tu Tiên', 'Khác']);
});

test('/api/novels/genres lọc bỏ nhãn trạng thái và nhãn nhiễu OPF', async t => {
  const worker = await loadWorker();
  const manifest = JSON.stringify({
    ...MANIFEST,
    genres_raw: ['Tiên Hiệp, Hoàn thành, Không rõ, Truyện convert, Full, Đang ra', 'Đô Thị'],
  });
  const { env, ctx } = setup(t, { manifest });
  const genres = await (await worker.fetch(req('/api/novels/genres'), env, ctx)).json();
  assert.deepEqual(genres, ['Đô Thị', 'Tiên Hiệp']);
});
