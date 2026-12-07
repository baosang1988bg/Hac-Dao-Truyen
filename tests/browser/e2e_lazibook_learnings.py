"""Kiểm thử E2E trình duyệt thật cho gói nâng cấp học từ LaziBook (REA analysis).

Khởi chạy `wrangler dev --local` với D1/R2 cục bộ tạm (KHÔNG chạm production),
dùng Playwright Chromium headless kiểm chứng 5 kịch bản:
  1. HomePage: cờ `.js`, font đọc tách lười chưa tải ở trang chủ, kệ "Tinh Chọn Hôm Nay" (khách mới)
  2. SEO Progressive SSR: raw HTML `/novel/:slug` có `<article class="hd-ssr">` trong `#root`,
     trình duyệt có JS không bị lộ `.hd-ssr`
  3. Reader Lật trang 2 cột (Paginated Book Spread): tải font đọc lười `#hd-reader-fonts-css`,
     chuyển sang "Lật trang sách" → 2 cột + gáy sách + folio + lật trang bằng phím ArrowRight +
     phụ đề chữ Hán `data-noread="1"` + bảo vệ copy mềm chèn nguồn + nút Back đóng Drawer mục lục
  4. EpubReader HTTP Range 206 Streaming: mở EPUB nhiều chương từ R2 chỉ qua HTTP 206,
     render trực tiếp `.epub-stream-body`, chuyển chương mượt
  5. Kho Truyện (`/epub`): lọc thu hẹp thông minh ("Thu hẹp thêm:") từ R2 Catalog Snapshot

Chạy từ thư mục gốc repo:
  .venv/bin/python tests/browser/e2e_lazibook_learnings.py
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request
from pathlib import Path

from ebooklib import epub
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = Path(os.environ.get('E2E_OUT', str(Path(tempfile.gettempdir()) / 'hacdao-e2e-lazibook')))
SLUG_MAIN = 'e2e-kiem-lai'
SLUG_TWO = 'e2e-muc-than'
SLUG_THREE = 'e2e-tien-nghich'

ENV = dict(
    os.environ,
    WRANGLER_SEND_METRICS='false',
    CI='1',
    NO_PROXY='127.0.0.1,localhost',
    no_proxy='127.0.0.1,localhost',
)
for _k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
    ENV.pop(_k, None)

NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
RESULTS = []


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def run_cmd(cmd, **kw):
    return subprocess.run(cmd, cwd=str(ROOT), env=ENV, check=True, capture_output=True, text=True, **kw)


def build_sample_epub(dest: Path):
    book = epub.EpubBook()
    book.set_identifier('e2e-kiem-lai-id')
    book.set_title('Kiếm Lai E2E')
    book.set_language('vi')
    book.add_author('Phong Hỏa E2E')

    c1 = epub.EpubHtml(title='Chương 1: Kinh trập', file_name='ch1.xhtml', lang='vi')
    c1.content = (
        '<html><body><h1>Chương 1: Kinh trập</h1>'
        '<p>Mồng hai tháng hai, rồng ngẩng đầu. Hoàng hôn trong ngõ Nê Bình yên tĩnh.</p>'
        '<p>Trần Bình An cầm cành đào bước ra bậc thềm ngắm sao trời.</p>'
        '</body></html>'
    )
    c2 = epub.EpubHtml(title='Chương 2: Mở cửa', file_name='ch2.xhtml', lang='vi')
    c2.content = (
        '<html><body><h1>Chương 2: Mở cửa</h1>'
        '<p>Gió xuân thổi qua trấn nhỏ Ly Châu động thiên, lò nung quan lò đã tắt lửa.</p>'
        '</body></html>'
    )
    book.add_item(c1)
    book.add_item(c2)
    book.toc = (c1, c2)
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    book.spine = [c1, c2]
    epub.write_epub(str(dest), book, {})


def seed_local_state(persist_dir: Path, tmp_dir: Path):
    wrangler = ['npx', 'wrangler']
    # 1. Schema D1
    run_cmd([*wrangler, 'd1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist_dir), '--file', 'schema.sql'])

    sql_path = tmp_dir / 'seed.sql'
    sql_path.write_text(f"""
INSERT INTO novels (slug, title, original_title, author, genre, tags, status, total_chapters, chapter_count, views, has_epub, published, synopsis, rating_sum, rating_count, updated_at)
VALUES
  ('{SLUG_MAIN}', 'Kiếm Lai E2E', '剑来', 'Phong Hỏa E2E', 'Tiên Hiệp, Kiếm Hiệp', 'Kiếm Đạo, Nhân Sinh', 'ongoing', 1200, 120, 9500, 1, 1, 'Thiên địa mênh mông, Trần Bình An chỉ với một kiếm khai thiên lập địa.', 24, 5, '2026-12-06 10:00:00'),
  ('{SLUG_TWO}', 'Mục Thần Ký E2E', '牧神记', 'Trạch Trư E2E', 'Tiên Hiệp, Huyền Huyễn', 'Kiếm Đạo, Hệ Thống', 'completed', 1800, 1800, 8200, 1, 1, 'Tàn Lão Thôn và thiếu niên Tần Mục bước ra Đại Khư.', 19, 4, '2026-12-05 10:00:00'),
  ('{SLUG_THREE}', 'Tiên Nghịch E2E', '仙逆', 'Nhĩ Căn E2E', 'Tiên Hiệp', 'Cổ Điển', 'completed', 2000, 2000, 7100, 0, 1, 'Vương Lâm nghịch thiên tu tiên.', 15, 3, '2026-12-04 10:00:00');

INSERT INTO chapters (novel_slug, chapter_number, filename, title, r2_key, created_at)
VALUES
  ('{SLUG_MAIN}', 1, '0001_VI.md', 'Chương 1: Kinh trập', '{SLUG_MAIN}/chapters/0001_VI.md', '2026-12-06 10:00:00'),
  ('{SLUG_MAIN}', 2, '0002_VI.md', 'Chương 2: Mở cửa', '{SLUG_MAIN}/chapters/0002_VI.md', '2026-12-06 10:05:00');
""", encoding='utf-8')
    run_cmd([*wrangler, 'd1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist_dir), '--file', str(sql_path)])

    # 2. Seed R2: chapters + EPUB + catalog snapshot
    ch1_file = tmp_dir / 'ch1.md'
    long_para = (
        'Mồng hai tháng hai, rồng ngẩng đầu. Hoàng hôn, trong ngõ Nê Bình yên tĩnh của trấn nhỏ, '
        'có một thiếu niên gầy ốm tên Trần Bình An, một tay cầm ngọn nến, một tay cầm cành đào '
        'soi khắp xà nhà, vách tường, giường gỗ để đuổi rắn rết. '
    ) * 4
    ch1_body = '# Chương 1: Kinh trập\n\n惊蛰\n\n' + '\n\n'.join([f'{long_para} (Đoạn {i})' for i in range(1, 26)])
    ch1_file.write_text(ch1_body, encoding='utf-8')

    ch2_file = tmp_dir / 'ch2.md'
    ch2_file.write_text('# Chương 2: Mở cửa\n\nGió xuân thổi qua trấn nhỏ Ly Châu.\n', encoding='utf-8')

    epub_file = tmp_dir / 'book.epub'
    build_sample_epub(epub_file)

    manifest_file = tmp_dir / 'manifest.json'
    index_file = tmp_dir / 'index.json'
    version = 'e2e1a2b3c4d50001'
    manifest_file.write_text(json.dumps({
        'v': 1,
        'version': version,
        'index_key': f'catalog/index-{version}.json',
        'generated_at': '2026-12-06T00:00:00Z',
        'counts': {'all|0': 3, 'all|1': 2, 'ongoing|0': 1, 'ongoing|1': 1, 'completed|0': 2, 'completed|1': 1},
        'stats': {'total_novels': 3, 'total_chapters': 3920, 'total_glossary': 0, 'translated_chapters': 3920, 'translated_novels': 3},
        'genres_raw': ['Tiên Hiệp', 'Kiếm Hiệp', 'Huyền Huyễn'],
    }), encoding='utf-8')
    index_file.write_text(json.dumps({
        'v': 1,
        'version': version,
        'fields': ['slug', 'title', 'original_title', 'author', 'genre', 'status', 'total_chapters', 'chapter_count', 'views', 'updated_at', 'has_epub', 'rating', 'rating_count', 'cover_url', 'tags'],
        'rows': [
            [SLUG_MAIN, 'Kiếm Lai E2E', '剑来', 'Phong Hỏa E2E', 'Tiên Hiệp, Kiếm Hiệp', 'ongoing', 1200, 120, 9500, 1796547600, 1, 4.8, 5, '', 'Kiếm Đạo, Nhân Sinh'],
            [SLUG_TWO, 'Mục Thần Ký E2E', '牧神记', 'Trạch Trư E2E', 'Tiên Hiệp, Huyền Huyễn', 'completed', 1800, 1800, 8200, 1796461200, 1, 4.75, 4, '', 'Kiếm Đạo, Hệ Thống'],
            [SLUG_THREE, 'Tiên Nghịch E2E', '仙逆', 'Nhĩ Căn E2E', 'Tiên Hiệp', 'completed', 2000, 2000, 7100, 1796374800, 0, 5.0, 3, '', 'Cổ Điển'],
        ],
    }), encoding='utf-8')

    uploads = [
        (f'{SLUG_MAIN}/chapters/0001_VI.md', ch1_file),
        (f'{SLUG_MAIN}/chapters/0002_VI.md', ch2_file),
        (f'{SLUG_MAIN}/book.epub', epub_file),
        ('catalog/manifest.json', manifest_file),
        (f'catalog/index-{version}.json', index_file),
    ]
    for key, path in uploads:
        run_cmd([*wrangler, 'r2', 'object', 'put', f'hacdao-chapters/{key}', '--local', '--persist-to', str(persist_dir), '--file', str(path)])


def wait_http(url, timeout=45):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with NO_PROXY_OPENER.open(url, timeout=2) as r:
                if r.status < 500:
                    return
        except Exception:
            pass
        time.sleep(0.4)
    raise RuntimeError(f'Server không sẵn sàng sau {timeout}s: {url}')


def expect(cond, msg):
    if not cond:
        raise AssertionError(msg)


def run_all():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix='hacdao-e2e-lazi-'))
    persist_dir = tmp_dir / 'wrangler-state'
    port = free_port()
    base = f'http://127.0.0.1:{port}'
    proc = None
    try:
        print('Đang seed D1/R2 local cho E2E LaziBook learnings...')
        seed_local_state(persist_dir, tmp_dir)

        proc = subprocess.Popen(
            ['npx', 'wrangler', 'dev', '--local', '--persist-to', str(persist_dir), '--ip', '127.0.0.1', '--port', str(port)],
            cwd=str(ROOT), env=ENV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        wait_http(f'{base}/api/version')
        print(f'Worker local sẵn sàng tại {base}')

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)

            external_block = ('googletagmanager', 'google-analytics', 'fonts.g')

            def open_context(viewport):
                ctx = browser.new_context(base_url=base, viewport=viewport)
                ctx.route(
                    '**/*',
                    lambda route: route.abort()
                    if any(host in route.request.url for host in external_block)
                    else route.continue_(),
                )
                return ctx

            def run_case(name, fn):
                try:
                    fn()
                    RESULTS.append((name, 'PASS', ''))
                    print(f'  [PASS] {name}')
                except Exception as exc:
                    RESULTS.append((name, 'FAIL', f'{exc}\n{traceback.format_exc()}'))
                    print(f'  [FAIL] {name}: {exc}')

            # 1. HomePage: .js class, lazy fonts absent on home, curated shelf "Tinh Chọn Hôm Nay"
            def case_1():
                ctx = open_context({'width': 1280, 'height': 820})
                pg = ctx.new_page()
                try:
                    pg.goto('/', wait_until='networkidle')
                    has_js = pg.evaluate("document.documentElement.classList.contains('js')")
                    expect(has_js, '<html> phải có class .js ngay từ đầu')
                    reader_fonts = pg.evaluate("Boolean(document.getElementById('hd-reader-fonts-css'))")
                    expect(not reader_fonts, 'Trang chủ KHÔNG được tải trước font đọc Literata/Noto Serif')
                    # Phím tắt '/' focus ô tìm kiếm
                    pg.keyboard.press('/')
                    focused = pg.evaluate("document.activeElement?.getAttribute('aria-label') || ''")
                    expect('Tìm kiếm' in focused, f'Phím / phải focus ô tìm kiếm, nhận: {focused}')
                    pg.keyboard.press('Escape')
                    # Cuộn xuống kích hoạt LazyMount RecommendedSection + chuyển tab kệ biên tập
                    pg.evaluate('window.scrollTo(0, document.body.scrollHeight * 0.55)')
                    pg.get_by_text('Tinh Chọn Hôm Nay').first.wait_for(timeout=10000)
                    pg.get_by_role('tab', name='Trọn Bộ Đáng Đọc').click()
                    pg.get_by_text('Mục Thần Ký E2E').first.wait_for(timeout=8000)
                finally:
                    ctx.close()

            # 2. Progressive SSR HTML (.hd-ssr) inside #root
            def case_2():
                req = urllib.request.Request(f'{base}/novel/{SLUG_MAIN}', headers={'Accept': 'text/html'})
                with NO_PROXY_OPENER.open(req, timeout=10) as r:
                    raw_html = r.read().decode('utf-8')
                expect('<article class="hd-ssr">' in raw_html, 'Raw HTML /novel/:slug phải có <article class="hd-ssr">')
                expect('<h1>Kiếm Lai E2E</h1>' in raw_html, 'Raw HTML phải có <h1> tên truyện')
                expect('Phong Hỏa E2E' in raw_html, 'Raw HTML phải có tên tác giả')

                ctx = open_context({'width': 1280, 'height': 820})
                pg = ctx.new_page()
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}', wait_until='networkidle')
                    expect(pg.locator('.hd-ssr').count() == 0, 'Sau khi React mount, .hd-ssr không còn trong DOM')
                    # Huy hiệu ước lượng thời gian đọc + Đọc thử chương đầu
                    pg.get_by_text(re.compile(r'~\d+\s+(?:phút|giờ) đọc')).first.wait_for(timeout=8000)
                    pg.get_by_role('button', name=re.compile('Đọc thử:')).click()
                    pg.locator('.novel-sample-body').get_by_text(re.compile('Mồng hai tháng hai')).first.wait_for(timeout=8000)
                finally:
                    ctx.close()

            # 3. Reader Paginated 2-Page Spread + Lazy Fonts + CJK data-noread + Soft Copy + Back Overlay
            def case_3():
                ctx = open_context({'width': 1320, 'height': 840})
                pg = ctx.new_page()
                errors = []
                pg.on('pageerror', lambda e: errors.append(str(e)))
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}/read/1', wait_until='networkidle')
                    pg.locator('.reader-p').first.wait_for(timeout=10000)
                    # Font đọc phải đã được lazy-load
                    has_fonts = pg.evaluate("Boolean(document.getElementById('hd-reader-fonts-css'))")
                    expect(has_fonts, 'Reader phải tự nạp #hd-reader-fonts-css')

                    # Phụ đề chữ Hán được gắn data-noread="1"
                    cjk_noread = pg.locator('p.reader-p--cjk-sub[data-noread="1"]').count()
                    expect(cjk_noread >= 1, 'Dòng chữ Hán "惊蛰" phải có class reader-p--cjk-sub và data-noread="1"')

                    # Mở Tuỳ chỉnh và bật "Lật trang sách"
                    pg.get_by_role('button', name='Cài đặt giao diện đọc').first.click()
                    pg.get_by_role('button', name='Lật trang sách').click()
                    pg.get_by_role('button', name='Đóng tuỳ chỉnh').click()
                    pg.get_by_role('dialog', name='Tuỳ chỉnh đọc truyện').wait_for(state='hidden', timeout=5000)

                    pg.locator('.reader-book-stage.is-spread').wait_for(timeout=8000)
                    expect(pg.locator('.reader-book-spine').is_visible(), 'Phải hiện rãnh gáy sách 2 trang')
                    expect(pg.locator('.reader-book-folios').is_visible(), 'Phải hiện header chạy trang')
                    ind1 = pg.locator('.reader-book-page-indicator').inner_text()
                    expect('Trang 1' in ind1, f'Trang đầu phải hiển thị Trang 1..., nhận: {ind1}')

                    # Chụp ảnh màn hình chế độ sách 2 trang bìa cứng để kiểm tra trực quan
                    pg.screenshot(path=str(OUT_DIR / 'hacdao_paged_spread.png'))

                    # Bấm phím ArrowRight để lật trang kế
                    pg.keyboard.press('ArrowRight')
                    pg.wait_for_timeout(350)
                    ind2 = pg.locator('.reader-book-page-indicator').inner_text()
                    expect(ind2 != ind1, f'Lật trang bằng ArrowRight phải đổi số trang ({ind1} -> {ind2})')

                    # Kiểm tra bảo vệ copy mềm trên sự kiện copy
                    copy_res = pg.evaluate("""() => {
                      const ps = document.querySelectorAll('.reader-p');
                      const target = Array.from(ps).find(p => p.textContent.length > 60);
                      const range = document.createRange();
                      range.selectNodeContents(target);
                      const sel = window.getSelection();
                      sel.removeAllRanges();
                      sel.addRange(range);
                      let captured = '';
                      const dt = { setData: (_t, v) => { captured = v; } };
                      const evt = new Event('copy', { bubbles: true, cancelable: true });
                      Object.defineProperty(evt, 'clipboardData', { value: dt });
                      target.dispatchEvent(evt);
                      sel.removeAllRanges();
                      return { captured, prevented: evt.defaultPrevented };
                    }""")
                    expect(copy_res['prevented'], 'Sự kiện copy đoạn dài phải được chèn nguồn')
                    expect('Kiếm Lai E2E' in copy_res['captured'] and 'Hắc Đạo Truyện' in copy_res['captured'],
                           f'Nội dung copy thiếu dòng nguồn: {copy_res["captured"][-120:]}')

                    # Kiểm tra nút Back đóng Drawer mục lục thay vì rời trang đọc
                    pg.get_by_role('button', name=re.compile('mở mục lục')).first.click()
                    pg.get_by_role('dialog', name='Mục lục chương').wait_for(timeout=5000)
                    pg.go_back()
                    pg.wait_for_timeout(300)
                    expect(pg.get_by_role('dialog', name='Mục lục chương').count() == 0, 'Nút Back phải đóng Drawer mục lục')
                    expect(f'/novel/{SLUG_MAIN}/read/1' in pg.url, f'Vẫn phải ở trang chương 1, URL hiện tại: {pg.url}')
                    expect(not errors, f'Lỗi JS trên Reader: {errors}')
                finally:
                    ctx.close()

            # 4. EpubReader HTTP Range 206 Streaming
            def case_4():
                ctx = open_context({'width': 1280, 'height': 820})
                pg = ctx.new_page()
                epub_statuses = []
                pg.on('response', lambda r: epub_statuses.append((r.status, r.headers.get('content-range', ''))) if '/epub' in r.url and '/api/novels/' in r.url else None)
                try:
                    pg.goto(f'/novel/{SLUG_MAIN}/epub-reader', wait_until='networkidle')
                    pg.locator('.epub-stream-body').wait_for(timeout=12000)
                    body_text = pg.locator('.epub-stream-body').inner_text()
                    expect('Kinh trập' in body_text and 'Trần Bình An' in body_text, f'Chương 1 EPUB chưa render đúng: {body_text[:120]}')
                    expect(any(st == 206 for st, _ in epub_statuses), f'Phải có request EPUB 206 Partial Content, nhận: {epub_statuses}')

                    pg.screenshot(path=str(OUT_DIR / 'hacdao_epub_stream.png'))

                    # Chuyển sang chương 2
                    pg.get_by_role('button', name='Trang sau').click()
                    pg.wait_for_function("document.querySelector('.epub-stream-body')?.innerText?.includes('Ly Châu')", timeout=8000)

                    # Bật chế độ Lật trang sách 2 cột ngay trong EpubReader
                    pg.get_by_role('button', name='Cài đặt giao diện').click()
                    pg.get_by_role('button', name='Lật trang sách').click()
                    pg.get_by_role('button', name='Đóng tùy chỉnh').click()
                    pg.locator('.reader-book-stage.is-spread').wait_for(timeout=8000)
                    pg.screenshot(path=str(OUT_DIR / 'hacdao_epub_paged.png'))
                finally:
                    ctx.close()

            # 5. Faceted Drilldown ("Thu hẹp thêm:") trên /epub
            def case_5():
                ctx = open_context({'width': 1280, 'height': 820})
                pg = ctx.new_page()
                try:
                    pg.goto('/epub?genre=Ti%C3%AAn%20Hi%E1%BB%87p', wait_until='networkidle')
                    refine = pg.locator('.epub-catalog__refine')
                    refine.wait_for(timeout=10000)
                    txt = refine.inner_text()
                    expect('Thu hẹp thêm:' in txt and 'Kiếm Đạo' in txt, f'Chip thu hẹp thiếu #Kiếm Đạo: {txt}')
                    refine.get_by_role('button', name=re.compile('Kiếm Đạo')).click()
                    pg.wait_for_function("location.search.includes('tag=')", timeout=8000)
                finally:
                    ctx.close()

            run_case('1. HomePage (.js, lazy fonts, Tinh Chọn Hôm Nay)', case_1)
            run_case('2. Progressive SSR HTML (.hd-ssr trong #root)', case_2)
            run_case('3. Reader 2-Page Spread + Copy + Back Overlay', case_3)
            run_case('4. EpubReader HTTP Range 206 Streaming', case_4)
            run_case('5. Kho Truyện Faceted Drilldown (Thu hẹp thêm)', case_5)

            browser.close()
    finally:
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    passed = sum(1 for _, st, _ in RESULTS if st == 'PASS')
    failed = sum(1 for _, st, _ in RESULTS if st == 'FAIL')
    print(f'\nKẾT QUẢ E2E LAZIBOOK LEARNINGS: {passed}/{len(RESULTS)} PASS, {failed} FAIL')
    if failed:
        for name, st, detail in RESULTS:
            if st == 'FAIL':
                print(f'--- FAIL {name} ---\n{detail}')
        sys.exit(1)


if __name__ == '__main__':
    run_all()
