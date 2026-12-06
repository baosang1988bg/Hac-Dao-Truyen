"""Bộ kiểm thử tự động E2E toàn diện cho toàn bộ 4 Phase (Kế hoạch áp dụng nghiên cứu web).

Khởi chạy `wrangler dev --local` với D1/R2 cục bộ cô lập trong thư mục tạm +
FakeBackend xác thực Admin, rồi dùng Playwright Chromium headless chạy 12 kịch bản
phủ trọn Phase 1 → Phase 4:

  Phase 1 — Khám phá truyện (0 D1 reads)
    1. Kho EPUB (/epub): lọc số chương (500+), thẻ (#vô địch), Grid/List, đồng bộ URL
    2. Trang truyện & Tác giả (/novel/:slug, /tac-gia/:author, /): lọc bẩn thể loại,
       huy hiệu Top Tuần, Cùng tác giả / Truyện tương tự, trang Tác giả, Đề xuất cho bạn

  Phase 2 — Trình đọc & EpubReader
    3. Reader Drawer mục lục trượt: mở bằng nút vị trí chương, tìm kiếm, đảo thứ tự, nhảy chương
    4. Reader Cài đặt WCAG 2.1 + Cuộn vô hạn: khoá tổ hợp tương phản < 4.5:1, bật cuộn vô hạn →
       tự nối Chương 2 và đổi URL bằng history.replaceState
    5. Reader Tap giữa (Quick Toolbar), Đổi bản đọc (?ban=) & Double-click sửa Name
       (Copy chữ Hán / Google Dịch)
    6. EpubReader (/novel/:slug/epub-reader): render EPUB thật trong iframe, nút TTS & cài đặt WCAG

  Phase 3 — Cộng đồng, Truyện chờ dịch & Cảnh giới
    7. Bình luận v2 cấp truyện (/novel/:slug): đăng bình luận, huy hiệu Cảnh giới, thích lạc quan,
       trả lời 1 cấp, báo cáo vi phạm (từ tài khoản thứ 2) & thẻ Cảnh giới trên /tai-khoan
    8. Truyện chờ dịch (/cho-dich): xem công khai không lộ PII, bình chọn (vote) lưu vào D1

  Phase 4 — SEO, Bảo mật & Quản trị
    9. SEO & Trang 404: robots.txt chặn AI bots + /library + /lich-su; /sitemap.xml sinh từ R2
       Catalog Snapshot (0 D1 reads) + shard /sitemaps/novels-1.xml; trang 404 riêng
   10. Bảo mật: EPUB_RATE_LIMITER chặn 429 khi tải EPUB liên tiếp quá ngưỡng
   11. Admin Quản trị truyện: Gỡ truyện (Takedown) → khách nhận 404 → Khôi phục (Restore)
   12. Admin Kiểm duyệt: xử lý Báo cáo bình luận (Ẩn bình luận → D1 hidden=1) & tab Nhất quán Name (QA)

KHÔNG chạm Cloudflare production (mọi lệnh wrangler đều dùng --local + --persist-to tạm).

Chạy nhanh từ thư mục gốc repo:
  .venv/bin/python tests/browser/e2e_web_research.py
Hoặc:
  npm run test:e2e:web-research
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ebooklib import epub
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
HD_DIR = Path(os.environ.get('HD_DIR', str(ROOT)))
OUT_DIR = Path(os.environ.get('E2E_OUT', str(Path(tempfile.gettempdir()) / 'hacdao-e2e-web-research')))

SLUG_MAIN = 'e2e-linh-vo'
SLUG_SIBLING = 'e2e-kiem-dao'
SLUG_URBAN = 'e2e-do-thi'
SLUG_TAKEDOWN = 'e2e-takedown-test'
AUTHOR_MAIN = 'Thần Đông E2E'
EDITION_CODE = 'ban-dich-nhom'

ADMIN_TOKEN = 'admintoken-e2e-0123456789abcdefghijklmnop'
USER1_TOKEN = 'u_' + '11' * 32
USER1_INFO = {'id': 1, 'email': 'u1@example.com', 'name': 'Đạo Hữu Một'}
USER2_TOKEN = 'u_' + '22' * 32
USER2_INFO = {'id': 2, 'email': 'u2@example.com', 'name': 'Đạo Hữu Hai'}

ENV = dict(
    os.environ,
    WRANGLER_SEND_METRICS='false',
    CI='1',
    NO_PROXY='127.0.0.1,localhost',
    no_proxy='127.0.0.1,localhost',
)
for _k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
    ENV.pop(_k, None)

# Opener không đi qua system proxy của macOS/Windows khi gọi 127.0.0.1
NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

RESULTS = []  # [(name, 'PASS'|'FAIL', detail)]
API_TIMES = []


def record(item, ok, detail=''):
    RESULTS.append((item, 'PASS' if ok else 'FAIL', detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {item} {detail}", flush=True)


def expect(cond, msg=''):
    if not cond:
        raise AssertionError(msg or 'Assertion failed')


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def http_get(url, headers=None, timeout=10):
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


def run(cmd, **kw):
    res = subprocess.run(cmd, cwd=HD_DIR, env=ENV, capture_output=True, text=True, timeout=180, **kw)
    if res.returncode != 0:
        raise RuntimeError(f"Lệnh lỗi: {' '.join(cmd)}\n{res.stdout[-2000:]}\n{res.stderr[-2000:]}")
    return res.stdout


def wrangler(*args):
    return run(['npx', 'wrangler', *args])


def d1_query(persist, sql):
    out = wrangler('d1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist), '--json', '--command', sql)
    idx = out.find('[')
    data = json.loads(out[idx:]) if idx >= 0 else []
    return data[0].get('results', []) if data else []


def chapter_markdown(n, prefix=''):
    lines = [f'# Chương {n}: {prefix}Hồi thứ {n}', '']
    for i in range(28):
        lines.append(
            f'Đoạn số {i}. Hạ Thần bước lên tế đàn cổ xưa, đối diện Lâm Phong giữa màn sương mù dày đặc. '
            'Linh khí cuồn cuộn tụ lại trên đỉnh tông môn, thanh kiếm trong tay khẽ rung lên từng hồi.'
        )
        lines.append('')
    return '\n'.join(lines)


def build_test_epub(dest_path):
    book = epub.EpubBook()
    book.set_identifier('e2e-linh-vo-epub')
    book.set_title('Linh Võ Chí Tôn')
    book.set_language('vi')
    ch = epub.EpubHtml(title='Chương 1: Khởi đầu', file_name='ch1.xhtml', lang='vi')
    ch.content = (
        '<h1>Chương 1: Khởi đầu EPUB</h1>'
        '<p>Hạ Thần đứng trước cổng tông môn, gió lạnh thổi qua trường bào trắng.</p>'
        '<p>Lâm Phong mỉm cười gật đầu, cả hai cùng bước vào bí cảnh cổ xưa.</p>'
    )
    book.add_item(ch)
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    book.spine = ['nav', ch]
    book.toc = (ch,)
    epub.write_epub(str(dest_path), book)


def seed(persist):
    tmp = Path(tempfile.mkdtemp(prefix='e2e-web-seed-'))
    try:
        # 1. Tạo schema đầy đủ (đã bao gồm migration 021 & 022)
        wrangler('d1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist), f'--file={HD_DIR / "schema.sql"}')

        now_epoch = int(time.time())
        sql = [
            # 4 truyện đại diện các thể loại/tag/chương/nguồn
            f"INSERT INTO novels (slug, title, original_title, author, genre, tags, status, synopsis, published, "
            f"total_chapters, chapter_count, has_epub, views, rating_sum, rating_count, edition_count, updated_at) VALUES "
            f"('{SLUG_MAIN}', 'Linh Võ Chí Tôn', '灵武至尊', '{AUTHOR_MAIN}', 'Tiên hiệp, Hoàn thành, Không rõ', "
            f"'hệ thống, vô địch', 'ongoing', 'Hành trình tu tiên của Hạ Thần và Lâm Phong.', 1, 1200, 1200, 1, 5000, 120, 25, 1, datetime('now'));",

            f"INSERT INTO novels (slug, title, original_title, author, genre, tags, status, synopsis, published, "
            f"total_chapters, chapter_count, has_epub, views, rating_sum, rating_count, edition_count, updated_at) VALUES "
            f"('{SLUG_SIBLING}', 'Kiếm Đạo Độc Tôn', '剑道独尊', '{AUTHOR_MAIN}', 'Tiên hiệp', "
            f"'kiếm tu, vô địch', 'completed', 'Độc bộ kiếm đạo giữa cửu thiên thập địa.', 1, 650, 650, 0, 2200, 55, 12, 0, datetime('now'));",

            f"INSERT INTO novels (slug, title, original_title, author, genre, tags, status, synopsis, published, "
            f"total_chapters, chapter_count, has_epub, views, rating_sum, rating_count, edition_count, updated_at) VALUES "
            f"('{SLUG_URBAN}', 'Đô Thị Trọng Sinh', '都市重生', 'Tác Giả Đô Thị', 'Đô thị', "
            f"'trọng sinh, hệ thống', 'ongoing', 'Trọng sinh về năm mười tám tuổi.', 1, 150, 0, 1, 100, 16, 4, 0, datetime('now'));",

            f"INSERT INTO novels (slug, title, original_title, author, genre, tags, status, synopsis, published, "
            f"total_chapters, chapter_count, has_epub, views, rating_sum, rating_count, edition_count, updated_at) VALUES "
            f"('{SLUG_TAKEDOWN}', 'Truyện Kiểm Thử Gỡ', '测试下架', 'Tác Giả Khác', 'Huyền huyễn', "
            f"'dị giới', 'ongoing', 'Dùng để kiểm thử tính năng Takedown / Restore.', 1, 20, 20, 0, 50, 8, 2, 0, datetime('now'));",

            # Lượt đọc trong tuần để Top Tuần hoạt động
            f"INSERT INTO novel_views_daily (slug, day, views) VALUES ('{SLUG_MAIN}', date('now'), 500);",
            f"INSERT INTO novel_views_daily (slug, day, views) VALUES ('{SLUG_SIBLING}', date('now'), 200);",

            # 2 người dùng & phiên đăng nhập
            "INSERT INTO users (id, email, name, password_hash) VALUES (1, 'u1@example.com', 'Đạo Hữu Một', '');",
            "INSERT INTO users (id, email, name, password_hash) VALUES (2, 'u2@example.com', 'Đạo Hữu Hai', '');",
            f"INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('{USER1_TOKEN}', 1, '2099-01-01 00:00:00');",
            f"INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('{USER2_TOKEN}', 2, '2099-01-01 00:00:00');",

            # Yêu cầu dịch sẵn có (gắn với user 2 có email để xác nhận API public KHÔNG làm lộ PII)
            "INSERT INTO novel_requests (id, user_id, url, title, source_site, note, status, vote_count, created_at) "
            "VALUES (1, 2, 'https://novel543.com/0999999/', 'Thế Giới Hoàn Mỹ Ngoại Truyện', 'novel543.com', "
            "'Mong sớm dịch bộ này', 'pending', 3, datetime('now'));",

            # Bản dịch phụ cho SLUG_MAIN
            f"INSERT INTO editions (id, novel_slug, code, name, translator, kind, license_note, published, chapter_count) "
            f"VALUES (1, '{SLUG_MAIN}', '{EDITION_CODE}', 'Bản dịch nhóm E2E', 'Nhóm E2E', 'human', 'Được phép đăng', 1, 2);",
        ]

        # 3 chương mặc định cho SLUG_MAIN + đẩy lên R2
        for n in (1, 2, 3):
            fn = f'{n:04d}_VI.md'
            sql.append(
                f"INSERT INTO chapters (novel_slug, filename, title, chapter_number, r2_key) "
                f"VALUES ('{SLUG_MAIN}', '{fn}', 'Chương {n}: Hồi thứ {n}', {n}, '{SLUG_MAIN}/{fn}');"
            )
            p = tmp / fn
            p.write_text(chapter_markdown(n), encoding='utf-8')
            wrangler(
                'r2', 'object', 'put', f'hacdao-chapters/{SLUG_MAIN}/{fn}',
                '--local', '--persist-to', str(persist),
                '--file', str(p), '--content-type', 'text/markdown; charset=utf-8',
            )

        # 2 chương cho bản dịch phụ
        for n in (1, 2):
            key = f'{SLUG_MAIN}/ed/{EDITION_CODE}/content/e{n}.md'
            sql.append(
                f"INSERT INTO edition_chapters (edition_id, filename, title, chapter_number, r2_key) "
                f"VALUES (1, 'E{n}_VI.md', 'Chương {n}: Bản nhóm E2E', {n}, '{key}');"
            )
            p = tmp / f'ed{n}.md'
            p.write_text(chapter_markdown(n, prefix='Bản Nhóm E2E — '), encoding='utf-8')
            wrangler(
                'r2', 'object', 'put', f'hacdao-chapters/{key}',
                '--local', '--persist-to', str(persist),
                '--file', str(p), '--content-type', 'text/markdown; charset=utf-8',
            )

        # Glossary R2 cho SLUG_MAIN
        g = tmp / 'glossary.json'
        g.write_text(json.dumps({'夏辰': 'Hạ Thần', '林风': 'Lâm Phong', '宗门': 'tông môn'}, ensure_ascii=False), encoding='utf-8')
        wrangler(
            'r2', 'object', 'put', f'hacdao-chapters/{SLUG_MAIN}/glossary.json',
            '--local', '--persist-to', str(persist),
            '--file', str(g), '--content-type', 'application/json',
        )

        # EPUB R2 cho SLUG_MAIN
        epub_path = tmp / 'book.epub'
        build_test_epub(epub_path)
        wrangler(
            'r2', 'object', 'put', f'hacdao-chapters/{SLUG_MAIN}/book.epub',
            '--local', '--persist-to', str(persist),
            '--file', str(epub_path), '--content-type', 'application/epub+zip',
        )

        # R2 Catalog Snapshot (manifest + index) để kích hoạt chế độ 0-D1 reads & Sitemap Index R2
        version = 'e2e12345'
        manifest = {
            'v': 1,
            'version': version,
            'index_key': f'catalog/index-{version}.json',
            'counts': {'total': 4, 'epub': 2},
            'total_novels': 4,
        }
        index_data = {
            'fields': [
                'slug', 'title', 'original_title', 'author', 'genre', 'status',
                'total_chapters', 'chapter_count', 'views', 'updated_at',
                'has_epub', 'rating', 'rating_count', 'cover_url', 'tags',
            ],
            'rows': [
                [SLUG_MAIN, 'Linh Võ Chí Tôn', '灵武至尊', AUTHOR_MAIN, 'Tiên hiệp, Hoàn thành, Không rõ', 'ongoing',
                 1200, 1200, 5000, now_epoch, 1, 4.8, 25, '', 'hệ thống, vô địch'],
                [SLUG_SIBLING, 'Kiếm Đạo Độc Tôn', '剑道独尊', AUTHOR_MAIN, 'Tiên hiệp', 'completed',
                 650, 650, 2200, now_epoch - 60, 0, 4.6, 12, '', 'kiếm tu, vô địch'],
                [SLUG_URBAN, 'Đô Thị Trọng Sinh', '都市重生', 'Tác Giả Đô Thị', 'Đô thị', 'ongoing',
                 150, 0, 100, now_epoch - 120, 1, 4.1, 4, '', 'trọng sinh, hệ thống'],
                [SLUG_TAKEDOWN, 'Truyện Kiểm Thử Gỡ', '测试下架', 'Tác Giả Khác', 'Huyền huyễn', 'ongoing',
                 20, 20, 50, now_epoch - 180, 0, 4.0, 2, '', 'dị giới'],
            ],
        }
        m_file = tmp / 'manifest.json'
        m_file.write_text(json.dumps(manifest, ensure_ascii=False), encoding='utf-8')
        wrangler(
            'r2', 'object', 'put', 'hacdao-chapters/catalog/manifest.json',
            '--local', '--persist-to', str(persist),
            '--file', str(m_file), '--content-type', 'application/json',
        )
        i_file = tmp / f'index-{version}.json'
        i_file.write_text(json.dumps(index_data, ensure_ascii=False), encoding='utf-8')
        wrangler(
            'r2', 'object', 'put', f'hacdao-chapters/catalog/index-{version}.json',
            '--local', '--persist-to', str(persist),
            '--file', str(i_file), '--content-type', 'application/json',
        )

        s_file = tmp / 'seed.sql'
        s_file.write_text('\n'.join(sql), encoding='utf-8')
        wrangler('d1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist), f'--file={s_file}')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class FakeBackend(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith('/api/auth/verify'):
            if self.headers.get('Authorization') == f'Bearer {ADMIN_TOKEN}':
                return self._send(200, {'valid': True, 'role': 'admin', 'username': 'admin'})
            return self._send(401, {'detail': 'Unauthorized'})
        if '/translate/status' in self.path:
            return self._send(200, {'status': 'idle'})
        return self._send(404, {'detail': 'Not found'})

    do_POST = do_GET


class PageWatch:
    IGNORED_CONSOLE = (
        'Failed to load resource',
        'googletagmanager',
        'fonts.g',
        'status of 404',
    )

    def __init__(self, page):
        self.errors = []
        self.http_errors = []
        page.on('pageerror', lambda e: self.errors.append(f'pageerror: {e}'))
        page.on('console', self._on_console)
        page.on('response', self._on_response)

    def _on_console(self, msg):
        if msg.type == 'error' and not any(s in msg.text for s in self.IGNORED_CONSOLE):
            self.errors.append(f'console: {msg.text[:300]}')

    def _on_response(self, resp):
        if resp.status >= 400 and '/api/' in resp.url:
            has_auth = 'authorization' in {k.lower() for k in resp.request.headers.keys()}
            self.http_errors.append(f'{resp.request.method} {resp.url} (auth={has_auth}) -> {resp.status}')


def shot(page, name):
    try:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(OUT_DIR / f'{name}.png'), full_page=False)
    except Exception:
        pass


def pace(budget=75):
    now = time.time()
    recent = sum(1 for t in API_TIMES if now - t < 60)
    waited = 0
    while recent >= budget and waited < 65:
        time.sleep(1)
        waited += 1
        now = time.time()
        recent = sum(1 for t in API_TIMES if now - t < 60)


def new_context(browser, base, storage=None, viewport=None):
    ctx = browser.new_context(
        base_url=base,
        service_workers='block',
        viewport=viewport or {'width': 1280, 'height': 820},
        locale='vi-VN',
    )
    ctx.on('request', lambda r: API_TIMES.append(time.time()) if '/api/' in r.url and r.url.startswith(base) else None)

    def block_external(route):
        if route.request.url.startswith(base):
            return route.continue_()
        ctype = 'text/css' if 'fonts' in route.request.url else 'text/plain'
        return route.fulfill(status=200, body='', content_type=ctype)

    ctx.route('**/*', block_external)
    if storage:
        js = ''.join(f'localStorage.setItem({json.dumps(k)}, {json.dumps(v)});' for k, v in storage.items())
        ctx.add_init_script(
            f"try{{ if(!sessionStorage.getItem('__e2e_seeded')){{ {js} sessionStorage.setItem('__e2e_seeded','1') }} }}catch(e){{}}"
        )
    return ctx


def run_scenarios(base, persist):
    only = {s.strip() for s in os.environ.get('E2E_ONLY', '').split(',') if s.strip()}

    def check(label, fn):
        num = label.split('.', 1)[0].strip()
        if only and num not in only:
            return
        pace()
        try:
            fn()
        except Exception as exc:
            record(label, False, f'{type(exc).__name__}: {exc}')
            traceback.print_exc()

    with sync_playwright() as p:
        opts = {'headless': True}
        if os.getenv('HACDAO_BROWSER_PATH'):
            opts['executable_path'] = os.environ['HACDAO_BROWSER_PATH']
        browser = p.chromium.launch(**opts)
        try:
            # ── 1. Phase 1: Kho EPUB lọc nâng cao 0-D1 ───────────────────────
            def s1_epub_catalog():
                c = new_context(browser, base)
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto('/epub', wait_until='networkidle')
                    pg.get_by_text('Linh Võ Chí Tôn').first.wait_for(timeout=12000)
                    pg.get_by_role('button', name=re.compile('^Lọc')).first.click()
                    pg.get_by_role('button', name='500+ chương', exact=True).click()
                    pg.get_by_role('button', name=re.compile('vô địch')).first.click()
                    pg.wait_for_function("() => location.search.includes('min_chapters=500') && location.search.includes('tag=')", timeout=8000)
                    pg.get_by_text('Linh Võ Chí Tôn').first.wait_for(timeout=8000)
                    pg.get_by_text('Kiếm Đạo Độc Tôn').first.wait_for(timeout=8000)
                    expect(pg.get_by_text('Đô Thị Trọng Sinh').count() == 0, 'Truyện 150c không được xuất hiện khi lọc 500+')
                    pg.get_by_role('button', name='Dạng danh sách').click()
                    pg.locator('button[aria-label="Dạng danh sách"][aria-pressed="true"]').wait_for(timeout=5000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('1. Phase 1 — Kho EPUB lọc nâng cao 0-D1 & Grid/List', True)
                except Exception:
                    shot(pg, 's1_epub_catalog')
                    raise
                finally:
                    c.close()

            check('1. Phase 1 — Kho EPUB lọc nâng cao 0-D1 & Grid/List', s1_epub_catalog)

            # ── 2. Phase 1: NovelPage + lọc bẩn thể loại + AuthorPage + Đề xuất ──
            def s2_discovery_author_recommend():
                hist = json.dumps([
                    {'slug': SLUG_MAIN, 'title': 'Linh Võ Chí Tôn', 'chapter': 15, 'at': int(time.time() * 1000)},
                ], ensure_ascii=False)
                c = new_context(browser, base, storage={'reading_history_v2': hist})
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}', wait_until='networkidle')
                    pg.get_by_role('heading', name='Linh Võ Chí Tôn').wait_for(timeout=12000)
                    # Lọc bẩn thể loại: giữ Tiên hiệp, bỏ Hoàn thành / Không rõ ở chip thể loại
                    genre_links = pg.locator('a[href^="/epub?genre="]').all_inner_texts()
                    expect('Tiên hiệp' in genre_links, f'Thiếu chip Tiên hiệp: {genre_links}')
                    expect('Hoàn thành' not in genre_links and 'Không rõ' not in genre_links, f'Còn thể loại rác: {genre_links}')
                    # Top Tuần badge
                    pg.get_by_text(re.compile(r'Top 1 Tuần')).first.wait_for(timeout=10000)
                    # Cuộn xuống kích hoạt LazyMount cho Cùng tác giả & Truyện tương tự
                    pg.evaluate('window.scrollTo(0, document.body.scrollHeight)')
                    pg.get_by_text('Cùng tác giả').first.wait_for(timeout=10000)
                    pg.get_by_text('Kiếm Đạo Độc Tôn').first.wait_for(timeout=10000)
                    # Click sang Trang Tác giả
                    pg.evaluate('window.scrollTo(0, 0)')
                    pg.locator('a[href^="/tac-gia/"]').first.click()
                    pg.wait_for_url('**/tac-gia/**', timeout=10000)
                    pg.get_by_text(AUTHOR_MAIN).first.wait_for(timeout=10000)
                    pg.get_by_text('Linh Võ Chí Tôn').first.wait_for(timeout=8000)
                    pg.get_by_text('Kiếm Đạo Độc Tôn').first.wait_for(timeout=8000)
                    # Về Trang chủ kiểm tra "Gợi Ý Cho Bạn" (0-D1 từ lịch sử đọc)
                    pg.goto('/', wait_until='networkidle')
                    pg.get_by_text('Gợi Ý Cho Bạn').first.wait_for(timeout=12000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('2. Phase 1 — NovelPage, lọc thể loại, AuthorPage & Đề xuất', True)
                except Exception:
                    shot(pg, 's2_discovery')
                    raise
                finally:
                    c.close()

            check('2. Phase 1 — NovelPage, lọc thể loại, AuthorPage & Đề xuất', s2_discovery_author_recommend)

            # ── 3. Phase 2: Reader Drawer mục lục trượt ──────────────────────
            def s3_reader_drawer():
                c = new_context(browser, base)
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}/read/1', wait_until='networkidle')
                    pg.get_by_text('Chương 1: Hồi thứ 1').first.wait_for(timeout=12000)
                    pg.locator('button[aria-label*="bấm để mở mục lục"]').first.click()
                    search = pg.get_by_label('Tìm chương trong mục lục')
                    search.wait_for(timeout=8000)
                    # Đảo thứ tự
                    pg.locator('button[aria-label*="Đang xếp"]').click()
                    search.fill('Hồi thứ 2')
                    pg.locator('.reader-toc-drawer__item', has_text='Chương 2').first.click()
                    pg.wait_for_url(f'**/novel/{SLUG_MAIN}/read/2', timeout=10000)
                    pg.get_by_text('Chương 2: Hồi thứ 2').first.wait_for(timeout=10000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('3. Phase 2 — Reader Drawer mục lục trượt (tìm, đảo, nhảy)', True)
                except Exception:
                    shot(pg, 's3_reader_drawer')
                    raise
                finally:
                    c.close()

            check('3. Phase 2 — Reader Drawer mục lục trượt (tìm, đảo, nhảy)', s3_reader_drawer)

            # ── 4. Phase 2: Reader WCAG 2.1 + Cuộn vô hạn ────────────────────
            def s4_reader_wcag_infinite():
                c = new_context(browser, base)
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}/read/1', wait_until='networkidle')
                    pg.get_by_text('Chương 1: Hồi thứ 1').first.wait_for(timeout=12000)
                    pg.get_by_role('button', name='Cài đặt giao diện đọc').first.click()
                    # Chọn chủ đề Tuỳ chỉnh → kiểm tra WCAG khoá màu tương phản thấp
                    pg.get_by_role('button', name='Chủ đề Tuỳ chỉnh').click()
                    pg.locator('button[aria-label="Màu nền Đêm xanh"]').click()
                    disabled_fg = pg.locator('button[aria-label*="tương phản quá thấp"][disabled]')
                    expect(disabled_fg.count() >= 1, 'Phải khoá ít nhất 1 màu chữ tương phản < 4.5:1 trên nền Đêm xanh')
                    pg.locator('button[aria-label="Màu chữ Xám sáng"]').click()
                    # Bật đọc liền mạch (cuộn vô hạn)
                    inf_cb = pg.get_by_label(re.compile('Đọc liền mạch'))
                    if not inf_cb.is_checked():
                        inf_cb.check()
                    pg.get_by_role('button', name='Đóng tuỳ chỉnh').click()
                    # Cuộn xuống cuối Chương 1 → tự động nối Chương 2 inline & đổi URL
                    pg.evaluate('window.scrollTo(0, document.body.scrollHeight)')
                    pg.get_by_text('Chương 2: Hồi thứ 2').first.wait_for(timeout=12000)
                    pg.wait_for_function(f"() => location.pathname.endsWith('/novel/{SLUG_MAIN}/read/2')", timeout=10000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('4. Phase 2 — Reader WCAG 2.1 & Cuộn vô hạn (replaceState)', True)
                except Exception:
                    shot(pg, 's4_reader_wcag_infinite')
                    raise
                finally:
                    c.close()

            check('4. Phase 2 — Reader WCAG 2.1 & Cuộn vô hạn (replaceState)', s4_reader_wcag_infinite)

            # ── 5. Phase 2: Quick Toolbar, Đổi bản đọc & Sửa Name (Copy/Translate) ──
            def s5_quickbar_edition_glossary():
                c = new_context(browser, base)
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}/read/1', wait_until='networkidle')
                    pg.get_by_text('Chương 1: Hồi thứ 1').first.wait_for(timeout=12000)
                    # Bật double-tap sửa Name rồi double-click từ "Hạ Thần" trên bản gốc để kiểm tra Copy Hán / Google Dịch
                    pg.get_by_role('button', name='Cài đặt giao diện đọc').first.click()
                    dt_cb = pg.get_by_label(re.compile('Chạm đúp|Nhấp đúp|Double'))
                    if not dt_cb.is_checked():
                        dt_cb.check()
                    pg.get_by_role('button', name='Đóng tuỳ chỉnh').click()
                    pg.evaluate("""() => {
                        const p = document.querySelector('.reader-content p');
                        if (!p) return;
                        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
                        let node;
                        while ((node = walker.nextNode())) {
                            const idx = node.textContent.indexOf('Hạ Thần');
                            if (idx >= 0) {
                                const range = document.createRange();
                                range.setStart(node, idx);
                                range.setEnd(node, idx + 'Hạ Thần'.length);
                                const sel = window.getSelection();
                                sel.removeAllRanges();
                                sel.addRange(range);
                                p.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
                                break;
                            }
                        }
                    }""")
                    pg.get_by_role('dialog').first.wait_for(timeout=8000)
                    pg.locator('button[title="Sao chép chữ Hán"]').first.wait_for(timeout=8000)
                    pg.locator('a[href*="translate.google.com"]').first.wait_for(timeout=8000)
                    pg.keyboard.press('Escape')
                    pg.evaluate('window.getSelection()?.removeAllRanges?.()')
                    # Tap giữa khung nội dung để mở Thanh công cụ đọc nhanh & đổi bản dịch phụ
                    content = pg.locator('.reader-content').first
                    box = content.bounding_box()
                    expect(box is not None, 'Không tìm thấy .reader-content')
                    pg.mouse.click(box['x'] + box['width'] / 2, box['y'] + 120)
                    quickbar = pg.get_by_role('toolbar', name='Thanh công cụ đọc nhanh')
                    quickbar.wait_for(timeout=8000)
                    ed_select = pg.get_by_label('Đổi bản dịch')
                    ed_select.wait_for(timeout=8000)
                    ed_select.select_option(EDITION_CODE)
                    pg.wait_for_url(f'**?ban={EDITION_CODE}', timeout=10000)
                    pg.get_by_text('Bản Nhóm E2E').first.wait_for(timeout=10000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('5. Phase 2 — Tap giữa QuickBar, Đổi bản dịch & Sửa Name', True)
                except Exception:
                    shot(pg, 's5_quickbar_edition')
                    raise
                finally:
                    c.close()

            check('5. Phase 2 — Tap giữa QuickBar, Đổi bản dịch & Sửa Name', s5_quickbar_edition_glossary)

            # ── 6. Phase 2: EpubReader (iframe + TTS + WCAG) ─────────────────
            def s6_epub_reader():
                c = new_context(browser, base)
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}/epub-reader', wait_until='networkidle')
                    pg.locator('.epub-stream-body, iframe').first.wait_for(timeout=15000)
                    # Kiểm tra nút Nghe TTS và Cài đặt giao diện có WCAG
                    pg.get_by_role('button', name=re.compile('Nghe trang này|Tạm dừng nghe')).first.wait_for(timeout=8000)
                    pg.get_by_role('button', name='Cài đặt giao diện').click()
                    pg.get_by_role('dialog', name='Tùy chỉnh').wait_for(timeout=8000)
                    pg.get_by_role('button', name=re.compile('Tuỳ chỉnh|Tùy chỉnh')).first.wait_for(timeout=8000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('6. Phase 2 — EpubReader (EPUB iframe, TTS & WCAG)', True)
                except Exception:
                    shot(pg, 's6_epub_reader')
                    raise
                finally:
                    c.close()

            check('6. Phase 2 — EpubReader (EPUB iframe, TTS & WCAG)', s6_epub_reader)

            # ── 7. Phase 3: Bình luận v2 (cấp truyện, reply, like, report) & Cảnh giới ──
            def s7_comments_v2_and_realm():
                hist = json.dumps([
                    {'slug': SLUG_MAIN, 'title': 'Linh Võ Chí Tôn', 'chapter': 60, 'at': int(time.time() * 1000)},
                ], ensure_ascii=False)
                # User 1 đăng bình luận cấp truyện, like, reply & xem Cảnh giới
                c1 = new_context(browser, base, storage={
                    'userToken': USER1_TOKEN,
                    'userInfo': json.dumps(USER1_INFO, ensure_ascii=False),
                    'reading_history_v2': hist,
                })
                p1 = c1.new_page()
                w1 = PageWatch(p1)
                try:
                    p1.goto(f'/novel/{SLUG_MAIN}', wait_until='networkidle')
                    p1.get_by_role('heading', name='Linh Võ Chí Tôn').wait_for(timeout=12000)
                    p1.evaluate('window.scrollTo(0, document.body.scrollHeight)')
                    box = p1.get_by_label('Nội dung bình luận')
                    box.wait_for(timeout=10000)
                    box.fill('Truyện này quá hay, tình tiết cuốn hút ngay từ đầu!')
                    p1.get_by_role('button', name='Gửi bình luận').click()
                    p1.get_by_text('Truyện này quá hay, tình tiết cuốn hút ngay từ đầu!').first.wait_for(timeout=10000)
                    # Like lạc quan
                    like_btn = p1.locator('.comment-item__actions button.comment-action-btn', has_text='Thích').first
                    like_btn.click()
                    p1.locator('.comment-item__actions button.comment-action-btn.is-active', has_text='1').first.wait_for(timeout=8000)
                    # Trả lời 1 cấp
                    p1.locator('.comment-item__actions button.comment-action-btn', has_text='Trả lời').first.click()
                    reply_box = p1.locator('.comment-reply-form textarea').first
                    reply_box.wait_for(timeout=6000)
                    reply_box.fill('Đồng quan điểm với đạo hữu!')
                    p1.locator('.comment-reply-form button[type="submit"]').first.click()
                    p1.get_by_text('Đồng quan điểm với đạo hữu!').first.wait_for(timeout=10000)
                    # Kiểm tra Cảnh giới trên /account
                    p1.goto('/account', wait_until='networkidle')
                    p1.get_by_text('Cảnh giới đọc truyện:').first.wait_for(timeout=10000)
                    p1.get_by_text(re.compile(r'chương đã đọc')).first.wait_for(timeout=8000)
                    expect(not w1.errors, 'Lỗi JS User 1: ' + ' | '.join(w1.errors))
                except Exception:
                    shot(p1, 's7_user1')
                    raise
                finally:
                    c1.close()

                # User 2 báo cáo bình luận của User 1 (để kịch bản 12 Admin duyệt)
                c2 = new_context(browser, base, storage={
                    'userToken': USER2_TOKEN,
                    'userInfo': json.dumps(USER2_INFO, ensure_ascii=False),
                })
                p2 = c2.new_page()
                w2 = PageWatch(p2)
                try:
                    p2.goto(f'/novel/{SLUG_MAIN}', wait_until='networkidle')
                    p2.evaluate('window.scrollTo(0, document.body.scrollHeight)')
                    p2.get_by_text('Truyện này quá hay, tình tiết cuốn hút ngay từ đầu!').first.wait_for(timeout=10000)
                    p2.once('dialog', lambda d: d.accept('Spam kiểm thử E2E'))
                    p2.locator('.comment-item__actions button.comment-action-btn', has_text='Báo cáo').first.click()
                    p2.wait_for_timeout(1200)
                    rep = d1_query(persist, "SELECT id, reason, status FROM comment_reports WHERE status = 'pending'")
                    expect(len(rep) >= 1, f'Không thấy bản ghi comment_reports trong D1: {rep}')
                    expect(not w2.errors, 'Lỗi JS User 2: ' + ' | '.join(w2.errors))
                    record('7. Phase 3 — Bình luận v2 (reply/like/report) & Cảnh giới', True, f'(reports={len(rep)})')
                except Exception:
                    shot(p2, 's7_user2')
                    raise
                finally:
                    c2.close()

            check('7. Phase 3 — Bình luận v2 (reply/like/report) & Cảnh giới', s7_comments_v2_and_realm)

            # ── 8. Phase 3: Truyện chờ dịch (/cho-dich) & Vote ──────────────
            def s8_waiting_queue():
                # Kiểm tra API public KHÔNG lộ PII (email người yêu cầu)
                st, _, body = http_get(f'{base}/api/novel-requests/public?sort=votes')
                expect(st == 200, f'/api/novel-requests/public status={st}')
                raw_text = body.decode('utf-8', errors='replace')
                expect('u2@example.com' not in raw_text, 'Lộ email người dùng trên API công khai!')

                c = new_context(browser, base, storage={
                    'userToken': USER1_TOKEN,
                    'userInfo': json.dumps(USER1_INFO, ensure_ascii=False),
                })
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto('/cho-dich', wait_until='networkidle')
                    pg.get_by_text('Thế Giới Hoàn Mỹ Ngoại Truyện').first.wait_for(timeout=12000)
                    vote_btn = pg.locator('button', has_text=re.compile(r'Bình chọn|Vote|3')).first
                    vote_btn.click()
                    pg.wait_for_timeout(1200)
                    rows = d1_query(persist, 'SELECT vote_count FROM novel_requests WHERE id = 1')
                    expect(rows and rows[0]['vote_count'] == 4, f'vote_count kỳ vọng 4, nhận {rows}')
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('8. Phase 3 — Truyện chờ dịch (/cho-dich) & Vote (no PII)', True, '(votes 3→4)')
                except Exception:
                    shot(pg, 's8_waiting_queue')
                    raise
                finally:
                    c.close()

            check('8. Phase 3 — Truyện chờ dịch (/cho-dich) & Vote (no PII)', s8_waiting_queue)

            # ── 9. Phase 4: SEO (robots.txt, R2 Sitemap Index) & 404 riêng ──
            def s9_seo_and_404():
                st, _, rb = http_get(f'{base}/robots.txt')
                expect(st == 200, f'robots.txt status={st}')
                rtxt = rb.decode('utf-8')
                for token in ('GPTBot', 'ClaudeBot', 'CCBot', 'Bytespider', 'Amazonbot', 'Disallow: /library', 'Disallow: /lich-su'):
                    expect(token in rtxt, f'Thiếu "{token}" trong robots.txt')

                st, _, sb = http_get(f'{base}/sitemap.xml')
                expect(st == 200, f'sitemap.xml status={st}')
                sxml = sb.decode('utf-8')
                expect('<sitemapindex' in sxml and '/sitemaps/static.xml' in sxml and '/sitemaps/novels-0.xml' in sxml,
                       f'sitemap.xml không đúng Sitemap Index R2: {sxml[:300]}')

                st, _, sh = http_get(f'{base}/sitemaps/novels-0.xml')
                expect(st == 200 and SLUG_MAIN in sh.decode('utf-8'), f'shard novels-0.xml thiếu {SLUG_MAIN}')

                c = new_context(browser, base)
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto('/duong-dan-khong-ton-tai-404', wait_until='networkidle')
                    pg.get_by_text('404').first.wait_for(timeout=8000)
                    pg.get_by_label('Tìm tên truyện hoặc tác giả').wait_for(timeout=8000)
                    expect('/duong-dan-khong-ton-tai-404' in pg.url, f'Trang 404 bị redirect ngoài ý muốn: {pg.url}')
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('9. Phase 4 — robots.txt, Sitemap Index R2 & Trang 404', True)
                except Exception:
                    shot(pg, 's9_seo_404')
                    raise
                finally:
                    c.close()

            check('9. Phase 4 — robots.txt, Sitemap Index R2 & Trang 404', s9_seo_and_404)

            # ── 10. Phase 4: Rate-limit tải EPUB (429) ───────────────────────
            def s10_epub_ratelimit():
                statuses = []
                for _ in range(12):
                    st, _, _ = http_get(f'{base}/api/novels/{SLUG_MAIN}/epub')
                    statuses.append(st)
                    if st == 429:
                        break
                expect(200 in statuses and 429 in statuses, f'Kỳ vọng gặp 200 rồi 429, nhận: {statuses}')
                record('10. Phase 4 — Rate-limit tải EPUB (429)', True, f'({statuses})')

            check('10. Phase 4 — Rate-limit tải EPUB (429)', s10_epub_ratelimit)

            # ── 11. Phase 4: Admin Takedown / Restore ────────────────────────
            def s11_admin_takedown():
                c = new_context(browser, base, storage={'authToken': ADMIN_TOKEN, 'userRole': 'admin'})
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto(f'/admin/novels/{SLUG_TAKEDOWN}', wait_until='networkidle')
                    pg.get_by_text('Đang xuất bản công khai').first.wait_for(timeout=12000)
                    pg.get_by_label('Lý do gỡ truyện').fill('DMCA kiểm thử E2E')
                    pg.once('dialog', lambda d: d.accept())
                    pg.get_by_role('button', name=re.compile('Gỡ truyện')).click()
                    pg.get_by_text('Đã gỡ (Takedown — ẩn với khách)').first.wait_for(timeout=10000)
                    st, _, _ = http_get(f'{base}/api/novels/{SLUG_TAKEDOWN}')
                    expect(st == 404, f'Sau takedown, khách gọi API phải nhận 404, nhận {st}')
                    pg.once('dialog', lambda d: d.accept())
                    pg.get_by_role('button', name=re.compile('Khôi phục xuất bản')).click()
                    pg.get_by_text('Đang xuất bản công khai').first.wait_for(timeout=10000)
                    st2, _, _ = http_get(f'{base}/api/novels/{SLUG_TAKEDOWN}')
                    expect(st2 == 200, f'Sau restore, khách gọi API phải nhận 200, nhận {st2}')
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors) + ' | HTTP: ' + ', '.join(w.http_errors))
                    record('11. Phase 4 — Admin Gỡ truyện (Takedown) & Khôi phục', True)
                except Exception:
                    shot(pg, 's11_admin_takedown')
                    raise
                finally:
                    c.close()

            check('11. Phase 4 — Admin Gỡ truyện (Takedown) & Khôi phục', s11_admin_takedown)

            # ── 12. Phase 4: Admin Báo cáo bình luận & Nhất quán Name (QA) ──
            def s12_admin_moderation_qa():
                c = new_context(browser, base, storage={'authToken': ADMIN_TOKEN, 'userRole': 'admin'})
                pg = c.new_page()
                w = PageWatch(pg)
                try:
                    pg.goto('/admin/glossary-suggestions', wait_until='networkidle')
                    pg.get_by_role('button', name=re.compile('Báo cáo bình luận')).click()
                    pg.get_by_text('Spam kiểm thử E2E').first.wait_for(timeout=10000)
                    pg.get_by_role('button', name=re.compile('Ẩn bình luận')).first.click()
                    pg.get_by_text('Đã ẩn bình luận và đóng báo cáo.').first.wait_for(timeout=10000)
                    hidden_rows = d1_query(persist, 'SELECT hidden FROM comments WHERE hidden = 1')
                    expect(len(hidden_rows) >= 1, f'D1 comments chưa đặt hidden=1: {hidden_rows}')

                    # Chuyển sang tab Nhất quán Name (QA) và dán JSON mẫu
                    pg.get_by_role('button', name=re.compile('Nhất quán Name')).click()
                    ta = pg.locator('textarea[placeholder*="name_consistency.py"]')
                    ta.wait_for(timeout=8000)
                    sample_qa = json.dumps({
                        'novel': SLUG_MAIN,
                        'chapters_scanned': 3,
                        'issues': [
                            {'term': 'Hạ Thần', 'variants': ['Hạ Thần', 'Hạ Chân'], 'chapters': [1, 2]},
                        ],
                    }, ensure_ascii=False)
                    ta.fill(sample_qa)
                    pg.get_by_text('Hạ Chân').first.wait_for(timeout=8000)
                    expect(not w.errors, 'Lỗi JS: ' + ' | '.join(w.errors))
                    record('12. Phase 4 — Admin Báo cáo bình luận & QA Nhất quán Name', True)
                except Exception:
                    shot(pg, 's12_admin_moderation')
                    raise
                finally:
                    c.close()

            check('12. Phase 4 — Admin Báo cáo bình luận & QA Nhất quán Name', s12_admin_moderation_qa)
        finally:
            browser.close()


def main():
    if not (HD_DIR / 'node_modules/.bin/wrangler').exists():
        sys.exit(f'Thiếu {HD_DIR}/node_modules — hãy chạy `npm ci` trước.')
    if not (HD_DIR / 'frontend/dist/index.html').exists():
        print('Chưa có frontend/dist — đang build frontend...', flush=True)
        run(['npm', 'run', 'build', '--prefix', 'frontend'])

    persist = Path(tempfile.mkdtemp(prefix='e2e-web-persist-'))
    port, bport = free_port(), free_port()
    base = f'http://127.0.0.1:{port}'
    backend = ThreadingHTTPServer(('127.0.0.1', bport), FakeBackend)
    threading.Thread(target=backend.serve_forever, daemon=True).start()
    log_path = persist.parent / f'{persist.name}-wrangler.log'
    log = open(log_path, 'w')
    proc = None
    try:
        print('Đang seed D1/R2 local (schema + catalog snapshot + EPUB)...', flush=True)
        seed(persist)
        proc = subprocess.Popen(
            [
                'npx', 'wrangler', 'dev', '--local', '--ip', '127.0.0.1', '--port', str(port),
                '--persist-to', str(persist),
                '--var', 'VIEW_TOKEN_SECRET:e2e-view-token-secret-0123456789',
                '--var', f'BACKEND_URL:http://127.0.0.1:{bport}',
                '--show-interactive-dev-session=false',
            ],
            cwd=HD_DIR, env=ENV, stdout=log, stderr=subprocess.STDOUT,
        )
        for _ in range(240):
            try:
                st, _, _ = http_get(base + '/api/server-info', timeout=1)
                if st == 200:
                    break
            except OSError:
                if proc.poll() is not None:
                    raise RuntimeError('wrangler dev thoát sớm — xem log: ' + str(log_path))
                time.sleep(0.5)
        else:
            raise RuntimeError('wrangler dev không khởi động kịp — xem log: ' + str(log_path))

        print(f'wrangler dev sẵn sàng tại {base} (FakeBackend: {bport})', flush=True)
        run_scenarios(base, persist)
    finally:
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                proc.kill()
        backend.shutdown()
        log.close()
        if not os.environ.get('E2E_KEEP'):
            shutil.rmtree(persist, ignore_errors=True)
        else:
            print('Giữ thư mục persist:', persist, 'log:', log_path)

    print('\n==== KẾT QUẢ AUTOMATION E2E (4 PHASES) ====')
    for item, status, detail in RESULTS:
        print(f'{status:4}  {item}  {detail}')
    fails = sum(1 for r in RESULTS if r[1] == 'FAIL')
    print(f'{len(RESULTS) - fails}/{len(RESULTS)} PASS')
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
