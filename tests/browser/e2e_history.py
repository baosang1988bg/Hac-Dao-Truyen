"""E2E THẬT cho đồng bộ lịch sử đọc theo tài khoản (nhánh feature/reading-history-sync).

Dựng `wrangler dev --local` (D1/R2 giả lập, schema.sql đã gồm migration 018) + Chromium
headless (Playwright). Một tài khoản, 3 phiên đăng nhập (token) để mô phỏng nhiều máy:
  A (token TA)  — máy đọc truyện
  B (token TB)  — máy thứ hai, localStorage trống
  TC            — A đăng nhập lại sau khi phiên TA bị thu hồi

Kịch bản:
  1. A đọc truyện 1: cuộn chạm cuối chương 1 → ✓ local ngay; truyện 2: đọc thật (≥ 30 giây,
     cuộn ≥ 80% nhưng chưa tới đáy) → ✓ local; mở chương 2 (rời chương) → PUT
     /user/read-chapters (gom), D1 user_read_chapters + chapters_read; rời tab (visibility
     hidden) → tiến độ đoạn "2#pN" lên D1.
  2. B mở trang chủ → "Truyện Vừa Đọc" đủ 2 truyện (từ server), "Đọc tiếp" trỏ chương 2,
     "Đã đọc 1/3 chương"; trang truyện: ✓ đúng chương 1, "Đọc tiếp Ch. 2"; mở → đúng đoạn N.
  3. B /lich-su: đánh dấu truyện 2 đã đọc xong (sang tab Đã đọc xong, D1 finished_at);
     xoá truyện 1 → Hoàn tác (không DELETE) → xoá lại, chờ hết hạn → DELETE, D1 hidden=1.
  4. A đồng bộ lại: trang chủ không còn truyện 1; /lich-su: Đã đọc xong có truyện 2.
  5. Phiên A bị thu hồi từ nơi khác (401) → phiên mất nhưng lịch sử local CÒN.
     A đăng nhập lại (TC) → Đăng xuất KHÔNG tick "Giữ lịch sử" → localStorage + cookie sạch.
  6. B Đăng xuất CÓ tick → lịch sử local còn.
  8. Máy dùng chung: sau bước 6 máy B còn lịch sử (✓) của tài khoản 7 → tài khoản KHÁC (8)
     đăng nhập → hộp "Máy này còn lịch sử đọc của tài khoản khác" → chọn Xoá → local sạch,
     D1 của 8 KHÔNG có ✓/tiến độ của 7. Đối chứng: máy G (chủ user:7) đăng nhập tài khoản 9 →
     chọn Gộp → D1 của 9 có ✓ đã gộp.
  9. "Xoá hẳn khỏi tài khoản" (tài khoản 7, phiên TE) → DELETE ?purge=1 → D1 bia mộ (hidden=1,
     position NULL, không còn ranges); máy F (localStorage còn ✓/lịch sử truyện đó) kéo sync
     → xoá sạch dữ liệu local của truyện, không đẩy ✓ cũ lên lại.

Chạy (sandbox Linux):
  export LD_LIBRARY_PATH=$HOME/stublib
  HD_DIR=/tmp/hd python3 tests/browser/e2e_history.py
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

import e2e_engagement as eng
from e2e_engagement import (ENV, HD_DIR, FakeBackend, PageWatch, d1_query, expect, free_port, new_context, pace,
                            wait_for, wrangler, chapter_markdown, first_visible_paragraph, wait_reader)

OUT_DIR = Path(os.environ.get('E2E_OUT', str(Path(tempfile.gettempdir()) / 'hacdao-e2e-history')))
eng.OUT_DIR = OUT_DIR
NOVELS = [('e2e-ls-mot', 'Lịch Sử Truyện Một'), ('e2e-ls-hai', 'Lịch Sử Truyện Hai')]
S1, S2 = NOVELS[0][0], NOVELS[1][0]
N_CH = 3
UID = 7
TA, TB, TC = 'u_' + 'a1' * 32, 'u_' + 'b2' * 32, 'u_' + 'c3' * 32
TE, TF = 'u_' + 'e5' * 32, 'u_' + 'f6' * 32  # thêm 2 phiên của tài khoản 7 (bước 9)
UID_B, UID_G = 8, 9                          # 2 tài khoản KHÁC dùng chung máy (bước 8)
TD, TG = 'u_' + 'd4' * 32, 'u_' + '9a' * 32
USER_INFO = {'id': UID, 'email': 'lichsu.e2e@example.com', 'name': 'Người Đọc Lịch Sử'}
USER_B = {'id': UID_B, 'email': 'nguoikhac.e2e@example.com', 'name': 'Người Khác'}
USER_G = {'id': UID_G, 'email': 'nguoigop.e2e@example.com', 'name': 'Người Gộp'}
RESULTS = []


def record(item, ok, detail=''):
    RESULTS.append((item, 'PASS' if ok else 'FAIL', detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {item} {detail}", flush=True)


def shot(page, name):
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    try:
        page.screenshot(path=str(OUT_DIR / f'{name}.png'), full_page=False)
    except Exception:
        pass


def check(item, fn, page=None):
    pace(budget=60, label=item[:20])
    try:
        fn()
        if not any(r[0] == item for r in RESULTS):
            record(item, True)
    except Exception as e:
        record(item, False, f'{type(e).__name__}: {str(e)[:700]}')
        traceback.print_exc()
        if page is not None:
            shot(page, 'FAIL_' + re.sub(r'\W+', '_', item)[:50])


def seed(persist):
    tmp = Path(tempfile.mkdtemp(prefix='e2e-ls-seed-'))
    sql = [
        f"INSERT INTO users (id, email, name, password_hash) VALUES ({UID}, '{USER_INFO['email']}', '{USER_INFO['name']}', '');",
    ]
    for u in (USER_B, USER_G):
        sql.append(f"INSERT INTO users (id, email, name, password_hash) VALUES ({u['id']}, '{u['email']}', '{u['name']}', '');")
    for tok, uid in ((TA, UID), (TB, UID), (TC, UID), (TE, UID), (TF, UID), (TD, UID_B), (TG, UID_G)):
        sql.append(f"INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('{tok}', {uid}, '2099-01-01 00:00:00');")
    for slug, title in NOVELS:
        sql.append(
            f"INSERT INTO novels (slug, title, original_title, author, genre, status, synopsis, published, total_chapters, "
            f"chapter_count, updated_at) VALUES ('{slug}', '{title}', '历史', 'Tác Giả E2E', 'Tiên hiệp', 'ongoing', "
            f"'Truyện thử nghiệm lịch sử đọc.', 1, {N_CH}, {N_CH}, datetime('now'));")
        for n in range(1, N_CH + 1):
            fn = f'{n:04d}_VI.md'
            sql.append(f"INSERT INTO chapters (novel_slug, filename, title, chapter_number, r2_key) "
                       f"VALUES ('{slug}', '{fn}', 'Chương {n}: Hồi thứ {n}', {n}, '{slug}/{fn}');")
            p = tmp / f'{slug}-{fn}'
            p.write_text(chapter_markdown(n), encoding='utf-8')
            wrangler('r2', 'object', 'put', f'hacdao-chapters/{slug}/{fn}', '--local', '--persist-to', str(persist),
                     '--file', str(p), '--content-type', 'text/markdown; charset=utf-8')
    wrangler('d1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist), f'--file={HD_DIR / "schema.sql"}')
    s = tmp / 'seed.sql'
    s.write_text('\n'.join(sql), encoding='utf-8')
    wrangler('d1', 'execute', 'hacdao-db', '--local', '--persist-to', str(persist), f'--file={s}')
    shutil.rmtree(tmp, ignore_errors=True)


def session_storage(token, info=None):
    return {'userToken': token, 'userInfo': json.dumps(info or USER_INFO)}


def ls(page, key):
    return page.evaluate(f"localStorage.getItem({json.dumps(key)})")


def ls_json(page, key, default=None):
    v = ls(page, key)
    return json.loads(v) if v else default


def ls_keys(page):
    return page.evaluate("Object.keys(localStorage)")


def content_ratio(page):
    return page.evaluate("""() => {
      const el = document.querySelector('.reader-content');
      if (!el) return 0;
      const r = el.getBoundingClientRect();
      return Math.min(1, Math.max(0, (window.innerHeight - r.top) / r.height));
    }""")


def scroll_to_ratio(page, target, step=500):
    """Cuộn bằng con lăn (sự kiện cuộn thật của người dùng) tới khi tỉ lệ nội dung đã thấy ≥ target."""
    for _ in range(400):
        if content_ratio(page) >= target:
            return content_ratio(page)
        page.mouse.wheel(0, step)
        page.wait_for_timeout(60)
    return content_ratio(page)


def set_hidden(page, hidden):
    page.evaluate("""(h) => {
      Object.defineProperty(document, 'visibilityState', { value: h ? 'hidden' : 'visible', configurable: true });
      Object.defineProperty(document, 'hidden', { value: h, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }""", hidden)


def open_home_recent(page):
    """Trang chủ: mục "Truyện Vừa Đọc" có thể nằm trong LazyMount → cuộn dần tới khi gắn vào DOM."""
    page.goto('/', wait_until='networkidle')
    sec = page.locator('section[data-track-section="recently_read"]')
    wait_for(page, lambda: page.mouse.wheel(0, 400) or sec.count() > 0, 12)
    expect(sec.count() > 0, 'không thấy mục Truyện Vừa Đọc')
    return sec


def scenario(base, persist):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=['--no-proxy-server'])
        st = {}
        ctx_a = new_context(browser, base, storage=session_storage(TA))
        pa = ctx_a.new_page()
        wa = PageWatch(pa, 'A')

        # ── 1a. Truyện 1: chạm cuối chương → ✓ local ngay ──
        def t1a():
            pa.goto(f'/novel/{S1}/read/1')
            wait_reader(pa)
            pa.wait_for_timeout(800)
            expect(not ls_json(pa, f'read_chapters_{S1}'), 'MỞ chương đã đánh dấu ✓ (phải chờ đọc thật/chạm cuối)')
            r = scroll_to_ratio(pa, 0.995)
            ok = wait_for(pa, lambda: '1' in (ls_json(pa, f'read_chapters_{S1}', []) or []), 5)
            expect(ok, f'chạm cuối chương (ratio {r:.3f}) chưa ghi ✓: {ls(pa, "read_chapters_" + S1)}')
            puts = wa.find('PUT', '/api/user/read-chapters/')
            expect(not puts, f'chưa rời chương mà đã PUT: {puts}')
            n0 = len(wa.api)
            pa.get_by_role('button', name='Chương tiếp').first.click()
            pa.wait_for_url(f'**/novel/{S1}/read/2', timeout=10000)
            wait_reader(pa)
            put = wait_for(pa, lambda: wa.find('PUT', f'/api/user/read-chapters/{S1}', n0), 10)
            expect(put and put[0][2] == 200, f'rời chương không PUT read-chapters: {put}')
            body = json.loads(put[0][3] or '{}')
            expect(body == {'add': '1'}, f'body PUT: {body}')
            expect(not ls_json(pa, f'read_chapters_{S1}', []).count('2'), 'chương 2 vừa mở đã bị ✓')
            record('1a. Chạm cuối chương → ✓ local; rời chương → PUT read-chapters {add:"1"}', True,
                   f'(ratio {r:.3f}, PUT {put[0][2]} {put[0][4]})')
        check('1a. Chạm cuối chương → ✓ local; rời chương → PUT read-chapters {add:"1"}', t1a, pa)

        # ── 1b. Truyện 2: đọc thật ≥ 30 giây + cuộn ≥ 80% (chưa tới đáy) ──
        def t1b():
            pa.goto(f'/novel/{S2}/read/1')
            wait_reader(pa)
            r = scroll_to_ratio(pa, 0.86, step=300)
            expect(r < 0.98, f'cuộn lố tới đáy ({r:.3f}) — không kiểm được đường "đọc thật"')
            pa.wait_for_timeout(5000)
            expect(not ls_json(pa, f'read_chapters_{S2}'), 'mới 5 giây đã ✓')
            t0 = time.time()
            ok = wait_for(pa, lambda: '1' in (ls_json(pa, f'read_chapters_{S2}', []) or []), 45, step=1)
            view = wa.find('POST', f'/api/novels/{S2}/view')
            expect(ok, f'sau ~{time.time() - t0 + 5:.0f}s đọc thật vẫn chưa ✓ (view: {view})')
            expect(view and view[0][2] == 200, f'không báo lượt đọc thật: {view}')
            n0 = len(wa.api)
            pa.get_by_role('button', name='Chương tiếp').first.click()
            pa.wait_for_url(f'**/novel/{S2}/read/2', timeout=10000)
            wait_reader(pa)
            put = wait_for(pa, lambda: wa.find('PUT', f'/api/user/read-chapters/{S2}', n0), 10)
            expect(put and put[0][2] == 200, f'PUT read-chapters truyện 2: {put}')
            record('1b. Đọc thật ≥ 30s (cuộn 86%) → ✓; rời chương → PUT', True,
                   f'(✓ sau ~{time.time() - t0 + 5:.0f}s, view {view[0][4]})')
        check('1b. Đọc thật ≥ 30s (cuộn 86%) → ✓; rời chương → PUT', t1b, pa)

        # ── 1c. Rời tab → tiến độ đoạn + D1 ──
        def t1c():
            # Truyện 1 chương 2: cuộn tới giữa → ghi đoạn local → ẩn tab → gửi server.
            pa.goto(f'/novel/{S1}/read/2')
            wait_reader(pa)
            scroll_to_ratio(pa, 0.45, step=400)
            pa.wait_for_timeout(1800)  # throttle ghi đoạn local ~1 giây
            fv = first_visible_paragraph(pa)
            expect(fv and fv['index'] > 3, f'đoạn đang đọc: {fv}')
            n0 = len(wa.api)
            set_hidden(pa, True)
            put = wait_for(pa, lambda: [a for a in wa.find('PUT', f'/api/user/progress/{S1}', n0) if a[2] == 200], 10)
            expect(put, 'ẩn tab không gửi tiến độ đoạn')
            set_hidden(pa, False)
            rows = d1_query(persist, f"SELECT slug, chapter, position, chapters_read FROM reading_progress WHERE user_id = {UID} ORDER BY slug")
            by = {r['slug']: r for r in rows}
            expect(by.get(S1, {}).get('chapter') == 2 and by.get(S2, {}).get('chapter') == 2, f'D1 reading_progress: {rows}')
            pos = by[S1]['position']
            m = re.match(r'^2#p(\d+)$', pos or '')
            expect(m, f'position truyện 1 không có đoạn: {pos}')
            st['para'] = int(m.group(1))
            expect(by[S1]['chapters_read'] == 1 and by[S2]['chapters_read'] == 1, f'chapters_read: {rows}')
            rc = d1_query(persist, f"SELECT slug, ranges FROM user_read_chapters WHERE user_id = {UID} ORDER BY slug")
            expect({r['slug']: r['ranges'] for r in rc} == {S1: '1', S2: '1'}, f'D1 user_read_chapters: {rc}')
            expect(not wa.errors, 'lỗi JS A: ' + ' | '.join(wa.errors[:3]))
            record('1c. Ẩn tab → tiến độ đoạn lên D1; D1 ranges + chapters_read đúng', True,
                   f'(position {pos}, ranges {[(r["slug"], r["ranges"]) for r in rc]})')
        check('1c. Ẩn tab → tiến độ đoạn lên D1; D1 ranges + chapters_read đúng', t1c, pa)

        # ── 2. Máy B ──
        ctx_b = new_context(browser, base, storage=session_storage(TB))
        pb = ctx_b.new_page()
        wb = PageWatch(pb, 'B')

        def t2a():
            sec = open_home_recent(pb)
            ok = wait_for(pb, lambda: sec.locator('.rr-card').count() >= 2 and sec.locator('.rr-card__count').count() >= 2, 12)
            expect(ok, f'Truyện Vừa Đọc chưa đủ 2 truyện từ server: {sec.inner_text()[:300]!r}')
            txt = sec.inner_text()
            for slug, title in NOVELS:
                expect(title in txt, f'thiếu "{title}" trong Truyện Vừa Đọc: {txt[:300]!r}')
                link = sec.locator(f'a[href="/novel/{slug}/read/2"]')
                expect(link.count() >= 1, f'"Đọc tiếp" {slug} không trỏ chương 2')
            expect(txt.count('Đã đọc 1/3 chương') == 2, f'thanh tiến độ X/Y: {txt!r}')
            expect('Chương 2' in txt, f'nhãn chương: {txt!r}')
            hist = wb.find('GET', '/api/user/history?')
            expect(hist and hist[0][2] == 200, f'GET /user/history: {hist[:1]}')
            record('2a. B trang chủ: Truyện Vừa Đọc đủ 2 truyện, Đọc tiếp ch.2, Đã đọc 1/3', True,
                   f'({len(hist)} lần GET history)')
        check('2a. B trang chủ: Truyện Vừa Đọc đủ 2 truyện, Đọc tiếp ch.2, Đã đọc 1/3', t2a, pb)

        def t2b():
            pb.goto(f'/novel/{S1}', wait_until='networkidle')
            rows = pb.locator('.chapter-list-row')
            rows.first.wait_for(timeout=10000)
            ok = wait_for(pb, lambda: pb.locator('.chapter-list-row.is-read').count() >= 1, 10)
            expect(ok, 'mục lục chưa có ✓')
            read_nums = [pb.locator('.chapter-list-row').nth(i).locator('.chapter-list-row__num').inner_text()
                         for i in range(rows.count()) if 'is-read' in (rows.nth(i).get_attribute('class') or '')]
            expect(read_nums == ['#1'], f'chương có ✓: {read_nums}')
            cur = pb.locator('.chapter-list-row.is-current .chapter-list-row__num')
            expect(cur.count() == 1 and cur.inner_text() == '#2', 'chương "Đang đọc" không phải #2')
            cta = pb.locator('.novel-action-bar__main')
            expect('Đọc tiếp Ch. 2' in cta.inner_text() and cta.get_attribute('href') == f'/novel/{S1}/read/2',
                   f'nút chính: {cta.inner_text()!r} → {cta.get_attribute("href")}')
            cta.click()
            pb.wait_for_url(f'**/novel/{S1}/read/2', timeout=10000)
            wait_reader(pb)
            pb.wait_for_timeout(1200)
            fv = first_visible_paragraph(pb)
            expect(fv and abs(fv['index'] - st['para']) <= 1, f'mở đúng đoạn {st["para"]}? đang ở {fv}')
            expect(not wb.errors, 'lỗi JS B: ' + ' | '.join(wb.errors[:3]))
            record('2b. B trang truyện: ✓ đúng chương 1, Đọc tiếp Ch. 2, mở đúng đoạn', True,
                   f'(đoạn D1 {st["para"]}, B hiện {fv})')
        check('2b. B trang truyện: ✓ đúng chương 1, Đọc tiếp Ch. 2, mở đúng đoạn', t2b, pb)

        # ── 3. B /lich-su: đọc xong + xoá có hoàn tác ──
        def card(page, slug):
            return page.locator(f'.history-card[data-slug="{slug}"]')

        def menu_click(page, slug, label):
            c = card(page, slug)
            c.locator('.history-card__menu-btn').click()
            c.locator('.history-card__menu').get_by_role('button', name=label).click()

        def t3():
            pb.goto('/lich-su', wait_until='networkidle')
            ok = wait_for(pb, lambda: card(pb, S1).count() == 1 and card(pb, S2).count() == 1, 10)
            expect(ok, f'/lich-su Đang đọc: {pb.locator(".history-list").inner_text()[:300] if pb.locator(".history-list").count() else "(trống)"}')
            # Tìm trong danh sách đã tải
            pb.get_by_placeholder('Tìm trong danh sách đã tải...').fill('truyen hai')
            wait_for(pb, lambda: card(pb, S1).count() == 0, 3)
            expect(card(pb, S1).count() == 0 and card(pb, S2).count() == 1, 'ô tìm không lọc')
            pb.get_by_placeholder('Tìm trong danh sách đã tải...').fill('')
            n0 = len(wb.api)
            menu_click(pb, S2, 'Đánh dấu đã đọc xong')
            post = wait_for(pb, lambda: wb.find('POST', f'/api/user/history/{S2}/finish', n0), 8)
            expect(post and post[0][2] == 200, f'POST finish: {post}')
            wait_for(pb, lambda: card(pb, S2).count() == 0, 5)
            pb.get_by_role('tab', name='Đã đọc xong').click()
            ok = wait_for(pb, lambda: card(pb, S2).count() == 1, 8)
            expect(ok, 'tab Đã đọc xong không có truyện 2')
            expect('ĐÃ ĐỌC XONG' in card(pb, S2).inner_text(), 'thiếu nhãn ĐÃ ĐỌC XONG')
            fin = d1_query(persist, f"SELECT finished_at FROM reading_progress WHERE user_id = {UID} AND slug = '{S2}'")
            expect(fin and fin[0]['finished_at'], f'D1 finished_at: {fin}')
            # Xoá truyện 1 → Hoàn tác → không gửi DELETE
            pb.get_by_role('tab', name='Đang đọc').click()
            card(pb, S1).wait_for(timeout=8000)
            n1 = len(wb.api)
            menu_click(pb, S1, 'Xoá khỏi lịch sử')
            toast = pb.locator('.history-toast')
            toast.wait_for(timeout=4000)
            expect(card(pb, S1).count() == 0, 'xoá chưa ẩn thẻ')
            toast.get_by_role('button', name='Hoàn tác').click()
            card(pb, S1).wait_for(timeout=4000)
            pb.wait_for_timeout(7000)
            expect(not wb.find('DELETE', '/api/user/history/', n1), 'Hoàn tác mà vẫn gửi DELETE')
            # Xoá thật
            menu_click(pb, S1, 'Xoá khỏi lịch sử')
            dele = wait_for(pb, lambda: wb.find('DELETE', f'/api/user/history/{S1}', n1), 10)
            expect(dele and dele[0][2] == 200, f'DELETE: {dele}')
            hid = d1_query(persist, f"SELECT hidden FROM reading_progress WHERE user_id = {UID} AND slug = '{S1}'")
            expect(hid and hid[0]['hidden'] == 1, f'D1 hidden: {hid}')
            expect(S1 not in json.dumps(ls_json(pb, 'reading_history_v2', [])), 'máy B vẫn còn truyện 1 trong lịch sử local')
            expect(not wb.errors, 'lỗi JS B: ' + ' | '.join(wb.errors[:3]))
            record('3. B /lich-su: tìm, đánh dấu đọc xong, xoá có Hoàn tác → DELETE + D1', True,
                   f'(finished_at {fin[0]["finished_at"]}, hidden={hid[0]["hidden"]})')
        check('3. B /lich-su: tìm, đánh dấu đọc xong, xoá có Hoàn tác → DELETE + D1', t3, pb)

        # ── 4. A thấy thay đổi sau khi đồng bộ lại ──
        def t4():
            sec = open_home_recent(pa)
            ok = wait_for(pa, lambda: len(wa.find('GET', '/api/user/history?')) > 0
                          and sec.locator(f'a[href="/novel/{S1}/read/2"]').count() == 0
                          and sec.locator(f'a[href="/novel/{S2}/read/2"]').count() >= 1, 10)
            expect(ok, f'A trang chủ chưa phản ánh xoá/đọc xong: {sec.inner_text()[:300]!r}')
            pa.goto('/lich-su', wait_until='networkidle')
            wait_for(pa, lambda: card(pa, S2).count() == 1, 8)
            expect(card(pa, S1).count() == 0, 'A /lich-su Đang đọc vẫn có truyện 1 (đã xoá ở B)')
            expect(card(pa, S2).count() == 0, 'A /lich-su Đang đọc vẫn có truyện 2 (đã đọc xong ở B)')
            pa.get_by_role('tab', name='Đã đọc xong').click()
            ok2 = wait_for(pa, lambda: card(pa, S2).count() == 1, 8)
            expect(ok2, 'A tab Đã đọc xong không có truyện 2')
            expect(not wa.errors, 'lỗi JS A: ' + ' | '.join(wa.errors[:3]))
        check('4. A đồng bộ lại: trang chủ + /lich-su phản ánh đọc xong / xoá ở B', t4, pa)

        # ── 5. Phiên bị thu hồi (401) giữ dữ liệu; đăng xuất không tick → sạch ──
        def t5():
            before_hist = ls(pa, 'reading_history_v2')
            before_rc = ls(pa, f'read_chapters_{S2}')
            expect(before_hist and before_rc, 'A chưa có dữ liệu local để kiểm')
            d1_query(persist, f"DELETE FROM user_sessions WHERE token = '{TA}'")
            pa.goto('/', wait_until='networkidle')
            ok = wait_for(pa, lambda: not ls(pa, 'userToken'), 10)
            expect(ok, 'phiên bị thu hồi mà vẫn còn userToken')
            expect(ls(pa, 'reading_history_v2') == before_hist and ls(pa, f'read_chapters_{S2}') == before_rc,
                   '401 (thu hồi từ máy khác) đã xoá lịch sử local')
            # Đăng nhập lại (phiên TC) rồi đăng xuất, KHÔNG tick giữ lịch sử
            pa.evaluate(f"localStorage.setItem('userToken', {json.dumps(TC)}); localStorage.setItem('userInfo', {json.dumps(json.dumps(USER_INFO))})")
            pa.goto('/', wait_until='networkidle')
            pa.locator('.user-menu__trigger').wait_for(timeout=10000)
            pa.wait_for_timeout(2500)  # đồng bộ nền chạy (historySyncAt, authMerged)
            pa.locator('.user-menu__trigger').click()
            pa.locator('.user-menu__panel').get_by_role('button', name='Đăng xuất').click()
            dlg = pa.locator('.logout-dialog')
            dlg.wait_for(timeout=8000)
            box = dlg.get_by_role('checkbox', name=re.compile('Giữ lịch sử đọc trên máy này'))
            expect(not box.is_checked(), 'ô "Giữ lịch sử" phải mặc định KHÔNG tick')
            dlg.get_by_role('button', name='Đăng xuất', exact=True).click()
            pa.locator('button.user-menu__login').wait_for(timeout=10000)
            keys = ls_keys(pa)
            bad = [k for k in keys if k in ('reading_history_v2', 'last_read_novel', f'authMerged:{UID}')
                   or k.startswith(('read_chapters_', 'last_read_chapter_', 'last_read_time_', 'readerPos_', 'hd:readBan:',
                                    'hd:ban:', f'progressQueue_user:{UID}_', f'historySyncAt:user:{UID}',
                                    f'hd:rcPushed:user:{UID}', f'hd:rcDirty:user:{UID}', f'hd:recentCache:user:{UID}',
                                    'hd:readOwner', 'userToken'))]
            expect(not bad, f'còn khoá sau khi đăng xuất không giữ: {bad}')
            cookies = [c['name'] for c in ctx_a.cookies() if c['name'].startswith('last_read')]
            expect(not cookies, f'còn cookie lịch sử: {cookies}')
            sess = d1_query(persist, f"SELECT COUNT(*) AS n FROM user_sessions WHERE token = '{TC}'")[0]['n']
            expect(sess == 0, 'server chưa huỷ phiên TC')
            recent = pa.locator('section[data-track-section="recently_read"]')
            pa.wait_for_timeout(800)
            expect(recent.count() == 0, 'trang chủ khách vẫn hiện Truyện Vừa Đọc của tài khoản')
            record('5. 401 giữ lịch sử; Đăng xuất không tick → localStorage + cookie sạch', True,
                   f'(còn lại: {sorted(keys)})')
        check('5. 401 giữ lịch sử; Đăng xuất không tick → localStorage + cookie sạch', t5, pa)

        # ── 6. B đăng xuất có tick → còn lịch sử ──
        def t6():
            pb.goto('/', wait_until='networkidle')
            pb.locator('.user-menu__trigger').wait_for(timeout=10000)
            hist_before = ls_json(pb, 'reading_history_v2', [])
            rc_before = ls(pb, f'read_chapters_{S2}')
            expect(hist_before and rc_before, f'B chưa có dữ liệu local: hist={hist_before} rc={rc_before}')
            pb.locator('.user-menu__trigger').click()
            pb.locator('.user-menu__panel').get_by_role('button', name='Đăng xuất').click()
            dlg = pb.locator('.logout-dialog')
            dlg.wait_for(timeout=8000)
            dlg.get_by_role('checkbox', name=re.compile('Giữ lịch sử đọc trên máy này')).check()
            dlg.get_by_role('button', name='Đăng xuất', exact=True).click()
            pb.locator('button.user-menu__login').wait_for(timeout=10000)
            expect(not ls(pb, 'userToken'), 'chưa đăng xuất')
            expect(ls_json(pb, 'reading_history_v2', []) == hist_before and ls(pb, f'read_chapters_{S2}') == rc_before,
                   'tick "Giữ lịch sử" mà dữ liệu bị xoá')
            sec = open_home_recent(pb)
            expect(sec.locator('.rr-invite').count() == 1, 'khách: thiếu lời mời đăng nhập để đồng bộ')
            expect(not wb.errors, 'lỗi JS B: ' + ' | '.join(wb.errors[:3]))
            record('6. Đăng xuất có tick → lịch sử còn; khách thấy lời mời đồng bộ', True,
                   f'({len(hist_before)} mục lịch sử giữ lại)')
        check('6. Đăng xuất có tick → lịch sử còn; khách thấy lời mời đồng bộ', t6, pb)

        # ── 8. Máy dùng chung: tài khoản khác đăng nhập → hỏi Xoá/Gộp ──
        def t8():
            # Máy B (sau bước 6): đã đăng xuất, CÒN lịch sử + ✓ của tài khoản 7.
            rc_before = ls_json(pb, f'read_chapters_{S2}', [])
            expect(rc_before and ls(pb, 'hd:readOwner') == f'user:{UID}',
                   f'tiền đề: máy B phải còn ✓ của user {UID} (rc={rc_before}, owner={ls(pb, "hd:readOwner")})')
            pb.evaluate(f"localStorage.setItem('userToken', {json.dumps(TD)}); localStorage.setItem('userInfo', {json.dumps(json.dumps(USER_B))})")
            n0 = len(wb.api)
            pb.goto('/', wait_until='networkidle')
            dlg = pb.locator('.read-owner-dialog')
            dlg.wait_for(timeout=10000)
            expect('tài khoản khác' in dlg.inner_text(), f'nội dung hộp: {dlg.inner_text()[:200]!r}')
            focused = pb.evaluate("document.activeElement && document.activeElement.dataset.choice")
            expect(focused == 'clear', f'mặc định phải là Xoá (focus: {focused})')
            pb.wait_for_timeout(1500)
            early = wb.find('PUT', '/api/user/read-chapters/', n0) + wb.find('PUT', '/api/user/progress/', n0)
            expect(not early, f'chưa chọn mà đã đẩy dữ liệu: {early}')
            shot(pb, 'read_owner_dialog')
            dlg.get_by_role('button', name='Xoá').click()
            dlg.wait_for(state='detached', timeout=8000)
            ok = wait_for(pb, lambda: ls(pb, 'hd:readOwner') == f'user:{UID_B}', 8)
            expect(ok, f'chủ mới: {ls(pb, "hd:readOwner")}')
            pb.wait_for_timeout(2500)  # authMerge + đồng bộ nền của tài khoản 8
            left = [k for k in ls_keys(pb) if k.startswith(('read_chapters_', 'last_read_chapter_', 'readerPos_'))
                    or k == 'reading_history_v2' and ls_json(pb, k, [])]
            expect(not left, f'chọn Xoá mà còn dữ liệu đọc của tài khoản {UID}: {left}')
            puts = wb.find('PUT', '/api/user/read-chapters/', n0) + wb.find('PUT', '/api/user/progress/', n0)
            expect(not puts, f'tài khoản {UID_B} đã đẩy: {puts}')
            rc = d1_query(persist, f"SELECT slug, ranges FROM user_read_chapters WHERE user_id = {UID_B}")
            rp = d1_query(persist, f"SELECT slug FROM reading_progress WHERE user_id = {UID_B}")
            expect(not rc and not rp, f'D1 của {UID_B} có dữ liệu của {UID}: ranges={rc} progress={rp}')
            expect(not wb.errors, 'lỗi JS B: ' + ' | '.join(wb.errors[:3]))
            record(f'8a. Máy dùng chung: user {UID_B} đăng nhập → hỏi Xoá/Gộp (mặc định Xoá) → Xoá: D1 {UID_B} không có ✓ của {UID}',
                   True, f'(✓ trước đó {rc_before})')
        check(f'8a. Máy dùng chung: user {UID_B} đăng nhập → hỏi Xoá/Gộp (mặc định Xoá) → Xoá: D1 {UID_B} không có ✓ của {UID}', t8, pb)

        def t8b():
            hist = [{'slug': S1, 'chapter': '2', 'title': NOVELS[0][1], 'timestamp': int(time.time() * 1000) - 60000}]
            seedls = dict(session_storage(TG, USER_G), **{
                'hd:readOwner': f'user:{UID}', f'read_chapters_{S1}': json.dumps(['1', '2']),
                'reading_history_v2': json.dumps(hist), f'last_read_chapter_{S1}': '2',
                f'last_read_time_{S1}': str(hist[0]['timestamp']),
            })
            c = new_context(browser, base, storage=seedls)
            p = c.new_page()
            w = PageWatch(p, 'G')
            try:
                p.goto('/', wait_until='networkidle')
                dlg = p.locator('.read-owner-dialog')
                dlg.wait_for(timeout=10000)
                dlg.get_by_role('button', name='Gộp vào tài khoản này').click()
                put = wait_for(p, lambda: [a for a in w.find('PUT', f'/api/user/read-chapters/{S1}') if a[2] == 200], 12)
                expect(put, f'Gộp mà không đẩy ✓: {w.api[-5:]}')
                rc = d1_query(persist, f"SELECT ranges FROM user_read_chapters WHERE user_id = {UID_G} AND slug = '{S1}'")
                expect(rc and rc[0]['ranges'] == '1-2', f'D1 {UID_G}: {rc}')
                expect(ls(p, 'hd:readOwner') == f'user:{UID_G}', 'chủ mới sau Gộp')
                expect(not w.errors, 'lỗi JS G: ' + ' | '.join(w.errors[:3]))
                record(f'8b. Đối chứng: chọn Gộp → D1 của {UID_G} nhận ✓ "1-2"', True)
            finally:
                c.close()
        check(f'8b. Đối chứng: chọn Gộp → D1 của {UID_G} nhận ✓ "1-2"', t8b)

        # ── 9. Xoá hẳn khỏi tài khoản → bia mộ → máy khác xoá theo ──
        def t9():
            c = new_context(browser, base, storage=session_storage(TE))
            p = c.new_page()
            w = PageWatch(p, 'E')
            try:
                p.goto('/lich-su', wait_until='networkidle')
                p.get_by_role('tab', name='Đã đọc xong').click()
                ok = wait_for(p, lambda: card(p, S2).count() == 1, 10)
                expect(ok, 'tab Đã đọc xong không có truyện 2')
                n0 = len(w.api)
                menu_click(p, S2, 'Xoá hẳn khỏi tài khoản')
                dlg = p.locator('.history-purge-dialog')
                dlg.wait_for(timeout=5000)
                expect(not w.find('DELETE', '/api/user/history/', n0), 'chưa xác nhận đã DELETE')
                dlg.get_by_role('button', name='Xoá hẳn').click()
                dele = wait_for(p, lambda: w.find('DELETE', f'/api/user/history/{S2}', n0), 10)
                expect(dele and dele[0][2] == 200 and 'purge=1' in dele[0][1], f'DELETE purge: {dele}')
                wait_for(p, lambda: card(p, S2).count() == 0, 5)
                expect(card(p, S2).count() == 0, 'thẻ còn sau khi xoá hẳn')
                row = d1_query(persist, f"SELECT hidden, position, chapters_read FROM reading_progress WHERE user_id = {UID} AND slug = '{S2}'")
                rc = d1_query(persist, f"SELECT ranges FROM user_read_chapters WHERE user_id = {UID} AND slug = '{S2}'")
                expect(row and row[0]['hidden'] == 1 and row[0]['position'] is None and not rc, f'D1 bia mộ: {row} ranges={rc}')
                expect(not ls(p, f'read_chapters_{S2}'), 'máy E còn ✓ truyện 2')
            finally:
                c.close()
            # Máy F: còn ✓ + lịch sử truyện 2 từ trước (đã gộp — cờ authMerged) → kéo sync gặp bia mộ.
            ts = int(time.time() * 1000) - 3600_000
            seedls = dict(session_storage(TF), **{
                'hd:readOwner': f'user:{UID}', f'authMerged:{UID}': str(ts), f'read_chapters_{S2}': json.dumps(['1', '2']),
                'reading_history_v2': json.dumps([{'slug': S2, 'chapter': '2', 'title': NOVELS[1][1], 'timestamp': ts, 'paragraph': 3}]),
                f'last_read_chapter_{S2}': '2', f'last_read_time_{S2}': str(ts),
                f'readerPos_{S2}': json.dumps({'chapter': '2', 'pct': 0.4, 'ts': ts}),
                f'hd:rcDirty:user:{UID}': json.dumps({S2: '2'}),
            })
            c = new_context(browser, base, storage=seedls)
            p = c.new_page()
            w = PageWatch(p, 'F')
            try:
                p.goto('/', wait_until='networkidle')
                ok = wait_for(p, lambda: not ls(p, f'read_chapters_{S2}') and not ls(p, f'readerPos_{S2}'), 12)
                expect(ok, f'bia mộ chưa xoá dữ liệu local: rc={ls(p, "read_chapters_" + S2)} pos={ls(p, "readerPos_" + S2)}')
                expect(S2 not in json.dumps(ls_json(p, 'reading_history_v2', [])), 'lịch sử local còn truyện 2')
                expect(S2 not in (ls(p, f'hd:rcDirty:user:{UID}') or ''), 'tập bẩn còn truyện 2')
                sync = w.find('GET', '/api/user/history/sync')
                expect(sync and sync[0][2] == 200, f'GET sync: {sync[:1]}')
                p.wait_for_timeout(1500)
                set_hidden(p, True)  # pagehide/tab ẩn → không được đẩy ✓ cũ lên lại
                p.wait_for_timeout(1500)
                puts = w.find('PUT', f'/api/user/read-chapters/{S2}')
                expect(not puts, f'đã đẩy lại ✓ cũ: {puts}')
                rc = d1_query(persist, f"SELECT ranges FROM user_read_chapters WHERE user_id = {UID} AND slug = '{S2}'")
                expect(not rc, f'D1 có lại ranges: {rc}')
                expect(not w.errors, 'lỗi JS F: ' + ' | '.join(w.errors[:3]))
                record('9. Xoá hẳn → DELETE ?purge=1, D1 bia mộ; máy F kéo sync → xoá sạch local, không đẩy lại', True)
            finally:
                c.close()
        check('9. Xoá hẳn → DELETE ?purge=1, D1 bia mộ; máy F kéo sync → xoá sạch local, không đẩy lại', t9)

        # ── 7. Mobile: /lich-su không tràn ngang, nút ≥ 44px ──
        def t7():
            c = new_context(browser, base, viewport={'width': 360, 'height': 780})
            p = c.new_page()
            try:
                # Khách, máy trống: kiểm bố cục lời mời + tab + trạng thái trống.
                p.goto('/lich-su', wait_until='networkidle')
                p.locator('.history-tabs').wait_for(timeout=8000)
                over = p.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                expect(over <= 1, f'tràn ngang {over}px')
                small = p.evaluate("""() => [...document.querySelectorAll('.history-tabs__tab, .history-invite .btn')]
                    .map(b => b.getBoundingClientRect().height).filter(h => h < 43.5)""")
                expect(not small, f'nút nhỏ hơn 44px: {small}')
                shot(p, 'history_mobile')
            finally:
                c.close()
        check('7. Mobile 360px: /lich-su không tràn, nút ≥ 44px', t7)

        ctx_a.close()
        ctx_b.close()
        browser.close()


def main():
    if not (HD_DIR / 'node_modules/.bin/wrangler').exists():
        sys.exit(f'Thiếu {HD_DIR}/node_modules (đặt HD_DIR tới bản sao đã npm ci)')
    if not (HD_DIR / 'frontend/dist/index.html').exists():
        sys.exit(f'Thiếu {HD_DIR}/frontend/dist (build frontend trước)')
    persist = Path(tempfile.mkdtemp(prefix='e2e-ls-persist-'))
    port, bport = free_port(), free_port()
    base = f'http://127.0.0.1:{port}'
    backend = ThreadingHTTPServer(('127.0.0.1', bport), FakeBackend)
    threading.Thread(target=backend.serve_forever, daemon=True).start()
    log_path = persist.parent / f'{persist.name}-wrangler.log'
    log = open(log_path, 'w')
    proc = None
    try:
        print('Seed D1/R2 local...', flush=True)
        seed(persist)
        proc = subprocess.Popen(
            ['npx', 'wrangler', 'dev', '--local', '--ip', '127.0.0.1', '--port', str(port), '--persist-to', str(persist),
             '--var', 'VIEW_TOKEN_SECRET:e2e-view-token-secret-0123456789',
             '--var', f'BACKEND_URL:http://127.0.0.1:{bport}',
             '--show-interactive-dev-session=false'],
            cwd=HD_DIR, env=ENV, stdout=log, stderr=subprocess.STDOUT)
        for _ in range(240):
            try:
                urllib.request.urlopen(base + '/api/server-info', timeout=1).close()
                break
            except OSError:
                if proc.poll() is not None:
                    raise RuntimeError('wrangler dev thoát sớm — xem ' + str(log_path))
                time.sleep(0.5)
        else:
            raise RuntimeError('wrangler dev không lên')
        print(f'wrangler dev: {base}', flush=True)
        scenario(base, persist)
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
            print('Giữ persist:', persist, 'log:', log_path)
    print('\n==== KẾT QUẢ ====')
    for item, status, detail in RESULTS:
        print(f'{status:4}  {item}  {detail}')
    fails = sum(1 for r in RESULTS if r[1] == 'FAIL')
    print(f'{len(RESULTS) - fails}/{len(RESULTS)} PASS')
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
