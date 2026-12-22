#!/usr/bin/env python3
"""
migrate_to_cloudflare.py — v6
==============================
Sync novels/ lên Cloudflare D1 + R2.

Fix v5:
- chapter_number lấy từ title (không phải filename)
- Bỏ split parts (-N_VI.md) nếu đã có merged version
- Filename tiếng Trung không có 第N章 → author note (num=0)
- R2 key = base64(filename) — không collision

v6 (MỚI, THỬ NGHIỆM):
- Thêm chế độ `--batch-upload` (mặc định TẮT — hành vi chạy hàng ngày qua
  tools/auto_check_lanh_chua.py / cron KHÔNG đổi nếu không ai chủ động bật
  flag này). Khi bật, gộp nhiều chương liên tiếp thành 1 object JSON duy
  nhất (`<slug>/bundles/bundle-XXXX.json`) thay vì PUT từng chương riêng lẻ,
  giảm số lượt R2 request. Xem thêm docstring của build_and_upload_bundles().
  ⚠️ Đường batch-upload CHƯA từng được test với R2 thật — cần bật thử
  nghiệm thủ công trên 1 novel nhỏ và kiểm tra kỹ (vd qua
  GET /api/debug/chapter/:slug/:num) trước khi dùng cho production.

Cách dùng:
  python migrate_to_cloudflare.py --slug xich-tam-tuan-thien --limit 20
  python migrate_to_cloudflare.py --slug xich-tam-tuan-thien
  python migrate_to_cloudflare.py --slug xich-tam-tuan-thien --skip-r2
  # Thử nghiệm batch-upload (KHÔNG dùng cho production khi chưa test kỹ):
  python migrate_to_cloudflare.py --slug xich-tam-tuan-thien --dry-run --batch-upload --bundle-size 50
  # Bản dịch phụ (migration 016) — xem trước rồi mới gửi thật:
  python migrate_to_cloudflare.py --slug xich-tam-tuan-thien --edition nhom-a --dry-run
  python migrate_to_cloudflare.py --slug xich-tam-tuan-thien --edition nhom-a
"""

import os, re, json, subprocess, argparse, sys, tempfile, base64, hashlib
from pathlib import Path
from datetime import datetime
from dotenv import load_dotenv

load_dotenv()
from tools.sync_budget import require_cloud_writes

if sys.stdout.encoding != 'utf-8':
    sys.stdout.reconfigure(encoding='utf-8')

NOVELS_DIR  = Path("novels")
D1_DB_NAME  = "hacdao-db"
R2_BUCKET   = "hacdao-chapters"
BATCH_SIZE  = 10
SYNC_STATE  = Path(".sync_state.json")   # lưu trạng thái sync mỗi novel

# ── Sync State ────────────────────────────────────────────────────────────────

def load_sync_state() -> dict:
    """Đọc file .sync_state.json — trả về {} nếu chưa có."""
    if SYNC_STATE.exists():
        try:
            return json.loads(SYNC_STATE.read_text(encoding='utf-8'))
        except Exception:
            pass
    return {}

def save_sync_state(state: dict):
    """Ghi state vào .sync_state.json."""
    SYNC_STATE.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')

def get_novel_sync_info(slug: str) -> dict:
    """Lấy thông tin sync của 1 novel. Trả về dict rỗng nếu chưa sync lần nào."""
    return load_sync_state().get(slug, {})

def _query_d1_rows(sql: str) -> list:
    """Chạy 1 câu SELECT qua `wrangler d1 execute --json` và trả list[dict] rows.
    Trả None khi lỗi (network/parse/wrangler) — caller KHÔNG được coi None là
    'không có gì', vì điều đó có thể khiến ghi đè dữ liệu đã có một cách mù
    quáng (xem get_r2_keys_for_filenames dùng cho kiểm tra expected_r2_key)."""
    with tempfile.NamedTemporaryFile(mode='w', suffix='.sql', encoding='utf-8', delete=False) as f:
        f.write(sql)
        tmp = f.name
    try:
        r = run_safe([get_wrangler(), 'd1', 'execute', D1_DB_NAME, '--remote',
                      f'--file={tmp}', '--json'])
        if r.returncode != 0:
            print(f"    [D1-query-ERR] {r.stderr[-200:].strip()}")
            return None

        # Wrangler có thể in warning/log lines trước JSON thật
        # Scan từng dòng, tìm dòng bắt đầu bằng '[' và parse được
        stdout = r.stdout.strip()
        data = None
        for i, line in enumerate(stdout.splitlines()):
            line = line.strip()
            if line.startswith('['):
                try:
                    data = json.loads('\n'.join(stdout.splitlines()[i:]))
                    break
                except json.JSONDecodeError:
                    continue

        if not data:
            print(f"    [D1-query-ERR] Không có data. stdout: {stdout[:300]}")
            return None

        return data[0].get('results', []) if data else []

    except json.JSONDecodeError as e:
        print(f"    [D1-query-ERR] JSON parse: {e}")
        return None
    except Exception as e:
        print(f"    [D1-query-ERR] {e}")
        return None
    finally:
        os.unlink(tmp)


def get_synced_filenames(slug: str) -> set:
    """Query D1 để lấy danh sách filenames đã có — dùng để detect author notes mới."""
    rows = _query_d1_rows(f"SELECT filename FROM chapters WHERE novel_slug={q(slug)};")
    if rows is None:
        return None
    return {row['filename'] for row in rows if 'filename' in row}


def get_r2_keys_for_filenames(slug: str, filenames: list) -> dict:
    """Đọc r2_key HIỆN CÓ trong D1 cho một danh sách filenames.

    [E03] Dùng làm "expected key" (giống `expected_r2_key` mà Worker
    src/index.js:syncNovelBatch dùng để check conflict) TRƯỚC khi ghi đè —
    tránh CLI ghi đè mù lên thay đổi đồng thời từ nơi khác (Worker HTTP sync,
    admin sửa qua debug endpoint, hoặc 1 lượt migrate khác chạy song song).

    Trả None nếu query lỗi. Caller phải coi None khác với {} (rỗng thật sự):
    {} = xác nhận KHÔNG có row nào (an toàn ghi mới); None = không biết được
    trạng thái hiện tại (không nên tự tin ghi đè có điều kiện, xem cách dùng
    trong migrate_novel())."""
    if not filenames:
        return {}
    in_list = ",".join(q(f) for f in filenames)
    rows = _query_d1_rows(
        f"SELECT filename, r2_key FROM chapters WHERE novel_slug={q(slug)} AND filename IN ({in_list});"
    )
    if rows is None:
        return None
    return {row['filename']: row.get('r2_key') for row in rows if 'filename' in row}


def build_chapter_upsert_sql(slug: str, fname: str, ctitle: str, num: int, r2key: str, old_key) -> str:
    """[E03] Sinh câu SQL upsert 1 chương với guard giống Worker:
    chỉ UPDATE khi r2_key hiện tại (lúc commit) khớp `old_key` ta vừa đọc
    trước đó (không ai ghi đè song song) HOẶC đã khớp sẵn `r2key` mới (retry
    idempotent, cùng nội dung). Nếu `old_key` là None, ON CONFLICT chỉ có thể
    kích hoạt khi CÓ MỘT row xuất hiện giữa lúc đọc và lúc ghi (race) — WHERE
    sẽ chặn ghi đè trong trường hợp đó thay vì âm thầm thắng.
    Khi row CHƯA từng tồn tại, nhánh INSERT chạy bình thường, WHERE của
    DO UPDATE không được xét tới (SQLite chỉ áp WHERE cho nhánh UPDATE)."""
    old_sql = q(old_key) if old_key else 'NULL'
    return (
        f"INSERT INTO chapters (novel_slug,filename,title,chapter_number,r2_key) "
        f"VALUES ({q(slug)},{q(fname)},{q(ctitle[:200])},{num},{q(r2key)}) "
        f"ON CONFLICT(novel_slug,filename) DO UPDATE SET "
        f"title=excluded.title,r2_key=excluded.r2_key,chapter_number=excluded.chapter_number "
        f"WHERE chapters.r2_key = {old_sql} OR chapters.r2_key = excluded.r2_key;"
    )

def build_chapter_stats_sql(slug: str, with_count: bool = True) -> str:
    """Câu UPDATE chạy SAU khi đã ghi chapters (cùng công thức với Worker
    CHAPTER_COUNT_SQL). Ghi lại updated_at để Worker tính lại số chương/tên
    chương mới nhất đang nhớ theo (slug, updated_at) — lệnh INSERT novels ở
    đầu migrate_novel() chạy TRƯỚC khi có chương mới nên không đủ."""
    count_sql = (
        ",chapter_count=(SELECT COUNT(DISTINCT CASE WHEN c.chapter_number > 0 "
        "THEN c.chapter_number END) FROM chapters c WHERE c.novel_slug=novels.slug)"
        if with_count else ""
    )
    # Giữ đúng định dạng updated_at mà lệnh INSERT novels của script này dùng
    # (isoformat giờ máy) để không làm lệch thứ tự "Mới cập nhật".
    return (f"UPDATE novels SET updated_at={q(datetime.now().isoformat())}{count_sql} "
            f"WHERE slug={q(slug)};")


def refresh_novel_chapter_stats(slug: str) -> bool:
    """Cập nhật novels.chapter_count (migration 014) + updated_at. Production
    chưa chạy migration 014 → lệnh có chapter_count lỗi "no such column": lùi về
    chỉ ghi updated_at, KHÔNG coi là lỗi sync (chương đã ghi xong)."""
    if d1_file(build_chapter_stats_sql(slug)):
        print("  ✅ chapter_count → D1")
        return True
    print("  ⚠️  Không ghi được chapter_count (chưa chạy migration 014?) — chỉ cập nhật updated_at")
    return d1_file(build_chapter_stats_sql(slug, with_count=False))


def update_novel_sync(slug: str, last_chapter: int, last_filename: str, total_synced: int):
    """Cập nhật trạng thái sync sau khi hoàn tất. Merge vào entry cũ (không
    ghi đè toàn bộ) để không làm mất `glossary_snapshot` (xem [E05]) hay các
    field khác đã lưu trong cùng 1 lượt chạy trước khi hàm này được gọi."""
    state = load_sync_state()
    entry = state.get(slug, {}) or {}
    entry.update({
        "last_synced_at":      datetime.now().isoformat(),
        "last_chapter_number": last_chapter,
        "last_filename":       last_filename,
        "total_synced":        total_synced,
    })
    state[slug] = entry
    save_sync_state(state)
    print(f"  💾 Sync state saved → last chapter: {last_chapter}, total: {total_synced}")


def get_glossary_snapshot(slug: str) -> dict:
    """[E05] Bản glossary chung gần nhất mà local & remote từng thấy giống
    nhau (lưu lại sau mỗi lần merge/sync thành công) — dùng làm "base" cho
    three-way merge, cho phép phân biệt "term bị XÓA" với "term chưa từng
    có" và tránh phục sinh term đã xóa khi merge lần sau."""
    return (load_sync_state().get(slug, {}) or {}).get('glossary_snapshot', {}) or {}


def save_glossary_snapshot(slug: str, glossary: dict):
    state = load_sync_state()
    entry = state.get(slug, {}) or {}
    entry['glossary_snapshot'] = glossary
    state[slug] = entry
    save_sync_state(state)


class GlossaryFetchError(Exception):
    """[E05] R2 glossary download/parse thất bại THẬT SỰ (mạng, JSON hỏng,
    wrangler crash) — PHẢI phân biệt với "object chưa từng tồn tại" (hợp lệ,
    trả {}). Caller (migrate_novel) bắt lỗi này để bỏ qua toàn bộ bước đồng
    bộ glossary lần chạy này (không merge, không ghi đè R2/D1), tránh hiểu
    nhầm lỗi tải thành "glossary trống" rồi xóa mất dữ liệu online."""


def r2_get_glossary(slug: str) -> dict:
    """Tải file glossary.json từ R2. Trả {} khi object THỰC SỰ CHƯA TỒN TẠI
    (chưa từng upload glossary cho slug này — hợp lệ, không phải lỗi). Với
    MỌI lỗi khác (network, JSON hỏng, wrangler lỗi không rõ nguyên nhân) ném
    GlossaryFetchError thay vì âm thầm trả {} — xem GlossaryFetchError."""
    with tempfile.NamedTemporaryFile(suffix='.json', delete=False) as tmp:
        tmp_path = tmp.name
    try:
        r = run_safe([get_wrangler(), 'r2', 'object', 'get',
                      f"{R2_BUCKET}/{slug}/glossary.json", f"--file={tmp_path}", '--remote'])
        if r.returncode == 0:
            try:
                with open(tmp_path, 'r', encoding='utf-8') as f:
                    return json.load(f)
            except (json.JSONDecodeError, OSError) as e:
                raise GlossaryFetchError(f"glossary.json trên R2 lỗi định dạng: {e}") from e
        stderr_low = (r.stderr or '').lower()
        not_found_markers = ('does not exist', 'no such key', 'not found', 'object not found')
        if any(m in stderr_low for m in not_found_markers):
            return {}
        raise GlossaryFetchError(
            f"Không tải được glossary từ R2 (rc={r.returncode}): "
            f"{(r.stderr or r.stdout or '').strip()[:200]}"
        )
    except GlossaryFetchError:
        raise
    except Exception as e:
        raise GlossaryFetchError(f"Lỗi không xác định khi tải glossary R2: {e}") from e
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)


_MISSING = object()


def merge_glossary_three_way(base: dict, local: dict, remote: dict):
    """[E05] Three-way merge glossary dựa trên `base` (bản chung gần nhất 2
    bên từng đồng nhất — xem get_glossary_snapshot/save_glossary_snapshot).

    - Term chỉ đổi (hoặc bị XÓA) ở 1 bên so với base → lấy giá trị của bên đã
      đổi, kể cả khi đó là XÓA (không có trong bên đó nữa) — tombstone tự
      nhiên: term đã xóa ở 1 bên sẽ KHÔNG bị bên còn lại "phục sinh" miễn bên
      còn lại không tự thêm/sửa lại term đó.
    - Term đổi khác nhau ở CẢ HAI bên so với base (true conflict) → KHÔNG tự
      chọn bên thắng: giữ tạm giá trị local (sẽ được ghi lại novel.json/D1
      lượt này) nhưng liệt kê vào `conflicts` để log/báo cáo rõ ràng, cần rà
      thủ công.
    - base rỗng (lần đầu sync, chưa từng có snapshot chung): term chỉ ở 1 bên
      được coi là "bên đó vừa thêm" (không phải xóa, vì base không có gì để
      xóa) nên tự động được giữ lại — vẫn dùng chung logic ở trên (b=MISSING
      khớp với vế "không đổi so với base" của bên còn lại).

    Trả (merged: dict, conflicts: list[dict])."""
    merged = {}
    conflicts = []
    for term in set(base) | set(local) | set(remote):
        b = base.get(term, _MISSING)
        l = local.get(term, _MISSING)
        r = remote.get(term, _MISSING)
        if l == r:
            if l is not _MISSING:
                merged[term] = l
            continue
        if l == b:
            # Chỉ remote đổi (hoặc xóa so với base) → lấy remote.
            if r is not _MISSING:
                merged[term] = r
            continue
        if r == b:
            # Chỉ local đổi (hoặc xóa so với base) → lấy local.
            if l is not _MISSING:
                merged[term] = l
            continue
        # Cả 2 khác base VÀ khác nhau → conflict thật.
        conflicts.append({
            'term': term,
            'base': None if b is _MISSING else b,
            'local': None if l is _MISSING else l,
            'remote': None if r is _MISSING else r,
        })
        if l is not _MISSING:
            merged[term] = l
    return merged, conflicts

def migrate_synopsis(slug: str, dry_run=False, skip_r2=False, skip_d1=False) -> bool:
    """
    Sync synopsis.md của slug lên R2 và ghi phần đầu (2000 ký tự) vào D1.
    Tạo synopsis.md từ tools/epub_to_chapters.py nếu chưa có.
    """
    synopsis_path = NOVELS_DIR / slug / "synopsis.md"
    if not synopsis_path.exists():
        print(f"  ⚠️  Không có synopsis.md cho {slug}. Chạy epub_to_chapters.py --synopsis-only trước.")
        return False

    synopsis_text = synopsis_path.read_text(encoding='utf-8').strip()
    if not synopsis_text:
        print(f"  ⚠️  synopsis.md trống cho {slug}")
        return False

    # Loại bỏ heading "# Giới Thiệu" nếu có
    lines = synopsis_text.split('\n')
    if lines and lines[0].startswith('#'):
        synopsis_text = '\n'.join(lines[1:]).strip()

    # R2: upload synopsis.md
    if not skip_r2:
        ok_r2 = r2_put(synopsis_path, f"{slug}/synopsis.md", dry_run)
        ok_icon = '✅' if ok_r2 else '❌'
        print(f"  {ok_icon} synopsis.md ({len(synopsis_text)} ký tự) → R2")

    # D1: ghi 2000 ký tự đầu làm preview nhanh
    if not skip_d1:
        preview = synopsis_text[:2000].replace("'", "''")
        sql = f"UPDATE novels SET synopsis = '{preview}' WHERE slug = '{slug}';"
        ok_d1 = d1_file(sql, dry_run)
        ok_icon = '✅' if ok_d1 else '❌'
        print(f"  {ok_icon} synopsis preview (2000 ký tự) → D1")

    return True

# ── Wrangler ──────────────────────────────────────────────────────────────────

def get_wrangler():
    ext = '.cmd' if os.name == 'nt' else ''
    local = os.path.join(os.getcwd(), 'node_modules', '.bin', f'wrangler{ext}')
    if os.path.exists(local):
        return [local]
    return [f'npx{ext}', '-y', 'wrangler']

def run_safe(args: list) -> subprocess.CompletedProcess:
    if isinstance(args[0], list):
        args = args[0] + args[1:]
    return subprocess.run(args, capture_output=True, text=True, encoding='utf-8')

def d1_file(sql: str, dry_run=False) -> bool:
    if dry_run:
        print(f"    [DRY-D1] {sql[:60].strip()}...")
        return True
    require_cloud_writes()
    with tempfile.NamedTemporaryFile(mode='w', suffix='.sql', encoding='utf-8', delete=False) as f:
        f.write(sql + "\n")
        tmp = f.name
    try:
        r = run_safe([get_wrangler(), 'd1', 'execute', D1_DB_NAME, '--remote', f'--file={tmp}'])
        if r.returncode != 0:
            for line in r.stderr.splitlines():
                if 'WARNING' not in line and line.strip():
                    print(f"    [D1-ERR] {line.strip()}")
            return False
        return True
    finally:
        os.unlink(tmp)

def r2_exists(key: str) -> bool:
    """Kiểm tra file đã có trong R2 chưa — dùng để skip khi resume."""
    r = run_safe([get_wrangler(), 'r2', 'object', 'get',
                  f"{R2_BUCKET}/{key}", '--file=/dev/null', '--remote'])
    return r.returncode == 0

def r2_put(local: Path, key: str, dry_run=False) -> bool:
    if dry_run:
        return True
    require_cloud_writes()
    r = run_safe([get_wrangler(), 'r2', 'object', 'put',
                  f"{R2_BUCKET}/{key}", '--file', str(local.resolve()), '--remote'])
    if r.returncode != 0:
        err_msg = r.stderr.strip() or r.stdout.strip()
        print(f"    [R2-ERR] {key[:60]}: Code={r.returncode}, Err={err_msg}")
        return False
    return True

def r2_get_json(key: str) -> dict:
    """Đọc 1 object JSON từ R2 — trả về {} nếu không tồn tại/lỗi. Dùng bởi
    build_and_upload_bundles() (MỚI, thử nghiệm) để đọc manifest.json cũ
    trước khi merge thêm entries mới, tránh mất mapping đã có."""
    with tempfile.NamedTemporaryFile(suffix='.json', delete=False) as tmp:
        tmp_path = tmp.name
    try:
        r = run_safe([get_wrangler(), 'r2', 'object', 'get',
                      f"{R2_BUCKET}/{key}", f"--file={tmp_path}", '--remote'])
        if r.returncode == 0:
            with open(tmp_path, encoding='utf-8') as f:
                return json.load(f)
        return {}
    except Exception as e:
        print(f"    [R2-json-ERR] Không thể đọc {key}: {e}")
        return {}
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

def _next_bundle_index(manifest: dict) -> int:
    """
    [MỚI — dùng bởi build_and_upload_bundles(), tránh bug ghi đè bundle cũ]
    ================================================================
    Tính batch_index BẮT ĐẦU cho lượt build_and_upload_bundles() hiện tại,
    dựa trên state ĐÃ CÓ trong manifest (đọc từ R2), KHÔNG tính từ 0.

    Lý do: khi chạy incremental (vd `--from-chapter N` / `--smart-sync`),
    `files` truyền vào build_and_upload_bundles() chỉ chứa các chương MỚI
    (không phải toàn bộ chương của truyện). Nếu cứ `enumerate(...)` bắt đầu
    batch_index từ 0 mỗi lần gọi, R2 key "<slug>/bundles/bundle-0000.json"
    của lượt sync mới sẽ GHI ĐÈ lên bundle-0000.json của lượt sync trước
    (vốn đang chứa các chương ĐẦU truyện) → mất dữ liệu các chương đó, dù
    manifest.json vẫn trỏ filename cũ tới bundle-0000.json → tra cứu sẽ
    miss vì bundle giờ chỉ còn chương mới nhất.

    Cách tính: lấy toàn bộ GIÁ TRỊ (bundle R2 key, vd "slug/bundles/bundle-0007.json")
    hiện có trong manifest, trích số thứ tự lớn nhất bằng regex
    `bundle-(\\d+)\\.json`, trả về max_index + 1. Nếu manifest rỗng (lần đầu
    sync novel này với --batch-upload) → trả về 0 như hành vi cũ.
    """
    max_index = -1
    pattern = re.compile(r'bundle-(\d+)\.json')
    for bundle_key in manifest.values():
        m = pattern.search(str(bundle_key))
        if m:
            idx = int(m.group(1))
            if idx > max_index:
                max_index = idx
    return max_index + 1


def build_and_upload_bundles(slug: str, files: list, bundle_size: int, dry_run=False) -> bool:
    """
    [MỚI — CHẾ ĐỘ THỬ NGHIỆM, opt-in qua --batch-upload]
    ================================================================
    ⚠️ TÍNH NĂNG NÀY CHƯA TỪNG ĐƯỢC TEST VỚI R2 THẬT. Chỉ chạy khi ai đó
    chủ động thêm cờ --batch-upload trên dòng lệnh (mặc định KHÔNG bật).
    Job cron hàng ngày (tools/auto_check_lanh_chua.py) KHÔNG truyền cờ này
    nên hành vi sync hàng ngày hiện tại không đổi.

    Gộp `files` (danh sách Path đã sort theo chapter_number) thành nhiều
    object JSON, mỗi object chứa tối đa `bundle_size` chương, thay vì PUT
    từng chương 1 lượt request riêng như r2_put() mặc định. Mục đích: giảm
    số lượt R2 request khi 1 novel có hàng nghìn chương (R2 tính phí/giới hạn
    theo số request, gộp lại giúp tiết kiệm đáng kể).

    Cấu trúc mỗi bundle (R2 key: "<slug>/bundles/bundle-NNNN.json"):
        { "<b64_encoded_filename>": "<toàn bộ nội dung markdown chương>", ... }
    Key dùng CHÍNH XÁC base64 url-safe của filename, KHÔNG kèm tiền tố
    "b64_" (xem filename_to_bundle_key()) — phải trùng khớp với cách
    src/index.js tự tính lại encoded key để tra cứu ngược (getChapterFromBundle).

    Đồng thời ghi/merge "<slug>/bundles/manifest.json" ánh xạ
    filename -> bundle R2 key, để Worker biết chương nằm trong bundle nào
    mà không phải tải & quét hết mọi bundle của truyện.

    Dữ liệu CŨ (upload theo r2_put từng chương, r2_key kiểu "<slug>/b64_...")
    KHÔNG bị đụng tới — hàm này chỉ ghi thêm object mới, không xóa/sửa gì
    trên các chương đã upload theo cách cũ.
    """
    manifest_key = f"{slug}/bundles/manifest.json"
    # LUÔN đọc manifest thật từ R2 (kể cả khi dry_run) — để (a) preview số
    # entries chính xác cộng dồn với dữ liệu cũ thật sự có, và (b)
    # _next_bundle_index() tính đúng offset bundle tiếp theo dựa trên state
    # thật, tránh bug ghi đè bundle cũ khi chạy incremental (xem docstring
    # _next_bundle_index()). Việc ĐỌC không ảnh hưởng gì tới R2 nên an toàn
    # để gọi cả trong dry-run; chỉ phần GHI (r2_put) mới bị gate theo dry_run.
    manifest = r2_get_json(manifest_key)

    ok_bundles = 0
    fail_bundles = 0
    total = len(files)
    start_index = _next_bundle_index(manifest)

    for offset, i in enumerate(range(0, total, bundle_size)):
        batch_index = start_index + offset
        batch = files[i:i + bundle_size]
        bundle_r2_key = f"{slug}/bundles/bundle-{batch_index:04d}.json"
        bundle_data = {}

        for fp in batch:
            fname = fp.name
            try:
                content = fp.read_text(encoding='utf-8')
            except Exception as e:
                print(f"    [bundle-ERR] Không đọc được {fname}: {e}")
                return False
            bundle_data[filename_to_bundle_key(fname)] = content
            manifest[fname] = bundle_r2_key

        if dry_run:
            names_preview = ', '.join(f.name[:30] for f in batch[:3])
            more = '...' if len(batch) > 3 else ''
            print(f"    [DRY-BUNDLE] {bundle_r2_key} ← {len(bundle_data)} chương "
                  f"({names_preview}{more})")
            ok_bundles += 1
            continue

        with tempfile.NamedTemporaryFile(mode='w', suffix='.json', encoding='utf-8', delete=False) as f:
            json.dump(bundle_data, f, ensure_ascii=False)
            tmp_path = f.name
        try:
            ok = r2_put(Path(tmp_path), bundle_r2_key, dry_run=False)
        finally:
            os.unlink(tmp_path)

        if ok:
            ok_bundles += 1
            print(f"    ✅ {bundle_r2_key} ({len(bundle_data)} chương)")
        else:
            fail_bundles += 1
            print(f"    ❌ {bundle_r2_key} upload thất bại")

    if fail_bundles:
        return False
    ok_m = True
    if dry_run:
        print(f"    [DRY-BUNDLE] manifest.json sẽ có {len(manifest)} entries (chưa ghi)")
    else:
        with tempfile.NamedTemporaryFile(mode='w', suffix='.json', encoding='utf-8', delete=False) as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)
            man_tmp = f.name
        try:
            ok_m = r2_put(Path(man_tmp), manifest_key, dry_run=False)
        finally:
            os.unlink(man_tmp)
        print(f"  {'✅' if ok_m else '❌'} manifest.json ({len(manifest)} entries) → R2")

    print(f"  📦 Batch-upload (THỬ NGHIỆM): {ok_bundles} bundle(s) OK, {fail_bundles} lỗi "
          f"(bundle_size={bundle_size})")
    return fail_bundles == 0 and ok_m

# ── Helpers ───────────────────────────────────────────────────────────────────

def filename_to_r2key(slug: str, filename: str) -> str:
    """base64 url-safe encode filename — tránh ký tự đặc biệt trong R2 key.
    KHÔNG đổi hàm này (dùng bởi luồng upload từng-chương mặc định, đang chạy
    production) — xem filename_to_bundle_key() bên dưới cho encoding riêng
    của chế độ --batch-upload (MỚI, thử nghiệm)."""
    encoded = base64.urlsafe_b64encode(filename.encode('utf-8')).decode('ascii')
    return f"{slug}/b64_{encoded}"


def filename_to_bundle_key(filename: str) -> str:
    """
    [MỚI — dùng riêng cho chế độ --batch-upload, KHÔNG dùng cho luồng cũ]
    base64 url-safe encode filename, bỏ padding '=' cuối chuỗi — dùng làm key
    bên trong bundle JSON.

    QUAN TRỌNG: phải trùng khớp byte-for-byte với cách src/index.js tự tính
    lại encoded key từ filename (hàm getChapterFromBundle) để tra cứu ngược
    nội dung chương trong bundle. JS dùng btoa() rồi
    .replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'') — tức LOẠI BỎ
    padding '=' cuối, khác với base64.urlsafe_b64encode() mặc định của Python
    (vẫn giữ '='). Vì vậy hàm này CHỦ ĐỘNG strip '=' để hai bên khớp nhau.
    KHÔNG dùng hàm này cho filename_to_r2key() (luồng cũ, đang chạy production)
    vì sẽ đổi giá trị r2_key hiện có.
    """
    encoded = base64.urlsafe_b64encode(filename.encode('utf-8')).decode('ascii')
    return encoded.rstrip('=')

def q(s) -> str:
    return "'" + str(s).replace("'", "''") + "'"

def is_source_catalog(path: Path) -> bool:
    """True nếu catalog.json là catalog NGUỒN (mục có url trang gốc) hoặc đọc
    không được — loại này không bao giờ được đẩy lên R2 làm chỉ mục."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return True
    return not isinstance(data, list) or any(isinstance(c, dict) and c.get("url") for c in data)


def get_title(fp: Path) -> str:
    try:
        text = fp.read_text(encoding='utf-8')
        from tools.publish_qa_gate import extract_clean_chapter_title
        return extract_clean_chapter_title(text, fallback_title=fp.stem.replace('_VI', '').replace('-', ' '))
    except Exception:
        pass
    return fp.stem.replace('_VI', '').replace('-', ' ')

def chinese_to_arabic(cn_str: str) -> int:
    cn_num = {
        '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
        '十': 10, '百': 100, '千': 1000, '廿': 20, '卅': 30
    }
    clean_str = ""
    for char in cn_str:
        if char in cn_num:
            clean_str += char
    if not clean_str:
        return 0
    val = 0
    temp = 0
    for char in clean_str:
        num = cn_num[char]
        if num == 10:
            if temp == 0:
                temp = 1
            val += temp * 10
            temp = 0
        elif num == 100:
            if temp == 0:
                temp = 1
            val += temp * 100
            temp = 0
        elif num == 1000:
            if temp == 0:
                temp = 1
            val += temp * 1000
            temp = 0
        else:
            temp = num
    val += temp
    return val

def get_chapter_number(title: str, filename: str) -> int:
    """
    Extract chapter number — số frontend dùng để navigate.

    Ưu tiên:
    1. Filename bắt đầu bằng 第N章 → lấy N (chapter thật, tiếng Trung)
    2. Filename bắt đầu bằng số (01_, 02_) + title có 'Chương N' → lấy N
    3. Title có 'Chương N' và filename KHÔNG phải tiếng Trung thuần → lấy N
    4. Còn lại (author notes, lời tác giả) → 0
    """
    # Case 1: 第N章... (Arabic) hoặc 第[Hán]章 (Chinese) — chapter thật
    m = re.match(r'^第(\d+)章', filename)
    if m:
        return int(m.group(1))

    m_cn = re.match(r'^第([一二三四五六七八九十百千廿卅]+)章', filename)
    if m_cn:
        return chinese_to_arabic(m_cn.group(1))

    # Case 2: 01_chuong-1_... — numbered Vietnamese filename
    m = re.match(r'^(\d+)_', filename)
    if m:
        mt = re.search(r'[Cc]hương\s*(\d+)', title)
        if mt:
            return int(mt.group(1))

    # Case 3: title có số chương, filename không phải tiếng Trung thuần
    mt = re.search(r'(?:第(\d+)章|[Cc]hapter\s*(\d+)|[Cc]hương\s*(\d+))', title)
    if mt:
        # Filename bắt đầu bằng tiếng Trung (không phải 第N章 / 第[Hán]章) → author note split
        if re.match(r'^[一-鿿㐀-䶿]', filename):
            return 0
        return int(mt.group(1) or mt.group(2) or mt.group(3))

    return 0

def is_split_part(filename: str) -> bool:
    """File dạng xxx-N_VI.md (split part)."""
    return bool(re.search(r'-\d+_VI\.md$', filename))

def has_merged_version(filename: str, all_names: set) -> bool:
    """Kiểm tra xem split part đã có merged version chưa."""
    merged = re.sub(r'-\d+(_VI\.md)$', r'\1', filename)
    return merged != filename and merged in all_names

def get_effective_files(trans_dir: Path) -> list:
    """
    Lấy danh sách files hợp lệ:
    - Loại bỏ split parts (-N_VI.md) nếu đã có merged version
    - Sort theo chapter_number rồi theo filename
    """
    all_files = [f for f in trans_dir.iterdir() if f.suffix == '.md']
    all_names = {f.name for f in all_files}

    effective = [
        f for f in all_files
        if not (is_split_part(f.name) and has_merged_version(f.name, all_names))
    ]

    # Sort: chapter thật (num>0) trước, author notes (num=0) sau, trong cùng nhóm sort theo filename
    def sort_key(fp):
        title = get_title(fp)
        num = get_chapter_number(title, fp.name)
        return (0 if num > 0 else 1, num, fp.name)

    return sorted(effective, key=sort_key)

# ── Migration ─────────────────────────────────────────────────────────────────

def migrate_novel(slug: str, dry_run=False, skip_r2=False, skip_d1=False, limit=None, resume=False,
                   from_chapter=None, extra_files=None, batch_upload=False, bundle_size=50,
                   skip_qa_gate=False):
    if not dry_run:
        require_cloud_writes()
    novel_dir = NOVELS_DIR / slug
    nj        = novel_dir / "novel.json"
    trans_dir = novel_dir / "translated"

    if not nj.exists():
        print(f"  [skip] {slug}: không có novel.json")
        return

    data  = json.load(open(nj, encoding='utf-8'))
    title = data.get('title', slug)
    print(f"\n📚 {title} ({slug})")

    # ── [E05] Đồng bộ glossary với R2 bằng three-way merge + tombstone ──────
    # KHÔNG dùng lỗi tải remote như "glossary trống" (r2_get_glossary ném
    # GlossaryFetchError cho mọi lỗi thật, chỉ trả {} khi object thực sự chưa
    # tồn tại) — nếu tải lỗi, bỏ qua toàn bộ bước sync glossary lượt này
    # (không merge, không ghi đè R2 ở bước 2 bên dưới) để không xóa mất dữ
    # liệu online do hiểu nhầm.
    glossary_fetch_failed = False
    if not skip_r2 and not dry_run:
        print("  🔄 Đang kiểm tra & đồng bộ glossary từ R2...")
        try:
            remote_gloss = r2_get_glossary(slug)
        except GlossaryFetchError as e:
            glossary_fetch_failed = True
            print(f"  ⚠️  Lỗi tải glossary từ R2 ({e}) — BỎ QUA đồng bộ glossary "
                  f"lượt này (không merge, không ghi đè R2) để tránh mất dữ liệu.")
        else:
            local_gloss = data.get('glossary', {}) or {}
            base_snapshot = get_glossary_snapshot(slug)
            merged_gloss, conflicts = merge_glossary_three_way(base_snapshot, local_gloss, remote_gloss)
            if conflicts:
                print(f"  ⚠️  GLOSSARY CONFLICT — {len(conflicts)} thuật ngữ bị sửa "
                      f"khác nhau ở local và remote kể từ lần đồng bộ chung gần nhất, "
                      f"cần rà thủ công (giữ tạm giá trị local):")
                for c in conflicts[:10]:
                    print(f"      • {c['term']!r}: base={c['base']!r} local={c['local']!r} remote={c['remote']!r}")
                if len(conflicts) > 10:
                    print(f"      ... và {len(conflicts) - 10} thuật ngữ khác")
            if merged_gloss != local_gloss:
                data['glossary'] = merged_gloss
                with open(nj, 'w', encoding='utf-8') as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                print(f"  💾 Đã merge glossary 3 chiều với R2 (tổng cộng {len(merged_gloss)} terms)")
            # Lưu snapshot MỚI (kết quả merge) làm "base" chung cho lần sync sau —
            # dùng để phân biệt xóa thật với chưa từng có ở lượt kế tiếp.
            save_glossary_snapshot(slug, merged_gloss)

    # ── 1. Novel metadata → D1 ──────────────────────────────────────────
    novel_sql = (
        f"INSERT INTO novels (slug,title,original_title,author,genre,"
        f"source_url,last_translated_url,last_chapter_number,total_chapters,"
        f"glossary,glossary_count,translation_style,notes,updated_at) VALUES ("
        f"{q(slug)},{q(title)},"
        f"{q(data.get('original_title',''))},"
        f"{q(data.get('author',''))},"
        f"{q(data.get('genre',''))},"
        f"{q(data.get('source_url',''))},"
        f"{q(data.get('last_translated_url',''))},"
        f"{data.get('last_chapter_number',0)},"
        f"{data.get('total_chapters',0)},"
        f"'{{}}',{len(data.get('glossary', {}) or {})},{q(data.get('translation_style',''))},"
        f"{q(str(data.get('notes',''))[:400])},"
        f"{q(datetime.now().isoformat())}"
        f") ON CONFLICT(slug) DO UPDATE SET "
        f"title=excluded.title,last_chapter_number=excluded.last_chapter_number,"
        f"total_chapters=excluded.total_chapters,glossary_count=excluded.glossary_count,updated_at=excluded.updated_at;"
    )
    if not skip_d1:
        ok = d1_file(novel_sql, dry_run)
        print(f"  {'✅' if ok else '❌'} Novel metadata → D1")
        if not ok:
            return False
    else:
        print(f"  [skip-d1] Novel metadata")

    # ── 2. Glossary → R2 ────────────────────────────────────────────────
    glossary = data.get('glossary', {})
    if glossary and not skip_r2 and glossary_fetch_failed:
        # [E05] Lỗi tải glossary remote lượt này — KHÔNG ghi đè glossary.json
        # trên R2 bằng bản local (có thể thiếu term remote-only do tải lỗi).
        print(f"  ⏭  Bỏ qua upload glossary lên R2 do lỗi tải remote lượt này "
              f"(tránh ghi đè nhầm — chạy lại khi hết lỗi mạng/quyền).")
    elif glossary and not skip_r2:
        with tempfile.NamedTemporaryFile(mode='w', suffix='.json',
                                         encoding='utf-8', delete=False) as f:
            json.dump(glossary, f, ensure_ascii=False, indent=2)
            gloss_tmp = f.name
        ok_g = r2_put(Path(gloss_tmp), f"{slug}/glossary.json", dry_run)
        os.unlink(gloss_tmp)
        print(f"  {'✅' if ok_g else '❌'} Glossary ({len(glossary)} terms) → R2")

    # ── 2b. EPUB → R2 (nếu đã build bằng tools/build_epub.py) ──────────
    epub_path = novel_dir / "book.epub"
    if epub_path.exists() and not skip_r2:
        ok_e = r2_put(epub_path, f"{slug}/book.epub", dry_run)
        print(f"  {'✅' if ok_e else '❌'} EPUB ({epub_path.stat().st_size // 1024} KB) → R2")

    # ── 2c. Synopsis → R2 + D1 (nếu đã chạy epub_to_chapters.py --synopsis-only) ──────
    synopsis_path = novel_dir / "synopsis.md"
    if synopsis_path.exists() and not skip_r2:
        migrate_synopsis(slug, dry_run=dry_run, skip_r2=skip_r2, skip_d1=skip_d1)

    # ── 2d. catalog.json → R2 ──────────────────────────────────────────
    # Chỉ đẩy catalog dạng CHỈ MỤC (filename/title/chapter_number). Catalog
    # NGUỒN (có url trang gốc) là danh sách để crawl, filename của nó không
    # tồn tại → đẩy lên sẽ đè chỉ mục thật trên R2 (mục lục hiện "Chương N"
    # trống tên + chương ảo 404). Chương đã dịch nằm ở D1, không cần file này.
    catalog_path = novel_dir / "catalog.json"
    if catalog_path.exists() and not skip_r2:
        if is_source_catalog(catalog_path):
            print("  ⏭️  Catalog nguồn (có url) — KHÔNG đẩy lên R2 để tránh đè chỉ mục")
        else:
            ok_c = r2_put(catalog_path, f"{slug}/catalog.json", dry_run)
            print(f"  {'✅' if ok_c else '❌'} Catalog → R2")

    # ── 3. Chapters ──────────────────────────────────────────────────────
    if not trans_dir.exists():
        print(f"  ⚠️  Không có translated/")
        return

    files = get_effective_files(trans_dir)

    # --from-chapter N: chapters từ N trở đi + extra_files (author notes mới từ smart-sync)
    if from_chapter is not None:
        new_chapters = [f for f in files
                        if get_chapter_number(get_title(f), f.name) >= from_chapter]
        new_notes    = extra_files or []
        files        = new_notes + new_chapters
        if new_notes:
            print(f"  📝 {len(new_notes)} author note(s) mới sẽ được sync")

    if limit:
        files = files[:limit]
    total = len(files)
    if total == 0:
        print(f"  ⚠️  Không có chapter nào")
        return

    story = sum(1 for f in files if get_chapter_number(get_title(f), f.name) > 0)
    notes = total - story
    resume_str = " [resume mode — skip existing]" if resume else ""
    print(f"  📖 {total} files ({story} chapters + {notes} author notes){resume_str}")

    # ── Batch-upload (MỚI — THỬ NGHIỆM, opt-in qua --batch-upload) ───────
    # Gộp toàn bộ `files` thành các bundle JSON (xem build_and_upload_bundles)
    # thay vì để vòng lặp D1 bên dưới PUT r2_put() từng chương riêng lẻ.
    # Nhánh này CHỈ chạy khi batch_upload=True được truyền chủ động từ CLI
    # (--batch-upload) — mặc định batch_upload=False nên job cron hiện tại
    # (tools/auto_check_lanh_chua.py, không truyền cờ này) không đi qua đây,
    # hành vi sync hàng ngày không đổi.
    # ⚠️ CHƯA test với R2 thật — cần chạy thử thủ công + kiểm tra kỹ trước
    # khi dùng cho production.
    if batch_upload and not skip_r2:
        print(f"  📦 [THỬ NGHIỆM] --batch-upload bật — gộp {total} chương thành "
              f"bundle JSON (bundle_size={bundle_size})")
        if not build_and_upload_bundles(slug, files, bundle_size, dry_run):
            return False

    ok_n = skip_n = fail_n = 0

    # Upload is additive; pruning requires a separate reviewed reconciliation.

    for i in range(0, total, BATCH_SIZE):
        batch = files[i : i + BATCH_SIZE]
        batch_names = [fp.name for fp in batch]
        sql_lines = []
        r2_batch  = []  # files cần upload R2 trong batch này
        expected  = {}  # fname -> (old_key, new_key) — chỉ chứa các file "at risk"
                        # (đã có row với r2_key KHÁC key mới sắp ghi) để verify sau commit

        # [E03] Đọc r2_key hiện có trước khi ghi — dùng làm "expected key" giống
        # Worker (src/index.js:syncNovelBatch dùng c.expected_r2_key). Nếu query
        # lỗi (None), KHÔNG có gì để guard — fallback về hành vi cũ (ghi không
        # điều kiện) nhưng cảnh báo rõ để biết lượt chạy này thiếu bảo vệ.
        existing_keys = {} if (dry_run or skip_d1) else get_r2_keys_for_filenames(slug, batch_names)
        guard_enabled = existing_keys is not None
        if not guard_enabled:
            print(f"    [conflict-check-WARN] Không đọc được r2_key hiện có cho batch "
                  f"{i//BATCH_SIZE + 1} — ghi KHÔNG có guard xung đột lượt này")
            existing_keys = {}

        for fp in batch:
            fname  = fp.name
            ctitle = get_title(fp)
            num    = get_chapter_number(ctitle, fname)
            if not skip_qa_gate:
                try:
                    from tools.publish_qa_gate import check_chapter_vi
                    qa = check_chapter_vi(
                        fp.read_text(encoding='utf-8', errors='replace'),
                        title=ctitle,
                        chapter_number=num,
                        min_chars=1,
                    )
                    if not qa["ok"]:
                        print(f"    🚫 [QA-GATE] Bỏ qua {fname}: {'; '.join(qa['issues'])}")
                        skip_n += 1
                        continue
                except Exception as qa_err:
                    print(f"    ⚠️ [QA-GATE] Lỗi kiểm tra {fname}: {qa_err}")
            r2key = (filename_to_r2key(slug, fname) if batch_upload else
                     f"{slug}/content/{hashlib.sha256(fp.read_bytes()).hexdigest()}.md")

            # Resume mode: skip nếu R2 đã có file này
            already_uploaded = resume and not skip_r2 and r2_exists(r2key)
            if already_uploaded:
                skip_n += 1

            old_key = existing_keys.get(fname)
            if guard_enabled and old_key and old_key != r2key:
                # Row đã tồn tại với r2_key KHÁC — nội dung đổi thật (re-dịch lại
                # 1 chương chẳng hạn). Cần verify sau khi commit để chắc không ai
                # ghi song song giữa lúc đọc và lúc ghi (xem post-verify bên dưới).
                expected[fname] = (old_key, r2key)

            if guard_enabled:
                sql_lines.append(build_chapter_upsert_sql(slug, fname, ctitle, num, r2key, old_key))
            else:
                sql_lines.append(
                    f"INSERT INTO chapters (novel_slug,filename,title,chapter_number,r2_key) "
                    f"VALUES ({q(slug)},{q(fname)},{q(ctitle[:200])},{num},{q(r2key)}) "
                    f"ON CONFLICT(novel_slug,filename) DO UPDATE SET "
                    f"title=excluded.title,r2_key=excluded.r2_key,chapter_number=excluded.chapter_number;"
                )
            if not already_uploaded:
                r2_batch.append((fp, r2key))

        # Nếu toàn bộ batch đã có trong R2 → skip D1 luôn
        if not sql_lines:
            end = min(i + BATCH_SIZE, total)
            if end % 200 == 0 or end == total:
                print(f"    → {end}/{total} ⏭ {skip_n} skipped")
            continue


        r2_ok_all = True
        if not skip_r2 and r2_batch:
            if batch_upload:
                # [THỬ NGHIỆM] Đã upload gộp qua build_and_upload_bundles() ở
                # trên — KHÔNG upload lại từng chương riêng lẻ (tránh
                # double-upload). D1 vẫn ghi r2_key kiểu cũ (từng-file) để giữ
                # nguyên schema/tương thích ngược, dù object đơn lẻ đó không
                # tồn tại trên R2 trong chế độ batch — Worker sẽ fallback sang
                # đọc từ bundle (xem getChapterFromBundle trong src/index.js).
                pass
            else:
                from concurrent.futures import ThreadPoolExecutor
                def _upload(item):
                    fp, r2key = item
                    return r2_put(fp, r2key, dry_run)

                with ThreadPoolExecutor(max_workers=8) as executor:
                    results = list(executor.map(_upload, r2_batch))
                    if not all(results):
                        r2_ok_all = False

        d1_ok = r2_ok_all and (skip_d1 or d1_file("\n".join(sql_lines), dry_run))

        # [E03] Verify: chỉ với các file "at risk" (đã tồn tại với r2_key khác
        # key mới) — đọc lại sau commit, so khớp key mong đợi. Nếu WHERE guard
        # chặn UPDATE do ai đó ghi song song, r2_key hiện tại sẽ KHÔNG khớp
        # r2key mới ta định ghi → phải báo CONFLICT rõ ràng, KHÔNG được tính
        # là thành công (giữ nguyên object R2 mới đã PUT — an toàn để retry).
        conflict_names = []
        if d1_ok and expected and not dry_run and not skip_d1:
            committed = get_r2_keys_for_filenames(slug, list(expected.keys()))
            if committed is None:
                print(f"    [conflict-verify-WARN] Không xác minh được kết quả ghi "
                      f"cho {len(expected)} chương thay đổi nội dung — coi là chưa "
                      f"chắc chắn, không tính thành công")
                conflict_names = list(expected.keys())
            else:
                for fname, (old_key, new_key) in expected.items():
                    if committed.get(fname) != new_key:
                        conflict_names.append(fname)

        if conflict_names:
            print(f"    ⚠️  CONFLICT (ghi đè đồng thời bị chặn, cần reconcile thủ "
                  f"công): {', '.join(conflict_names[:5])}"
                  + (f" (+{len(conflict_names)-5} khác)" if len(conflict_names) > 5 else ""))

        ok_this = len(sql_lines) - len(conflict_names) if d1_ok else 0
        fail_this = len(sql_lines) - ok_this
        ok_n += ok_this
        fail_n += fail_this

        end = min(i + BATCH_SIZE, total)
        if end % 100 == 0 or end == total or fail_n > 0:
            parts = [f"{end}/{total}"]
            if skip_n:  parts.append(f"⏭ {skip_n} skipped")
            if fail_n:  parts.append(f"❌ {fail_n} lỗi")
            else:       parts.append("✅")
            print(f"    → {' '.join(parts)}")

    if ok_n > 0 and not dry_run and not skip_d1:
        refresh_novel_chapter_stats(slug)

    summary = f"{ok_n} uploaded"
    if skip_n:  summary += f", {skip_n} skipped (already existed)"
    if fail_n:  summary += f", {fail_n} lỗi"
    print(f"  {'✅' if fail_n==0 else '⚠️ '} {summary}")

    # ── Lưu sync state tự động sau mỗi lần chạy thành công ───────────────
    if not dry_run and ok_n > 0 and fail_n == 0 and not skip_d1 and not skip_r2:
        max_chapter = max(
            (get_chapter_number(get_title(f), f.name) for f in files),
            default=0
        )
        last_file = files[-1].name if files else ""

        # Đếm tổng chapters đã sync (lấy từ state cũ + mới upload)
        indexed_names = get_synced_filenames(slug)
        if indexed_names is None:
            return False
        total_synced = len(indexed_names)

        update_novel_sync(slug, max_chapter, last_file, total_synced)
    return fail_n == 0

# ── Entry point ───────────────────────────────────────────────────────────────

# ── Bản dịch phụ (migration 016, --edition <code>) ───────────────────────────
# Một truyện có thể có nhiều bản dịch. Bản AI hiện có là bản mặc định ngầm định
# 'he-thong' (đi đường sync cũ). Bản khác đặt ở:
#   novels/<slug>/editions/<code>/edition.json   — name, translator, kind,
#                                                  license_note (BẮT BUỘC), published
#   novels/<slug>/editions/<code>/translated/*_VI.md
# và được gửi theo lô ≤ 25 chương / ≤ 2 MiB tới Worker POST /api/sync/edition
# (SYNC_KEY), dùng chung tools/sync_transport.send_chunk + ngân sách HACDAO_*.

EDITION_CODE_RE = re.compile(r'^[a-z0-9-]{1,40}$')
SLUG_RE = re.compile(r'^[a-z0-9-]{1,100}$')
DEFAULT_EDITION_CODE = 'he-thong'
EDITION_KINDS = ('ai', 'human', 'convert')
EDITION_CHUNK_SIZE = 25
EDITION_MAX_BYTES = 2 * 1024 * 1024
EDITION_SYNC_PATH = '/api/sync/edition'
DEFAULT_SYNC_HOST = 'hac-dao-truyen.nguyenbaosang1998.workers.dev'


def load_edition_meta(edition_dir: Path, code: str) -> dict:
    """Đọc + kiểm tra edition.json. Ném ValueError (thông điệp tiếng Việt) khi sai."""
    path = Path(edition_dir) / 'edition.json'
    if not path.exists():
        raise ValueError(f'Thiếu {path}')
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except Exception as exc:
        raise ValueError(f'{path} không phải JSON hợp lệ: {exc}') from exc
    if not isinstance(raw, dict):
        raise ValueError(f'{path} phải là object JSON')
    name = raw.get('name')
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 120:
        raise ValueError('edition.json: "name" bắt buộc, 1–120 ký tự')
    translator = raw.get('translator', '')
    if translator is None:
        translator = ''
    if not isinstance(translator, str) or len(translator) > 120:
        raise ValueError('edition.json: "translator" phải là chuỗi ≤ 120 ký tự')
    kind = raw.get('kind')
    if kind not in EDITION_KINDS:
        raise ValueError(f'edition.json: "kind" phải là một trong {", ".join(EDITION_KINDS)}')
    license_note = raw.get('license_note')
    if not isinstance(license_note, str) or not license_note.strip() or len(license_note.strip()) > 2000:
        raise ValueError('edition.json: "license_note" BẮT BUỘC (ghi rõ giấy phép/nguồn gốc, ≤ 2000 ký tự)')
    published = raw.get('published')
    if not isinstance(published, bool):
        raise ValueError('edition.json: "published" bắt buộc, true hoặc false')
    return {'code': code, 'name': name.strip(), 'translator': translator, 'kind': kind,
            'license_note': license_note.strip(), 'published': published}


def load_edition(slug: str, code: str, novels_dir: Path = None):
    """Trả (meta, chapters). chapters: [{filename,title,number,content}] theo thứ tự đọc."""
    if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug):
        raise ValueError(f'Slug không hợp lệ: {slug!r}')
    if not isinstance(code, str) or not EDITION_CODE_RE.fullmatch(code):
        raise ValueError(f'Mã bản dịch không hợp lệ: {code!r} (chỉ [a-z0-9-], 1–40 ký tự)')
    if code == DEFAULT_EDITION_CODE:
        raise ValueError(f'"{DEFAULT_EDITION_CODE}" là bản mặc định — sync bằng đường thường, không dùng --edition')
    edition_dir = Path(novels_dir or NOVELS_DIR) / slug / 'editions' / code
    meta = load_edition_meta(edition_dir, code)
    trans_dir = edition_dir / 'translated'
    if not trans_dir.is_dir():
        raise ValueError(f'Thiếu thư mục {trans_dir}')
    chapters = []
    for fp in get_effective_files(trans_dir):
        if not fp.name.endswith('_VI.md'):
            continue
        if len(fp.name) > 240 or fp.name in ('.', '..'):
            raise ValueError(f'Tên file quá dài/không hợp lệ: {fp.name[:60]}…')
        content = fp.read_text(encoding='utf-8')
        if not content.strip():
            raise ValueError(f'File rỗng: {fp.name}')
        title = get_title(fp)[:500]
        chapters.append({'filename': fp.name, 'title': title,
                         'number': get_chapter_number(title, fp.name), 'content': content})
    if not chapters:
        raise ValueError(f'{trans_dir} không có file *_VI.md nào')
    return meta, chapters


def build_edition_payloads(slug: str, meta: dict, chapters: list, chunk_size: int = EDITION_CHUNK_SIZE) -> list:
    """Chia lô ≤ chunk_size chương và ≤ 2 MiB JSON (UTF-8) mỗi lô — khớp giới hạn Worker."""
    payloads, current = [], []

    def size_of(items):
        return len(json.dumps({'slug': slug, 'edition': meta, 'chapters': items}, ensure_ascii=False).encode('utf-8'))

    for ch in chapters:
        if size_of([ch]) > EDITION_MAX_BYTES:
            raise ValueError(f'Chương {ch["filename"]} vượt 2 MiB, không gửi được')
        if current and (len(current) >= chunk_size or size_of(current + [ch]) > EDITION_MAX_BYTES):
            payloads.append({'slug': slug, 'edition': meta, 'chapters': current})
            current = []
        current.append(ch)
    if current:
        payloads.append({'slug': slug, 'edition': meta, 'chapters': current})
    return payloads


def estimate_edition_ops(payloads: list) -> dict:
    """Ước tính TỐI ĐA (lần đầu, mọi chương mới) theo cùng công thức send_chunk:
    R2 = 1 lượt ghi/chương; D1 ≈ 4 dòng/chương + 5/lô. Gửi lại cùng nội dung thực tế = 0 ghi."""
    n = sum(len(p['chapters']) for p in payloads)
    return {'chunks': len(payloads), 'chapters': n, 'r2_writes': n, 'd1_rows': 4 * n + 5 * len(payloads)}


def sync_edition(slug: str, code: str, dry_run: bool = False, novels_dir: Path = None,
                 host: str = None, sync_key: str = None, budget=None, send=None) -> bool:
    """Đọc + kiểm tra bản dịch rồi gửi từng lô. dry_run: chỉ in kế hoạch, KHÔNG gọi mạng."""
    try:
        meta, chapters = load_edition(slug, code, novels_dir)
        payloads = build_edition_payloads(slug, meta, chapters)
    except ValueError as exc:
        print(f'❌ [{slug}/{code}] {exc}')
        return False
    est = estimate_edition_ops(payloads)
    numbers = [c['number'] for c in chapters if c['number'] > 0]
    print(f'📚 [{slug}] Bản dịch "{meta["name"]}" ({code}, {meta["kind"]}, '
          f'{"published" if meta["published"] else "ẨN"}): {len(chapters)} chương'
          + (f' (số {min(numbers)}–{max(numbers)})' if numbers else ''))
    print(f'   Giấy phép: {meta["license_note"][:120]}')
    print(f'   {est["chunks"]} lô → tối đa ~{est["r2_writes"]} lượt ghi R2, ~{est["d1_rows"]} dòng ghi D1')
    if dry_run:
        print('   (dry-run: không gửi gì)')
        return True
    if send is None:
        from tools.sync_transport import send_chunk as send
    conn = None
    written = 0
    try:
        for i, payload in enumerate(payloads, 1):
            result, conn = send(conn, payload, host=host, sync_key=sync_key, budget=budget, path=EDITION_SYNC_PATH)
            if not result.get('success'):
                print(f'❌ [{slug}/{code}] Lô {i}/{len(payloads)} thất bại: {result.get("error")}')
                return False
            written += len(payload['chapters'])
            print(f'   ✅ Lô {i}/{len(payloads)} ({written}/{len(chapters)} chương)')
        return True
    finally:
        if conn:
            conn.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--slug')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--skip-r2', action='store_true', help='Bỏ qua upload R2, chỉ update D1')
    ap.add_argument('--skip-d1', action='store_true', help='Bỏ qua D1, chỉ upload R2')
    ap.add_argument('--resume', action='store_true',
                    help='Bỏ qua file đã có trong R2, chỉ upload phần còn thiếu')
    ap.add_argument('--from-chapter', type=int, dest='from_chapter',
                    help='Chỉ sync chapters từ số N trở đi (nhanh, không check R2)')
    ap.add_argument('--smart-sync', action='store_true', dest='smart_sync',
                    help='Tự động đọc sync state, chỉ upload chapters mới hơn lần sync trước')
    ap.add_argument('--status', action='store_true',
                    help='Xem trạng thái sync hiện tại của tất cả novels')
    ap.add_argument('--set-synced', action='store_true', dest='set_synced',
                    help='Đánh dấu toàn bộ local files là đã synced (dùng khi đã sync thủ công trước đó)')
    ap.add_argument('--limit', type=int, help='Giới hạn số file (để test)')
    ap.add_argument('--novels-dir', help='Thư mục chứa novels (mặc định: novels)')
    ap.add_argument('--synopsis', action='store_true',
                    help='Sync synopsis.md lên R2 + D1 (dùng sau khi chạy epub_to_chapters.py)')
    ap.add_argument('--batch-upload', action='store_true', dest='batch_upload',
                    help='[MỚI — THỬ NGHIỆM, opt-in, MẶC ĐỊNH TẮT] Gộp nhiều chương liên '
                         'tiếp thành 1 object JSON duy nhất (R2 key: <slug>/bundles/bundle-NNNN.json) '
                         'thay vì PUT từng chương riêng lẻ, giảm số lượt R2 request. '
                         'KHÔNG dùng cờ này cho job cron/production khi chưa test kỹ thủ công '
                         '(chưa từng chạy với R2 thật) — xem docstring build_and_upload_bundles().')
    ap.add_argument('--bundle-size', type=int, default=50, dest='bundle_size',
                    help='Số chương gộp trong 1 bundle JSON khi bật --batch-upload (mặc định 50)')
    ap.add_argument('--edition', metavar='CODE',
                    help='Đẩy BẢN DỊCH PHỤ novels/<slug>/editions/<CODE>/ (edition.json + translated/*_VI.md) '
                         'qua Worker POST /api/sync/edition (cần --slug, HACDAO_SYNC_KEY, '
                         'HACDAO_ALLOW_CLOUD_WRITES=true, ngân sách HACDAO_*). Dùng kèm --dry-run để xem trước.')
    ap.add_argument('--skip-qa-gate', action='store_true', dest='skip_qa_gate',
                    help='Bỏ qua cổng kiểm duyệt tiếng Việt trước khi upload chương (chỉ dùng cho ngoại lệ)')
    args = ap.parse_args()

    if args.novels_dir:
        global NOVELS_DIR
        NOVELS_DIR = Path(args.novels_dir)

    if args.dry_run:
        print("🔍 DRY RUN\n")

    # --edition: đường riêng qua Worker API, không dùng wrangler/D1 trực tiếp.
    if args.edition:
        if not args.slug:
            ap.error('--edition cần --slug')
        if args.dry_run:
            ok = sync_edition(args.slug, args.edition, dry_run=True)
        else:
            try:
                require_cloud_writes()
            except RuntimeError as exc:
                raise SystemExit(f'❌ {exc}')
            sync_key = os.environ.get('HACDAO_SYNC_KEY', '')
            if not sync_key:
                raise SystemExit('❌ Thiếu HACDAO_SYNC_KEY')
            from tools.sync_budget import budget_from_env
            ok = sync_edition(args.slug, args.edition, host=os.getenv('HACDAO_SYNC_HOST', DEFAULT_SYNC_HOST),
                              sync_key=sync_key, budget=budget_from_env())
        if not ok:
            raise SystemExit(1)
        return

    # --synopsis: chỉ sync synopsis, không làm gì khác
    if getattr(args, 'synopsis', False):
        slugs = [args.slug] if args.slug else [
            d.name for d in NOVELS_DIR.iterdir()
            if d.is_dir() and (d / "synopsis.md").exists()
        ]
        print(f"📄 Synopsis sync cho {len(slugs)} novel(s)...\n")
        for slug in slugs:
            migrate_synopsis(slug, dry_run=args.dry_run,
                             skip_r2=args.skip_r2, skip_d1=args.skip_d1)
        print("\n🎉 Xong synopsis sync!")
        return

    # --set-synced: cập nhật state từ local files, không upload gì
    if args.set_synced:
        slugs = [args.slug] if args.slug else [
            d.name for d in NOVELS_DIR.iterdir()
            if d.is_dir() and (d / "novel.json").exists()
        ]
        for slug in slugs:
            trans_dir = NOVELS_DIR / slug / "translated"
            if not trans_dir.exists():
                print(f"  [skip] {slug}: không có translated/")
                continue
            files = get_effective_files(trans_dir)
            max_chap  = max((get_chapter_number(get_title(f), f.name) for f in files), default=0)
            last_file = files[-1].name if files else ""
            update_novel_sync(slug, max_chap, last_file, len(files))
            print(f"  ✅ {slug}: marked {len(files)} files synced, last chapter {max_chap}")
        return

    # --status: chỉ xem state, không làm gì
    if args.status:
        state = load_sync_state()
        if not state:
            print("Chưa có sync state nào. Chạy migrate lần đầu trước.")
            return
        print("📊 Sync State:\n")
        for slug, info in state.items():
            # Đếm total files local hiện tại
            trans_dir = NOVELS_DIR / slug / "translated"
            local_total = len([f for f in trans_dir.iterdir() if f.suffix == '.md']) if trans_dir.exists() else 0
            local_effective = len(get_effective_files(trans_dir)) if trans_dir.exists() else 0
            new_count = local_effective - info.get('total_synced', 0)
            print(f"  📚 {slug}")
            print(f"     Last sync   : {info.get('last_synced_at','?')[:19]}")
            print(f"     Last chapter: {info.get('last_chapter_number','?')}")
            print(f"     Synced      : {info.get('total_synced','?')} files")
            print(f"     Local now   : {local_effective} files (raw: {local_total})")
            if new_count > 0:
                print(f"     ⚠️  Chưa sync: ~{new_count} files mới")
            else:
                print(f"     ✅ Đã sync đầy đủ")
            print()
        return

    r = run_safe([get_wrangler(), 'whoami'])
    if r.returncode != 0:
        print("[!] Wrangler chưa login.")
        sys.exit(1)
    for line in r.stdout.splitlines():
        if line.strip():
            print(f"✅ {line.strip()}")
            break

    slugs = [args.slug] if args.slug else [
        d.name for d in NOVELS_DIR.iterdir()
        if d.is_dir() and (d / "novel.json").exists()
    ]
    if not args.slug:
        print(f"📦 {len(slugs)} novels: {', '.join(slugs)}\n")

    failed = []
    for slug in slugs:
        from_chapter   = args.from_chapter
        extra_files    = []   # author notes mới cần sync thêm

        # --smart-sync: tự đọc state + query D1 để detect mọi file mới
        if args.smart_sync and from_chapter is None:
            info = get_novel_sync_info(slug)
            if info:
                last_chap = info.get('last_chapter_number', 0)
                last_sync = info.get('last_synced_at', '?')[:19]
                from_chapter = last_chap + 1
                print(f"  🔄 Smart sync: last sync {last_sync}, chapter {last_chap} → chapters từ {from_chapter}")

                # Detect author notes mới: query D1 lấy filenames đã có,
                # so sánh với local để tìm files num=0 chưa được sync
                print(f"  🔍 Kiểm tra author notes mới...")
                synced_names = get_synced_filenames(slug)
                if synced_names is not None:
                    trans_dir = NOVELS_DIR / slug / "translated"
                    all_local = get_effective_files(trans_dir)
                    # Author notes local chưa có trong D1
                    extra_files = [
                        f for f in all_local
                        if get_chapter_number(get_title(f), f.name) == 0
                        and f.name not in synced_names
                    ]
                    if extra_files:
                        print(f"  📝 Phát hiện {len(extra_files)} author note(s) mới: "
                              + ", ".join(f.name[:40] for f in extra_files))
                    else:
                        print(f"  ✅ Không có author note mới")
                else:
                    print(f"  ⚠️  Không query được D1, bỏ qua check author notes")
            else:
                print(f"  ℹ️  Chưa có sync state cho {slug}, sync toàn bộ")

        result = migrate_novel(slug, dry_run=args.dry_run, skip_r2=args.skip_r2,
                      skip_d1=args.skip_d1, limit=args.limit, resume=args.resume,
                      from_chapter=from_chapter, extra_files=extra_files,
                      batch_upload=args.batch_upload, bundle_size=args.bundle_size,
                      skip_qa_gate=args.skip_qa_gate)

        if result is False:
            failed.append(slug)

    if failed:
        raise SystemExit("Sync failed: " + ", ".join(failed))
    print("\n🎉 Xong!")
    if not args.dry_run:
        print("👉 npm run deploy")

if __name__ == '__main__':
    main()
