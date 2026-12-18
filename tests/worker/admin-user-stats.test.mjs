// Test GET /api/admin/user-stats — thống kê người dùng đăng nhập (Tu hành / Bế quan).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

const ADMIN_TOKEN = 'admin-token-0123456789abcdefghijklmnopqrstuv';
const ADMIN = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const READER_TOKEN = `u_${'ab'.repeat(32)}`;
const READER = { Authorization: `Bearer ${READER_TOKEN}` };

const adminOutbound = req => new Response(null, {
  status: new URL(req.url).pathname === '/api/auth/verify'
    && req.headers.get('Authorization') === `Bearer ${ADMIN_TOKEN}` ? 200 : 401,
});

function sqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

async function setup(t) {
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { BACKEND_URL: 'http://backend.test', SITE_ORIGIN: 'https://hacdaotruyen.com' },
    outboundService: adminOutbound,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));

  const call = (path, { method = 'GET', headers = {} } = {}) => mf.dispatchFetch(`http://test.invalid/api/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4', ...headers },
  });
  return { mf, db, call };
}

test('admin user-stats: từ chối khách, token sai và độc giả thường (403, no-store)', async t => {
  const { call, db } = await setup(t);
  await db.prepare(`INSERT INTO users (id, email, password_hash) VALUES (1, 'r@test.invalid', 'hash')`).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at) VALUES (?, 1, '2999-01-01 00:00:00')`)
    .bind(READER_TOKEN).run();

  for (const headers of [{}, { Authorization: 'Bearer sai' }, READER]) {
    const res = await call('admin/user-stats', { headers });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('admin user-stats: đếm chuẩn Đang tu hành / Đang bế quan theo hôm nay, tháng, tổng và loại bỏ tài khoản đã xoá', async t => {
  const { call, db } = await setup(t);
  const now = Date.now();
  const vnNow = new Date(now + 7 * 3600 * 1000);
  const vnYear = vnNow.getUTCFullYear();
  const vnMonth = vnNow.getUTCMonth(); // 0-based
  const vnDayOfMonth = vnNow.getUTCDate();

  // Mốc chắc chắn trong hôm nay (VN)
  const todayUtc = sqliteUtc(now - 60 * 1000);
  // Mốc chắc chắn khác hôm nay nhưng vẫn trong tháng này (VN); nếu hôm nay là mùng 1 thì lấy ngày 2 tháng trước
  const hasEarlierDayInMonth = vnDayOfMonth > 1;
  const earlierInMonthUtc = hasEarlierDayInMonth
    ? sqliteUtc(Date.UTC(vnYear, vnMonth, 1, 5, 0, 0) - 7 * 3600 * 1000)
    : sqliteUtc(Date.UTC(vnYear, vnMonth - 1, 15, 5, 0, 0) - 7 * 3600 * 1000);
  // Mốc chắc chắn từ tháng trước
  const lastMonthUtc = sqliteUtc(Date.UTC(vnYear, vnMonth - 1, 10, 5, 0, 0) - 7 * 3600 * 1000);
  const futureExp = '2999-01-01 00:00:00';
  const pastExp = '2020-01-01 00:00:00';

  // User 1: Google-only, tạo hôm nay, đăng nhập hôm nay, có 2 phiên còn hạn → Đang tu hành
  await db.prepare(`
    INSERT INTO users (id, email, name, password_hash, google_id, created_at, last_login_at)
    VALUES (1, 'g1@test.invalid', 'Tu Si A', '', 'gid-1', ?, ?)
  `).bind(todayUtc, todayUtc).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES ('u_s1a', 1, ?, ?)`).bind(futureExp, todayUtc).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES ('u_s1b', 1, ?, ?)`).bind(futureExp, todayUtc).run();

  // User 2: Both (Google + Password), tạo tháng trước, đăng nhập hôm nay, nhưng phiên đã hết hạn → Bế quan (total), vẫn tính đăng nhập hôm nay
  await db.prepare(`
    INSERT INTO users (id, email, name, password_hash, google_id, created_at, last_login_at)
    VALUES (2, 'b2@test.invalid', 'Tu Si B', 'pbkdf2$x', 'gid-2', ?, ?)
  `).bind(lastMonthUtc, todayUtc).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES ('u_s2', 2, ?, ?)`).bind(pastExp, todayUtc).run();

  // User 3: Password-only, tạo đầu tháng (hoặc tháng trước nếu mùng 1), có 1 phiên còn hạn → Đang tu hành
  await db.prepare(`
    INSERT INTO users (id, email, name, password_hash, google_id, created_at, last_login_at)
    VALUES (3, 'p3@test.invalid', 'Tu Si C', 'pbkdf2$y', NULL, ?, ?)
  `).bind(earlierInMonthUtc, earlierInMonthUtc).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES ('u_s3', 3, ?, ?)`).bind(futureExp, earlierInMonthUtc).run();

  // User 4: Password-only, tạo tháng trước, chưa đăng nhập lại, không có phiên → Bế quan
  await db.prepare(`
    INSERT INTO users (id, email, name, password_hash, google_id, created_at, last_login_at)
    VALUES (4, 'old4@test.invalid', 'Tu Si D', 'pbkdf2$z', NULL, ?, ?)
  `).bind(lastMonthUtc, lastMonthUtc).run();

  // User 5: Đã xoá mềm (deleted_at != NULL) kèm phiên còn hạn → PHẢI bị loại khỏi mọi con số
  await db.prepare(`
    INSERT INTO users (id, email, name, password_hash, google_id, created_at, last_login_at, deleted_at)
    VALUES (5, 'del5@test.invalid', 'Deleted', 'pbkdf2$d', NULL, ?, ?, ?)
  `).bind(todayUtc, todayUtc, todayUtc).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES ('u_s5', 5, ?, ?)`).bind(futureExp, todayUtc).run();

  const res = await call('admin/user-stats', { headers: ADMIN });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();

  assert.equal(body.timezone, 'Asia/Ho_Chi_Minh');
  const s = body.summary;
  assert.equal(s.total_users, 4);
  assert.equal(s.cultivating_total, 2); // user 1 & user 3
  assert.equal(s.secluded_total, 2);    // user 2 & user 4
  assert.equal(s.cultivating_today, 2); // user 1 & user 2
  assert.equal(s.secluded_today, 2);    // user 3 & user 4
  assert.equal(s.cultivating_month, hasEarlierDayInMonth ? 3 : 2);
  assert.equal(s.secluded_month, 4 - s.cultivating_month);
  assert.equal(s.new_today, 1);         // user 1
  assert.equal(s.new_month, hasEarlierDayInMonth ? 2 : 1);
  assert.equal(s.active_sessions, 3);   // 2 phiên user 1 + 1 phiên user 3 (loại user 5 đã xoá)
  assert.equal(s.google_users, 2);      // user 1 & user 2
  assert.equal(s.password_users, 3);    // user 2, 3, 4

  assert.equal(body.recent_users.length, 4);
  assert.ok(body.recent_users.every(u => u.id !== 5));
  const byId = new Map(body.recent_users.map(u => [u.id, u]));
  assert.equal(byId.get(1).method, 'google');
  assert.equal(byId.get(1).status, 'cultivating');
  assert.equal(byId.get(1).active_sessions, 2);
  assert.equal(byId.get(2).method, 'both');
  assert.equal(byId.get(2).status, 'secluded');
  assert.equal(byId.get(3).method, 'password');
  assert.equal(byId.get(3).status, 'cultivating');
});
