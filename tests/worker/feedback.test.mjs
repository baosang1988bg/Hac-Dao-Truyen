// Test POST /api/feedback + bảo mật ẩn đường dẫn quản trị /basaadmin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

const HTML = '<!doctype html><html><head><title>Hắc Đạo Truyện</title><meta name="description" content="x"></head><body></body></html>';

async function setup(t, { bindings = {} } = {}) {
  const mf = new Miniflare({
    modules: true,
    script: await readFile(new URL('../../src/index.js', import.meta.url), 'utf8'),
    compatibilityDate: '2026-05-07',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    r2Buckets: ['CHAPTERS'],
    bindings: { SITE_ORIGIN: 'https://hacdaotruyen.com', CONTACT_EMAIL: 'lienhe@hacdaotruyen.com', ...bindings },
    serviceBindings: {
      ASSETS: req => ['/index.html', '/'].includes(new URL(req.url).pathname)
        ? new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        : new Response('nf', { status: 404 }),
    },
  });
  t.after(() => mf.dispose());
  return { mf };
}

test('POST /api/feedback: validate dữ liệu, honeypot, fallback 503 khi thiếu binding và rate-limit IP', async t => {
  const { mf } = await setup(t);
  const post = (body, ip = '10.0.0.1') => mf.dispatchFetch('http://test.invalid/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify(body),
  });

  // 1. Nội dung quá ngắn → 400
  const rShort = await post({ topic: 'bug', message: 'ngắn' }, '10.0.0.2');
  assert.equal(rShort.status, 400);

  // 2. Email sai định dạng → 400
  const rBadEmail = await post({ topic: 'bug', message: 'Đây là phản hồi đủ dài để test.', sender_email: 'khong-hop-le' }, '10.0.0.3');
  assert.equal(rBadEmail.status, 400);

  // 3. Honeypot bot điền website → 200 giả, không lỗi 503 dù không có binding
  const rBot = await post({ topic: 'bug', message: 'spam spam spam spam', website: 'http://spam.invalid' }, '10.0.0.4');
  assert.equal(rBot.status, 200);
  assert.deepEqual(await rBot.json(), { ok: true, sent: true });

  // 4. Chưa có binding FEEDBACK_EMAIL → 503 kèm fallback_email
  const rNoBinding = await post({ topic: 'feature', message: 'Rất mong có chế độ đọc ban đêm dịu mắt hơn.' }, '10.0.0.5');
  assert.equal(rNoBinding.status, 503);
  const body503 = await rNoBinding.json();
  assert.equal(body503.fallback_email, 'lienhe@hacdaotruyen.com');

  // 5. Vượt quá 3 lần/10 phút cùng 1 IP → 429
  for (let i = 0; i < 3; i++) {
    const r = await post({ topic: 'other', message: `Phản hồi thử nghiệm số ${i + 1} đủ dài.` }, '10.0.0.9');
    assert.equal(r.status, 503);
  }
  const rLimit = await post({ topic: 'other', message: 'Phản hồi thứ 4 vượt giới hạn tần suất.' }, '10.0.0.9');
  assert.equal(rLimit.status, 429);
});

test('POST /api/feedback: gửi thành công qua env.FEEDBACK_EMAIL.send với replyTo và HTML escape', async () => {
  const worker = (await import('../../src/index.js')).default;
  const sent = [];
  const env = {
    CONTACT_EMAIL: 'lienhe@hacdaotruyen.com',
    FEEDBACK_EMAIL: {
      async send(payload) { sent.push(payload); },
    },
  };
  const req = new Request('https://hacdaotruyen.com/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.2.3', 'User-Agent': 'TestBrowser/1.0' },
    body: JSON.stringify({
      topic: 'bug',
      subject: 'Lỗi <script>alert(1)</script>',
      sender_name: 'Đạo Hữu Test',
      sender_email: 'docgia@example.com',
      page_url: 'https://hacdaotruyen.com/novel/demo',
      message: 'Chương 12 bị thiếu đoạn cuối, mong ban quản trị kiểm tra giúp.',
    }),
  });
  const res = await worker.fetch(req, env, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'lienhe@hacdaotruyen.com');
  assert.equal(sent[0].from, 'noreply@hacdaotruyen.com');
  assert.equal(sent[0].replyTo, 'docgia@example.com');
  assert.match(sent[0].subject, /Báo lỗi truyện \/ chương/);
  assert.match(sent[0].html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(sent[0].html, /<script>/);
});

test('Bảo mật /basaadmin: gắn noindex, nofollow nhưng KHÔNG lộ trong robots.txt', async t => {
  const { mf } = await setup(t);
  const robots = await (await mf.dispatchFetch('http://test.invalid/robots.txt')).text();
  assert.doesNotMatch(robots, /basaadmin/i, 'robots.txt không được tiết lộ đường dẫn quản trị bí mật');

  for (const path of ['/basaadmin', '/basaadmin/login', '/basaadmin/novels']) {
    const html = await (await mf.dispatchFetch(`http://test.invalid${path}`)).text();
    assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/, `${path} phải có noindex`);
  }
});
