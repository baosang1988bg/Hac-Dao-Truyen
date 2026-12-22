// Test xác thực quản trị trực tiếp trên Cloudflare Worker (ADMIN_PASSWORD + HMAC token),
// không cần bật Python backend (BACKEND_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

async function setup(t, bindings = {}) {
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: {
      ADMIN_PASSWORD: 'super-secret-basa-password',
      AUTH_SECRET: 'signing-secret-at-least-16-chars',
      ...bindings,
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  const call = (path, { method = 'GET', body, headers = {} } = {}) => mf.dispatchFetch(`http://test.invalid/api/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { mf, db, call };
}

test('Worker admin auth: sai mật khẩu → 401; đúng mật khẩu → cấp token HMAC, verify 200 và gọi được /api/admin/user-stats', async t => {
  const { call } = await setup(t);

  const bad = await call('auth/login', { method: 'POST', body: { password: 'sai' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('cache-control'), 'no-store');

  const ok = await call('auth/login', { method: 'POST', body: { password: 'super-secret-basa-password' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const { status, token } = await ok.json();
  assert.equal(status, 'success');
  assert.match(token, /^adm_\d+_[0-9a-f]{64}$/);

  const verifyOk = await call('auth/verify', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(verifyOk.status, 200);

  // Gọi route admin thật (không cần BACKEND_URL)
  const stats = await call('admin/user-stats', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(stats.status, 200);
  const statsBody = await stats.json();
  assert.equal(statsBody.summary.total_users, 0);

  // Token giả mạo / hết hạn / token độc giả u_ đều bị từ chối
  const tampered = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
  assert.equal((await call('auth/verify', { headers: { Authorization: `Bearer ${tampered}` } })).status, 401);
  assert.equal((await call('admin/user-stats', { headers: { Authorization: `Bearer ${tampered}` } })).status, 403);
  assert.equal((await call('auth/verify', { headers: { Authorization: `Bearer adm_1_${'a'.repeat(64)}` } })).status, 401);
  assert.equal((await call('auth/verify', { headers: { Authorization: `Bearer u_${'b'.repeat(64)}` } })).status, 401);

  const logout = await call('auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(logout.status, 200);
});
