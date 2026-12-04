// Test Phase 3: Bình luận v2 (cấp truyện, trả lời 1 cấp, thích, ghim, báo cáo/ẩn)
// và Trang Truyện Chờ Dịch công khai + bình chọn ưu tiên.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

async function setup(t) {
  const backend = (req) => {
    if (req.url.endsWith('/api/auth/verify') && req.headers.get('Authorization') === 'Bearer admin_ok') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('Unauthorized', { status: 401 });
  };
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { BACKEND_URL: 'http://backend.test' },
    outboundService: backend,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = (await readFile(new URL('../../schema.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  await db.prepare(`INSERT INTO novels (slug, title, published) VALUES ('demo', 'Demo', 1)`).run();
  await db.prepare(`INSERT INTO users (id, email, name, password_hash) VALUES (1, 'a@b.com', 'An', 'x'), (2, 'b@b.com', 'Binh', 'x')`).run();
  await db.prepare(`INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('u_tok1', 1, '2999-01-01 00:00:00'), ('u_tok2', 2, '2999-01-01 00:00:00')`).run();
  await db.prepare(`INSERT INTO reading_progress (user_id, slug, chapter, position, chapters_read) VALUES (1, 'demo', 25, '25', 25)`).run();
  const call = (path, { method = 'GET', body, headers = {} } = {}) => mf.dispatchFetch(`http://test.invalid/api/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { mf, db, call };
}

test('comments v2: cấp truyện (chapter=0), trả lời 1 cấp, chặn cấp 2, like, ghim, báo cáo và ẩn', async t => {
  const { db, call } = await setup(t);
  const u1 = { Authorization: 'Bearer u_tok1' };
  const u2 = { Authorization: 'Bearer u_tok2' };
  const adm = { Authorization: 'Bearer admin_ok' };

  // User 1 bình luận cấp truyện kèm reading_chapter=25
  const c1Res = await call('novels/demo/comments', {
    method: 'POST', headers: u1, body: { chapter: 0, content: 'Truyện hay quá!', reading_chapter: 25 },
  });
  assert.equal(c1Res.status, 201);
  const { id: c1 } = await c1Res.json();

  // User 2 trả lời bình luận 1
  const r1Res = await call('novels/demo/comments', {
    method: 'POST', headers: u2, body: { chapter: 0, parent_id: c1, content: 'Đồng ý!' },
  });
  assert.equal(r1Res.status, 201);
  const { id: r1 } = await r1Res.json();

  // Chặn trả lời cấp 2 (reply vào reply)
  await db.prepare(`UPDATE comments SET created_at = datetime('now', '-60 seconds')`).run();
  const r2Res = await call('novels/demo/comments', {
    method: 'POST', headers: u1, body: { chapter: 0, parent_id: r1, content: 'Lồng cấp 2' },
  });
  assert.equal(r2Res.status, 400);

  // User 2 bấm thích bình luận 1 → likes_count=1, bấm lần 2 → 0, bấm lại → 1
  let likeRes = await call(`comments/${c1}/like`, { method: 'POST', headers: u2 });
  assert.equal(likeRes.status, 200);
  assert.deepEqual(await likeRes.json(), { ok: true, liked: true, likes_count: 1 });
  likeRes = await call(`comments/${c1}/like`, { method: 'POST', headers: u2 });
  assert.deepEqual(await likeRes.json(), { ok: true, liked: false, likes_count: 0 });
  likeRes = await call(`comments/${c1}/like`, { method: 'POST', headers: u2 });
  assert.deepEqual(await likeRes.json(), { ok: true, liked: true, likes_count: 1 });

  // Admin ghim bình luận 1
  const pinRes = await call(`admin/comments/${c1}/pin`, { method: 'POST', headers: adm });
  assert.equal(pinRes.status, 200);
  assert.equal((await pinRes.json()).pinned, true);

  // GET danh sách với user 2 → thấy replies, liked_by_me=true, reading_chapter=25, user_chapters_read=25, pinned_at
  const listRes = await call('novels/demo/comments?chapter=0', { headers: u2 });
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, c1);
  assert.equal(list[0].reading_chapter, 25);
  assert.equal(list[0].user_chapters_read, 25);
  assert.equal(list[0].likes_count, 1);
  assert.equal(list[0].liked_by_me, true);
  assert.ok(list[0].pinned_at);
  assert.equal(list[0].replies.length, 1);
  assert.equal(list[0].replies[0].id, r1);

  // User 2 báo cáo bình luận 1 → admin xem và duyệt ẩn → biến mất khỏi GET công khai
  const repRes = await call(`comments/${c1}/report`, { method: 'POST', headers: u2, body: { reason: 'Spam' } });
  assert.equal(repRes.status, 201);
  const reportsRes = await call('admin/comment-reports?status=pending', { headers: adm });
  const reports = await reportsRes.json();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].comment_id, c1);

  const resolveRes = await call(`admin/comment-reports/${reports[0].id}/resolve`, {
    method: 'POST', headers: adm, body: { action: 'hide' },
  });
  assert.equal(resolveRes.status, 200);
  assert.equal((await resolveRes.json()).hidden, true);

  const afterHide = await (await call('novels/demo/comments?chapter=0', { headers: u2 })).json();
  assert.equal(afterHide.length, 0);
});

test('novel-requests/public + vote ưu tiên dịch không lộ email', async t => {
  const { call } = await setup(t);
  const u1 = { Authorization: 'Bearer u_tok1' };
  const u2 = { Authorization: 'Bearer u_tok2' };

  const req1 = await call('novel-requests', {
    method: 'POST', headers: u1, body: { url: 'https://www.qidian.com/book/123/', title: 'Đại Phụng Đả Canh Nhân', note: 'Dịch bộ này đi!' },
  });
  assert.equal(req1.status, 201);
  const { id: id1 } = await req1.json();

  // User 2 ủng hộ (+1) → vote_count=2
  let voteRes = await call(`novel-requests/${id1}/vote`, { method: 'POST', headers: u2 });
  assert.equal(voteRes.status, 200);
  assert.deepEqual(await voteRes.json(), { ok: true, voted: true, vote_count: 2 });

  // GET công khai không lộ email, có source_site = Qidian, vote_count = 2
  const pubRes = await call('novel-requests/public?sort=votes', { headers: u2 });
  assert.equal(pubRes.status, 200);
  const list = await pubRes.json();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Đại Phụng Đả Canh Nhân');
  assert.equal(list[0].source_site, 'Qidian');
  assert.equal(list[0].vote_count, 2);
  assert.equal(list[0].voted_by_me, true);
  assert.equal('email' in list[0], false);

  // User 2 bỏ ủng hộ → vote_count=1
  voteRes = await call(`novel-requests/${id1}/vote`, { method: 'POST', headers: u2 });
  assert.deepEqual(await voteRes.json(), { ok: true, voted: false, vote_count: 1 });
});
