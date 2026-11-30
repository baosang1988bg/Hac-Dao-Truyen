// Lịch sử đọc đồng bộ theo tài khoản + chương đã đọc dạng khoảng nén (migration 018).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

async function setup(t, { withMigration = true } = {}) {
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    outboundService: () => new Response('blocked', { status: 503 }),
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  let schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  if (!withMigration) {
    schema = schema
      .replace(/chapters_read INTEGER DEFAULT 0,\s*finished_at\s+TEXT,\s*hidden\s+INTEGER DEFAULT 0,\s*sync_at\s+TEXT,\s*/, '')
      .split(';').filter(s => !/user_read_chapters|idx_reading_progress_user_updated/.test(s)).join(';');
  }
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  await db.batch([
    db.prepare(`INSERT INTO novels (slug, title, published, status, chapter_count) VALUES ('a', 'Truyện A', 1, 'ongoing', 100)`),
    db.prepare(`INSERT INTO novels (slug, title, published, status, chapter_count) VALUES ('b', 'Truyện B', 1, 'completed', 3)`),
    db.prepare(`INSERT INTO novels (slug, title, published, status, chapter_count) VALUES ('gone', 'Đã gỡ', 0, 'ongoing', 5)`),
    db.prepare(`INSERT INTO users (id, email, password_hash) VALUES (1, 'a@b.com', 'x'), (2, 'c@d.com', 'x')`),
    db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('u_t1', 1, '2999-01-01 00:00:00'), ('u_t2', 2, '2999-01-01 00:00:00')`),
  ]);
  const call = (path, { method = 'GET', body, token = 'u_t1' } = {}) => mf.dispatchFetch(`http://test.invalid/api/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const progress = (slug, chapter, token) => call(`user/progress/${slug}`, { method: 'PUT', token, body: { chapter } });
  return { db, call, progress };
}

test('read-chapters: hợp khoảng (trùng, chồng, kề, ngoài thứ tự), đếm đúng, cập nhật chapters_read', async t => {
  const { call, progress, db } = await setup(t);
  await progress('a', 5);
  let r = await (await call('user/read-chapters/a', { method: 'PUT', body: { add: '1-3,5' } })).json();
  assert.equal(r.ranges, '1-3,5');
  r = await (await call('user/read-chapters/a', { method: 'PUT', body: { add: '4,10-12,2' } })).json();
  assert.equal(r.ranges, '1-5,10-12');
  assert.equal(r.count, 8);
  const same = await (await call('user/read-chapters/a', { method: 'PUT', body: { add: '1-5' } })).json();
  assert.equal(same.unchanged, true);
  const got = await (await call('user/read-chapters/a')).json();
  assert.deepEqual([got.ranges, got.count], ['1-5,10-12', 8]);
  assert.equal((await db.prepare(`SELECT chapters_read FROM reading_progress WHERE user_id = 1 AND slug = 'a'`).first()).chapters_read, 8);
  // Người dùng khác không thấy.
  assert.equal((await (await call('user/read-chapters/a', { token: 'u_t2' })).json()).ranges, '');
});

test('read-chapters: từ chối định dạng sai, số 0, khoảng ngược, quá lớn, chưa đăng nhập, truyện bị gỡ', async t => {
  const { call } = await setup(t);
  for (const add of ['abc', '0-3', '5-2', '1,,2', '-1', '1-2000000', 12]) {
    assert.equal((await call('user/read-chapters/a', { method: 'PUT', body: { add } })).status, 400, String(add));
  }
  assert.equal((await call('user/read-chapters/a', { method: 'PUT', body: { add: 'x'.repeat(9000) } })).status, 400);
  assert.equal((await call('user/read-chapters/a', { method: 'PUT', token: null, body: { add: '1' } })).status, 401);
  assert.equal((await call('user/read-chapters/gone', { method: 'PUT', body: { add: '1' } })).status, 404);
  assert.equal((await call('user/read-chapters/BAD SLUG', { method: 'PUT', body: { add: '1' } })).status, 400);
});

test('history: mới nhất trước, có X/Y, bỏ truyện bị gỡ, "đọc xong" tự động khi truyện hoàn thành + đọc đủ', async t => {
  const { call, progress, db } = await setup(t);
  await progress('a', 7);
  await db.prepare(`UPDATE reading_progress SET updated_at = '2026-11-01 00:00:00' WHERE slug = 'a'`).run();
  await progress('b', 3);
  await progress('gone', 2);
  await call('user/read-chapters/b', { method: 'PUT', body: { add: '1-3' } });
  const all = await (await call('user/history')).json();
  assert.deepEqual(all.items.map(i => i.slug), ['b', 'a']);
  const b = all.items[0];
  assert.equal(b.title, 'Truyện B');
  assert.equal(b.chapters_read, 3);
  assert.equal(b.chapter_count, 3);
  assert.equal(b.finished, true);
  assert.deepEqual((await (await call('user/history?status=reading')).json()).items.map(i => i.slug), ['a']);
  assert.deepEqual((await (await call('user/history?status=finished')).json()).items.map(i => i.slug), ['b']);
  assert.equal((await call('user/history?status=xyz')).status, 400);
  assert.equal((await call('user/history', { token: null })).status, 401);
});

test('history: phân trang bằng before', async t => {
  const { call, progress, db } = await setup(t);
  for (let i = 0; i < 5; i++) {
    await db.prepare(`INSERT OR IGNORE INTO novels (slug, title, published) VALUES (?, ?, 1)`).bind(`n${i}`, `N${i}`).run();
    await progress(`n${i}`, 1);
    await db.prepare(`UPDATE reading_progress SET updated_at = ? WHERE slug = ?`).bind(`2026-11-0${i + 1} 00:00:00`, `n${i}`).run();
  }
  const p1 = await (await call('user/history?limit=2')).json();
  assert.deepEqual(p1.items.map(i => i.slug), ['n4', 'n3']);
  assert.ok(p1.next_before);
  const p2 = await (await call(`user/history?limit=2&before=${encodeURIComponent(p1.next_before)}`)).json();
  assert.deepEqual(p2.items.map(i => i.slug), ['n2', 'n1']);
  const p3 = await (await call(`user/history?limit=2&before=${encodeURIComponent(p2.next_before)}`)).json();
  assert.deepEqual(p3.items.map(i => i.slug), ['n0']);
  assert.equal(p3.next_before, null);
  assert.equal((await call('user/history?before=hack')).status, 400);
});

test('finish / ẩn khỏi lịch sử / đọc lại thì hiện lại / purge', async t => {
  const { call, progress, db } = await setup(t);
  await progress('a', 4);
  await call('user/read-chapters/a', { method: 'PUT', body: { add: '1-4' } });
  assert.equal((await call('user/history/a/finish', { method: 'POST', body: { finished: true } })).status, 200);
  assert.equal((await (await call('user/history?status=finished')).json()).items[0].slug, 'a');
  await call('user/history/a/finish', { method: 'POST', body: { finished: false } });
  assert.equal((await (await call('user/history?status=finished')).json()).items.length, 0);
  assert.equal((await call('user/history/a/finish', { method: 'POST', body: { finished: 'yes' } })).status, 400);
  assert.equal((await call('user/history/zzz/finish', { method: 'POST', body: { finished: true } })).status, 404);

  assert.equal((await call('user/history/a', { method: 'DELETE' })).status, 200);
  assert.equal((await (await call('user/history')).json()).items.length, 0);
  assert.ok(await db.prepare(`SELECT 1 FROM reading_progress WHERE slug = 'a'`).first(), 'ẩn vẫn giữ tiến độ');
  await progress('a', 5);
  assert.equal((await (await call('user/history')).json()).items.length, 1, 'đọc lại → hiện lại');

  assert.equal((await call('user/history/a?purge=1', { method: 'DELETE' })).status, 200);
  // Xoá hẳn = "bia mộ": dòng còn (để máy khác biết qua sync) nhưng ẩn, không còn vị trí/đếm.
  const tomb = await db.prepare(`SELECT hidden, position, chapters_read, sync_at FROM reading_progress WHERE slug = 'a'`).first();
  assert.equal(tomb.hidden, 1);
  assert.equal(tomb.position, null);
  assert.equal(tomb.chapters_read, 0);
  assert.ok(tomb.sync_at);
  assert.equal(await db.prepare(`SELECT 1 FROM user_read_chapters WHERE slug = 'a'`).first(), null);
  assert.equal((await (await call('user/history')).json()).items.length, 0);
});

test('sync?since: trả tiến độ + khoảng chương thay đổi sau mốc, kèm server_time', async t => {
  const { call, progress, db } = await setup(t);
  await progress('a', 2);
  await call('user/read-chapters/a', { method: 'PUT', body: { add: '1-2' } });
  await db.prepare(`UPDATE reading_progress SET updated_at = '2026-01-01 00:00:00', sync_at = '2026-01-01 00:00:00'`).run();
  await db.prepare(`UPDATE user_read_chapters SET updated_at = '2026-01-01 00:00:00'`).run();
  await progress('b', 1);
  const full = await (await call('user/history/sync')).json();
  assert.equal(full.progress.length, 2);
  assert.equal(full.read_chapters.length, 1);
  assert.match(full.server_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const inc = await (await call('user/history/sync?since=2026-06-01%2000:00:00')).json();
  assert.deepEqual(inc.progress.map(p => p.slug), ['b']);
  assert.equal(inc.read_chapters.length, 0);
});

test('xoá tài khoản cũng xoá chương đã đọc', async t => {
  const { call, progress, db } = await setup(t);
  await db.prepare(`UPDATE users SET password_hash = '' , google_id = 'g' WHERE id = 1`).run();
  await db.prepare(`ALTER TABLE user_sessions ADD COLUMN created_at TEXT`).run().catch(() => {});
  await progress('a', 1);
  await call('user/read-chapters/a', { method: 'PUT', body: { add: '1' } });
  // Phiên vừa tạo (≤ 10 phút) đủ điều kiện xác thực lại.
  await db.prepare(`UPDATE user_sessions SET created_at = datetime('now') WHERE token = 'u_t1'`).run();
  const res = await call('user/account', { method: 'DELETE', body: { confirm: 'a@b.com' } });
  assert.equal(res.status, 200);
  assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM user_read_chapters WHERE user_id = 1`).first()).n, 0);
});

test('chưa chạy migration 018: history vẫn trả danh sách (unavailable), read-chapters 503/rỗng, tiến độ cũ không đổi', async t => {
  const { call, progress } = await setup(t, { withMigration: false });
  assert.equal((await progress('a', 3)).status, 200);
  const h = await (await call('user/history')).json();
  assert.equal(h.unavailable, true);
  assert.deepEqual(h.items.map(i => i.slug), ['a']);
  assert.equal((await call('user/read-chapters/a', { method: 'PUT', body: { add: '1' } })).status, 503);
  assert.equal((await (await call('user/read-chapters/a')).json()).unavailable, true);
  const sync = await (await call('user/history/sync')).json();
  assert.equal(sync.progress.length, 1);
  assert.equal(sync.unavailable, true);
  // Không có cột hidden → "xoá khỏi lịch sử" xoá hẳn.
  assert.equal((await (await call('user/history/a', { method: 'DELETE' })).json()).purged, true);
});

test('sync: ẩn/đọc xong lan sang máy khác qua since mà không đổi thứ tự đọc gần đây', async t => {
  const { call, progress, db } = await setup(t);
  await progress('a', 2);
  await progress('b', 1);
  await db.prepare(`UPDATE reading_progress SET updated_at = '2026-01-0' || (CASE slug WHEN 'a' THEN '1' ELSE '2' END) || ' 00:00:00'`).run();
  const mark = '2026-06-01 00:00:00';
  await call('user/history/a', { method: 'DELETE' });
  await call('user/history/b/finish', { method: 'POST', body: { finished: true } });
  const inc = await (await call(`user/history/sync?since=${encodeURIComponent(mark)}`)).json();
  const bySlug = Object.fromEntries(inc.progress.map(p => [p.slug, p]));
  assert.equal(bySlug.a.hidden, true);
  assert.ok(bySlug.b.finished_at);
  const rows = await db.prepare(`SELECT slug, updated_at FROM reading_progress ORDER BY slug`).all();
  assert.deepEqual(rows.results.map(r => r.updated_at), ['2026-01-01 00:00:00', '2026-01-02 00:00:00'], 'updated_at giữ nguyên');
});

test('history: con trỏ trang không bỏ sót truyện trùng đúng giây', async t => {
  const { call, progress, db } = await setup(t);
  for (const slug of ['x1', 'x2', 'x3']) {
    await db.prepare(`INSERT INTO novels (slug, title, published) VALUES (?, ?, 1)`).bind(slug, slug).run();
    await progress(slug, 1);
  }
  await db.prepare(`UPDATE reading_progress SET updated_at = '2026-11-05 10:00:00'`).run();
  const p1 = await (await call('user/history?limit=2')).json();
  const p2 = await (await call(`user/history?limit=2&before=${encodeURIComponent(p1.next_before)}`)).json();
  assert.deepEqual([...p1.items, ...p2.items].map(i => i.slug).sort(), ['x1', 'x2', 'x3']);
});

test('sync: quá 1 trang (500) → has_more + mốc kéo tiếp, không bỏ sót', async t => {
  const { call, db } = await setup(t);
  const stmts = [];
  for (let i = 0; i < 503; i++) {
    stmts.push(db.prepare(`INSERT INTO novels (slug, title, published) VALUES (?, ?, 1)`).bind(`s${i}`, `S${i}`));
    const ts = `2026-0${1 + Math.floor(i / 100)}-01 00:00:${String(i % 60).padStart(2, '0')}`;
    stmts.push(db.prepare(`INSERT INTO reading_progress (user_id, slug, chapter, position, type, updated_at) VALUES (1, ?, 1, '1', 'chapter', ?)`)
      .bind(`s${i}`, ts));
  }
  await db.batch(stmts);
  const seen = new Set();
  let since = '';
  for (let round = 0; round < 5; round++) {
    const r = await (await call(`user/history/sync${since ? `?since=${encodeURIComponent(since)}` : ''}`)).json();
    r.progress.forEach(p => seen.add(p.slug));
    if (!r.has_more) break;
    since = r.server_time;
  }
  assert.equal(seen.size, 503);
});

test('read-chapters: chặn khoảng vượt xa số chương của truyện', async t => {
  const { call } = await setup(t);
  assert.equal((await call('user/read-chapters/a', { method: 'PUT', body: { add: '1-1000' } })).status, 400);
  assert.equal((await call('user/read-chapters/a', { method: 'PUT', body: { add: '1-140' } })).status, 200, 'cho phép dư 50 (chương mới chưa đồng bộ)');
});

test('history: trả client_updated_at để client so tiến độ đoạn không phụ thuộc lệch giờ', async t => {
  const { call } = await setup(t);
  await call('user/progress/a', { method: 'PUT', body: { chapter: 3, paragraph: 12, client_updated_at: 1795000000000 } });
  const item = (await (await call('user/history')).json()).items[0];
  assert.equal(item.client_updated_at, 1795000000000);
  assert.equal(item.position, '3#p12');
});
