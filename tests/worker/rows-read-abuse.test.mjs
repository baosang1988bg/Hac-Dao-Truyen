import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker } from './harness.mjs';

// Sự cố 2026-11-30: rows_read D1 chạm 87% hạn mức ngày. Các lỗ bị chặn:
// 1) header Authorization giả bỏ qua edge cache,
// 2) /api/novels?q=<ngẫu nhiên> quét toàn bảng novels mỗi lượt,
// 3) ?page= rất sâu (OFFSET đọc qua mọi dòng bị bỏ).

class MemoryCache {
  constructor() { this.entries = new Map(); }
  async match(request) { const r = this.entries.get(request.url); return r ? r.clone() : undefined; }
  async put(request, response) { this.entries.set(request.url, response.clone()); }
}

function setup(t) {
  const original = globalThis.caches;
  globalThis.caches = { default: new MemoryCache() };
  t.after(() => { if (original === undefined) delete globalThis.caches; else globalThis.caches = original; });
  const counter = { novels: 0, chapters: 0 };
  const DB = {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        async first() {
          if (/COUNT\(\*\)/.test(sql)) { counter.novels++; return { cnt: 0 }; }
          if (/FROM novels WHERE slug/.test(sql)) return { published: 1 };
          return null;
        },
        async all() {
          if (/FROM chapters/.test(sql) && /ORDER BY chapter_number/.test(sql)) {
            counter.chapters++;
            return { results: [{ filename: '1', title: 'Chương 1', chapter_number: 1, created_at: '2026-01-01 00:00:00' }] };
          }
          if (/FROM novels n/.test(sql)) counter.novels++;
          return { results: [] };
        },
      };
      return stmt;
    },
  };
  const env = { DB, CHAPTERS: { get: async () => null } };
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const flush = () => Promise.all(pending.splice(0));
  return { env, ctx, flush, counter };
}

const req = (path, headers = {}) => new Request(`https://test.invalid${path}`, {
  headers: { 'CF-Connecting-IP': '203.0.113.9', ...headers },
});

test('Authorization giả không ép được mục lục chương đọc lại D1', async t => {
  const worker = await loadWorker();
  const { env, ctx, flush, counter } = setup(t);
  const first = await worker.fetch(req('/api/novels/demo/chapters'), env, ctx);
  assert.equal(first.headers.get('X-Worker-Cache'), 'MISS');
  await first.arrayBuffer(); await flush();
  for (const auth of ['x', 'Bearer x', 'Bearer u_abc', `Bearer u_${'0'.repeat(64)}`]) {
    const res = await worker.fetch(req('/api/novels/demo/chapters', { Authorization: auth }), env, ctx);
    assert.equal(res.headers.get('X-Worker-Cache'), 'HIT', auth);
  }
  assert.equal(counter.chapters, 1);
});

test('từ khoá tìm kiếm được chuẩn hoá vào cache key', async t => {
  const worker = await loadWorker();
  const { env, ctx, flush, counter } = setup(t);
  const a = await worker.fetch(req('/api/novels?q=Lãnh%20Chúa'), env, ctx);
  assert.equal(a.headers.get('X-Worker-Cache'), 'MISS');
  await a.arrayBuffer(); await flush();
  const reads = counter.novels;
  for (const q of ['lãnh chúa', '  LÃNH   CHÚA ', 'lãnh chúa&junk=1']) {
    const res = await worker.fetch(req(`/api/novels?q=${q.includes('&') ? q : encodeURIComponent(q)}`), env, ctx);
    assert.equal(res.headers.get('X-Worker-Cache'), 'HIT', q);
  }
  assert.equal(counter.novels, reads);
});

test('tìm kiếm MISS liên tục bị giới hạn theo IP', async t => {
  const worker = await loadWorker();
  const { env, ctx, flush } = setup(t);
  const statuses = [];
  for (let i = 0; i < 25; i++) {
    const res = await worker.fetch(req(`/api/novels?q=bot${i}`), env, ctx);
    statuses.push(res.status);
    await res.arrayBuffer(); await flush();
  }
  assert.equal(statuses.filter(s => s === 200).length, 20);
  assert.equal(statuses.filter(s => s === 429).length, 5);
  // IP khác không bị ảnh hưởng; danh sách không lọc không bị giới hạn này.
  assert.equal((await worker.fetch(req('/api/novels?q=bot99', { 'CF-Connecting-IP': '198.51.100.1' }), env, ctx)).status, 200);
  assert.equal((await worker.fetch(req('/api/novels?page=2'), env, ctx)).status, 200);
});

test('trang quá sâu bị chặn với khách', async t => {
  const worker = await loadWorker();
  const { env, ctx, counter } = setup(t);
  const res = await worker.fetch(req('/api/novels?page=500&limit=200'), env, ctx);
  assert.equal(res.status, 400);
  assert.equal(counter.novels, 0);
  assert.equal((await worker.fetch(req('/api/novels?page=100&limit=48'), env, ctx)).status, 200);
});
