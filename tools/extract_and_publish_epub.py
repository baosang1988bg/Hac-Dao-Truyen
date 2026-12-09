#!/usr/bin/env python3
"""
tools/extract_and_publish_epub.py — Pipeline tách chương stateless từ kho EPUB sẵn có
trên Google Drive (hoặc file cục bộ) và công bố trực tiếp lên Cloudflare D1 + R2 qua
Worker API (/api/admin/sync-novel), KHÔNG lưu hàng chục nghìn file .md vào Git repo.

Đặc điểm an toàn:
  - Tải EPUB vào thư mục tạm (tự xóa trong khối finally), kiểm tra magic bytes ZIP
    (PK\\x03\\x04) và _validate_epub_archive() (chống zip bomb / zip slip / >200MB).
  - Chạy QA Gate tự động (qa_extracted_chapters) — fail-fast nếu có trùng số chương,
    quá nhiều chương rỗng, chương khổng lồ, sót chữ Hán >2% hoặc lỗi encoding.
  - Chia chunk động tối đa 25 chương VÀ <= 1.8 MiB UTF-8/request (dưới ngưỡng 2 MiB
    của Worker syncNovelBatch).
  - Không gửi synopsis trừ khi bật --update-synopsis; Worker ON CONFLICT(slug) DO NOTHING
    giữ nguyên 100% has_epub, drive_file_id, author, genre, views, rating trên D1.
  - Dùng tools/sync_transport.send_chunk + tools/sync_budget.budget_from_env() để tuân
    thủ cầu chì 80% Cloudflare Free Tier thật.

Ví dụ:
  # Kiểm duyệt QA 1 bộ từ Drive (0 ghi production, 0 lưu Git):
  python tools/extract_and_publish_epub.py --slug tru-tien --qa-only

  # Chạy thử chia chunk & ước tính ngân sách (0 ghi production):
  python tools/extract_and_publish_epub.py --slug tru-tien --from 1 --to 300 --dry-run

  # Công bố thật 1 dải chương (cần HACDAO_SYNC_KEY):
  python tools/extract_and_publish_epub.py --slug tru-tien --from 1 --to 300 --publish
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

if sys.stdout.encoding != 'utf-8':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.epub_to_chapters import (  # noqa: E402
    EpubValidationError,
    MAX_EPUB_COMPRESSED_BYTES,
    _validate_epub_archive,
    parse_epub,
    qa_extracted_chapters,
)

DEFAULT_SITE = 'https://hacdaotruyen.com'
DEFAULT_SYNC_HOST = 'hac-dao-truyen.nguyenbaosang1998.workers.dev'
DEFAULT_UPLOAD_STATE = ROOT / 'tools' / 'upload_state.json'
DEFAULT_STATE_FILE = ROOT / 'tools' / 'epub_extract_state.json'
USER_AGENT = 'HacDaoTruyen-EpubExtractor/1.0 (+https://hacdaotruyen.com)'

SLUG_RE = re.compile(r'^[a-z0-9-]+$')
ZIP_MAGIC = b'PK\x03\x04'
MAX_CHUNK_CHAPTERS = 25
MAX_CHUNK_BYTES = 1_800_000  # Dưới ngưỡng cứng 2 MiB của Worker syncNovelBatch
WORKER_HARD_MAX_BYTES = 2 * 1024 * 1024


class NonZipDownloadError(ValueError):
    """Phản hồi tải về không phải file ZIP/EPUB hợp lệ (vd trang cảnh báo HTML của Drive)."""


def fetch_json(url: str, *, timeout: int = 25) -> dict:
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def lookup_drive_id_in_upload_state(slug: str, upload_state_path: Path = DEFAULT_UPLOAD_STATE) -> str:
    """Tra drive_file_id của slug trong tools/upload_state.json (nếu có)."""
    if not upload_state_path or not upload_state_path.exists():
        return ''
    try:
        raw = json.loads(upload_state_path.read_text(encoding='utf-8'))
    except Exception:
        return ''
    uploaded = raw.get('uploaded') if isinstance(raw, dict) else None
    if not isinstance(uploaded, dict):
        return ''
    entry = uploaded.get(slug)
    if not isinstance(entry, dict):
        return ''
    files = entry.get('files') if isinstance(entry.get('files'), dict) else {}
    # Lưu ý: files['chapters']['id'] trong upload_state.json là file chapters.json,
    # KHÔNG phải file .epub → chỉ đọc từ key epub/book hoặc drive_file_id.
    for key in ('epub', 'book'):
        info = files.get(key)
        if isinstance(info, dict) and info.get('id'):
            return str(info['id']).strip()
    if entry.get('drive_file_id'):
        return str(entry['drive_file_id']).strip()
    return ''


def resolve_novel_source(
    slug: str,
    *,
    drive_file_id: str = '',
    upload_state_path: Path = DEFAULT_UPLOAD_STATE,
    site_origin: str = DEFAULT_SITE,
    fetch_json_fn=fetch_json,
    fetch_remote_meta: bool = True,
) -> tuple[str, dict]:
    """Xác định drive_file_id và metadata hiện có của truyện từ upload_state + API công khai."""
    resolved_id = (drive_file_id or '').strip()
    if not resolved_id:
        resolved_id = lookup_drive_id_in_upload_state(slug, upload_state_path)

    remote_meta: dict = {}
    if fetch_remote_meta and site_origin:
        try:
            data = fetch_json_fn(f"{site_origin.rstrip('/')}/api/novels/{slug}")
            if isinstance(data, dict):
                remote_meta = data
                if not resolved_id and data.get('drive_file_id'):
                    resolved_id = str(data['drive_file_id']).strip()
        except Exception:
            # Không chặn chạy offline/local nếu API công khai tạm không truy cập được
            pass

    return resolved_id, remote_meta


def is_valid_zip_file(path: Path) -> bool:
    try:
        with open(path, 'rb') as f:
            return f.read(4) == ZIP_MAGIC
    except OSError:
        return False


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def download_file_stream(
    url: str,
    dest: Path,
    *,
    max_bytes: int = MAX_EPUB_COMPRESSED_BYTES,
    timeout: int = 120,
    retries: int = 3,
    sleep_fn=time.sleep,
    urlopen_fn=urllib.request.urlopen,
) -> int:
    """Tải file stream ra đĩa, kiểm tra ngay magic bytes ZIP và giới hạn dung lượng."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    last_exc: Exception | None = None
    for attempt in range(retries):
        tmp_path = dest.with_suffix(dest.suffix + '.part')
        try:
            req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
            with urlopen_fn(req, timeout=timeout) as resp:
                first_chunk = resp.read(65536)
                if not first_chunk or not first_chunk.startswith(ZIP_MAGIC):
                    preview = first_chunk[:120].decode('utf-8', errors='replace').strip()
                    raise NonZipDownloadError(
                        f'Phản hồi từ {url} không phải file EPUB/ZIP hợp lệ (đầu phản hồi: {preview!r})'
                    )
                total = 0
                with open(tmp_path, 'wb') as out:
                    chunk = first_chunk
                    while chunk:
                        total += len(chunk)
                        if total > max_bytes:
                            raise EpubValidationError(
                                f'File tải về vượt quá giới hạn {max_bytes} bytes: {url}'
                            )
                        out.write(chunk)
                        chunk = resp.read(65536)
            tmp_path.replace(dest)
            return total
        except (NonZipDownloadError, EpubValidationError):
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            raise
        except urllib.error.HTTPError as exc:
            last_exc = exc
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            # Lỗi client cố định (400/401/403/404/410) -> không retry vô ích, cho fallback chạy ngay
            if exc.code not in (429, 500, 502, 503, 504):
                raise RuntimeError(f'HTTP {exc.code} khi tải EPUB từ {url}') from exc
            if attempt + 1 < retries:
                retry_after = exc.headers.get('Retry-After') if exc.headers else None
                delay = min(15, 2 ** attempt)
                if retry_after and retry_after.isdigit():
                    delay = min(60, max(delay, int(retry_after)))
                sleep_fn(delay)
        except Exception as exc:
            last_exc = exc
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            if attempt + 1 < retries:
                sleep_fn(min(15, 2 ** attempt))
    raise RuntimeError(f'Không tải được EPUB từ {url} sau {retries} lần thử: {last_exc}') from last_exc


def download_epub_for_slug(
    slug: str,
    dest: Path,
    *,
    drive_file_id: str = '',
    site_origin: str = DEFAULT_SITE,
    download_fn=download_file_stream,
) -> tuple[str, int]:
    """Tải EPUB theo thứ tự: Google Drive trực tiếp → fallback Worker /api/novels/:slug/epub."""
    candidates: list[tuple[str, str]] = []
    if drive_file_id:
        drive_url = f'https://drive.usercontent.google.com/download?id={drive_file_id}&export=download&confirm=t'
        candidates.append(('google_drive', drive_url))
    if site_origin:
        worker_url = f"{site_origin.rstrip('/')}/api/novels/{slug}/epub"
        candidates.append(('worker_epub', worker_url))

    if not candidates:
        raise ValueError(f'Không có nguồn tải EPUB cho {slug} (thiếu drive_file_id và site_origin)')

    errors: list[str] = []
    for source_name, url in candidates:
        try:
            size = download_fn(url, dest)
            return source_name, size
        except Exception as exc:
            errors.append(f'{source_name}: {exc}')
            continue
    raise RuntimeError(f'Tải EPUB thất bại cho {slug}: ' + ' | '.join(errors))


def slice_chapters(chapters: list[dict], first: int | None = None, last: int | None = None) -> list[dict]:
    """Lọc danh sách chương theo khoảng [first, last] (bao gồm 2 đầu)."""
    out: list[dict] = []
    for c in chapters:
        num = int(c['number'])
        if first is not None and num < first:
            continue
        if last is not None and num > last:
            continue
        out.append(c)
    return out


def format_chapter_for_sync(chap: dict) -> dict:
    """Chuẩn hóa 1 chương sang object hợp lệ cho POST /api/admin/sync-novel."""
    num = int(chap['number'])
    title = str(chap.get('title') or f'Chương {num}').strip()[:500]
    filename = str(chap.get('filename') or '').strip()
    if not filename or len(filename) > 240:
        raise ValueError(f'Filename không hợp lệ cho Chương {num}: {filename!r}')
    raw_content = str(chap.get('content') or '').strip()
    if not raw_content:
        raise ValueError(f'Nội dung rỗng cho Chương {num}')
    body = raw_content if raw_content.startswith('#') else f'# {title}\n\n{raw_content}'
    return {
        'filename': filename,
        'title': title,
        'number': num,
        'content': body,
    }


def _payload_bytes(payload: dict) -> int:
    return len(json.dumps(payload, ensure_ascii=False).encode('utf-8'))


def build_sync_chunks(
    slug: str,
    novel_meta: dict,
    chapters: list[dict],
    *,
    total_chapter_count: int,
    update_synopsis: bool = False,
    max_chapters: int = MAX_CHUNK_CHAPTERS,
    max_bytes: int = MAX_CHUNK_BYTES,
) -> list[dict]:
    """Chia danh sách chương thành các payload chunk hợp lệ (<= 25 chương & <= 1.8 MiB)."""
    if not chapters:
        return []
    if max_chapters < 1 or max_chapters > MAX_CHUNK_CHAPTERS:
        raise ValueError(f'max_chapters phải nằm trong 1..{MAX_CHUNK_CHAPTERS}')

    base_meta = {
        'slug': slug,
        'title': str(novel_meta.get('title') or slug).strip(),
        'original_title': str(novel_meta.get('original_title') or '').strip(),
        'author': str(novel_meta.get('author') or '').strip(),
        'genre': str(novel_meta.get('genre') or '').strip(),
        'drive_file_id': str(novel_meta.get('drive_file_id') or '').strip(),
        'total_chapter_count': max(int(total_chapter_count), len(chapters)),
    }
    synopsis_text = str(novel_meta.get('synopsis') or '').strip() if update_synopsis else ''

    formatted = [format_chapter_for_sync(c) for c in chapters]
    chunks: list[dict] = []
    current: list[dict] = []

    def make_payload(items: list[dict], is_first: bool) -> dict:
        p = dict(base_meta)
        p['is_first_chunk'] = is_first
        if is_first and synopsis_text:
            p['synopsis'] = synopsis_text
        p['chapters'] = items
        return p

    for item in formatted:
        is_first = len(chunks) == 0
        if not current:
            single_payload = make_payload([item], is_first)
            if _payload_bytes(single_payload) > WORKER_HARD_MAX_BYTES:
                raise ValueError(
                    f"Chương {item['number']} ({item['filename']}) đơn lẻ vượt giới hạn 2 MiB của Worker"
                )
            current.append(item)
            continue

        candidate = current + [item]
        if len(candidate) <= max_chapters and _payload_bytes(make_payload(candidate, is_first)) <= max_bytes:
            current = candidate
        else:
            chunks.append(make_payload(current, is_first))
            next_is_first = False
            single_payload = make_payload([item], next_is_first)
            if _payload_bytes(single_payload) > WORKER_HARD_MAX_BYTES:
                raise ValueError(
                    f"Chương {item['number']} ({item['filename']}) đơn lẻ vượt giới hạn 2 MiB của Worker"
                )
            current = [item]

    if current:
        chunks.append(make_payload(current, len(chunks) == 0))

    return chunks


def load_extract_state(path: Path = DEFAULT_STATE_FILE) -> dict:
    if not path or not path.exists():
        return {'version': 1, 'novels': {}}
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(data, dict) and isinstance(data.get('novels'), dict):
            return data
    except Exception:
        pass
    return {'version': 1, 'novels': {}}


def save_extract_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')


def merge_synced_ranges(existing: list[list[int]] | None, new_numbers: list[int]) -> list[list[int]]:
    """Gộp danh sách khoảng số chương đã đẩy thành các khoảng rời nhau tăng dần."""
    intervals: list[list[int]] = []
    for pair in existing or []:
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            a, b = int(pair[0]), int(pair[1])
            if a <= b:
                intervals.append([a, b])
    for n in sorted({int(x) for x in new_numbers if int(x) > 0}):
        intervals.append([n, n])
    if not intervals:
        return []
    intervals.sort(key=lambda it: (it[0], it[1]))
    merged: list[list[int]] = [intervals[0]]
    for a, b in intervals[1:]:
        if a <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return merged


def record_sync_progress(
    state: dict,
    *,
    slug: str,
    title: str,
    drive_file_id: str,
    epub_sha256: str,
    total_chapters: int,
    numbering_mode: str,
    synced_numbers: list[int],
    qa_ok: bool,
) -> dict:
    novels = state.setdefault('novels', {})
    prev = novels.get(slug) if isinstance(novels.get(slug), dict) else {}
    prev_ranges = prev.get('synced_ranges') if isinstance(prev.get('synced_ranges'), list) else []
    merged_ranges = merge_synced_ranges(prev_ranges, synced_numbers)
    synced_count = sum(b - a + 1 for a, b in merged_ranges)
    new_last = merged_ranges[-1][1] if merged_ranges else int(prev.get('last_synced_chapter') or 0)
    novels[slug] = {
        'title': title,
        'drive_file_id': drive_file_id,
        'epub_sha256': epub_sha256,
        'total_chapters': int(total_chapters),
        'numbering_mode': numbering_mode,
        'last_synced_chapter': new_last,
        'last_batch_range': [min(synced_numbers), max(synced_numbers)] if synced_numbers else prev.get('last_batch_range'),
        'synced_ranges': merged_ranges,
        'synced_chapters_count': synced_count,
        'qa_ok': bool(qa_ok),
        'updated_at': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
    }
    return state


def print_qa_report(slug: str, parsed: dict, qa: dict, *, samples: int = 3) -> None:
    stats = parsed.get('stats') or {}
    status_icon = '✅ PASS' if qa['ok'] else '❌ FAIL'
    print(f'\n==================== QA EPUB: {slug} ({status_icon}) ====================')
    print(f"  Tên truyện (OPF) : {parsed.get('title') or '(trống)'}")
    print(f"  Tác giả (OPF)    : {parsed.get('author') or '(trống)'}")
    print(f"  Synopsis         : {len(parsed.get('synopsis') or ''):,} ký tự")
    print(f"  Số chương tách   : {qa['total_chapters']:,} (spine docs: {stats.get('raw_spine_docs', '?')}, "
          f"mode={stats.get('numbering_mode', '?')}, split_merged={stats.get('split_merged_count', 0)})")
    print(f"  Độ dài (ký tự)   : min={qa['min_chars']:,} | median={qa['median_chars']:,} | max={qa['max_chars']:,} | tổng={qa['total_chars']:,}")
    print(f"  CJK ratio        : {qa['cjk_ratio']:.3%} | mojibake={len(qa['mojibake_chapters'])} | watermark_leftover={len(qa['watermark_leftover_chapters'])}")
    if qa['errors']:
        print('  ❌ LỖI CHẶN CỨNG:')
        for e in qa['errors']:
            print(f'     - {e}')
    if qa['warnings']:
        print('  ⚠️ CẢNH BÁO:')
        for w in qa['warnings']:
            print(f'     - {w}')

    chapters = parsed.get('chapters') or []
    if samples > 0 and chapters:
        idxs = sorted({0, len(chapters) // 2, len(chapters) - 1})[:samples]
        print('  📄 MẪU CHƯƠNG (đầu / giữa / cuối):')
        for idx in idxs:
            c = chapters[idx]
            snippet = (c.get('content') or '').replace('\n', ' ')[:140]
            print(f"     - #{c['number']} | {c['title'][:60]} | file={c['filename']} | {len(c['content']):,} chars")
            print(f'       "{snippet}..."')


def build_novel_meta(slug: str, parsed: dict, remote_meta: dict, drive_file_id: str) -> dict:
    """Gộp metadata ưu tiên remote D1 (đã fix sạch) rồi mới tới OPF."""
    title = str(remote_meta.get('title') or parsed.get('title') or slug).strip()
    author = str(remote_meta.get('author') or parsed.get('author') or '').strip()
    genre = str(remote_meta.get('genre') or ', '.join(parsed.get('subjects') or [])).strip()
    original_title = str(remote_meta.get('original_title') or '').strip()
    synopsis = str(parsed.get('synopsis') or '').strip()
    return {
        'slug': slug,
        'title': title,
        'original_title': original_title,
        'author': author,
        'genre': genre,
        'drive_file_id': drive_file_id or str(remote_meta.get('drive_file_id') or '').strip(),
        'synopsis': synopsis,
    }


def publish_chunks(
    chunks: list[dict],
    *,
    host: str,
    sync_key: str,
    budget,
    send_chunk_fn=None,
) -> tuple[bool, list[int], str]:
    """Đẩy tuần tự các chunk qua Worker API, trả về (ok, danh sách số chương đã đẩy, lỗi)."""
    if send_chunk_fn is None:
        from tools.sync_transport import send_chunk
        send_chunk_fn = send_chunk

    synced_numbers: list[int] = []
    conn = None
    try:
        for idx, payload in enumerate(chunks, start=1):
            ch_nums = [c['number'] for c in payload['chapters']]
            res, conn = send_chunk_fn(conn, payload, host=host, sync_key=sync_key, budget=budget)
            if not res.get('success'):
                err = str(res.get('error') or 'Lỗi không rõ khi sync chunk')
                print(f'❌ Chunk {idx}/{len(chunks)} (Ch.{ch_nums[0]}–{ch_nums[-1]}) thất bại: {err}')
                return False, synced_numbers, err
            synced_numbers.extend(ch_nums)
            print(f'✅ Chunk {idx}/{len(chunks)}: đã đẩy {len(ch_nums)} chương (Ch.{ch_nums[0]}–{ch_nums[-1]})')
        return True, synced_numbers, ''
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def run_pipeline(
    *,
    slug: str,
    mode: str = 'qa_only',
    epub_path: str | None = None,
    drive_file_id: str = '',
    first: int | None = None,
    last: int | None = None,
    update_synopsis: bool = False,
    force: bool = False,
    samples: int = 3,
    keep_temp: bool = False,
    site_origin: str = DEFAULT_SITE,
    sync_host: str | None = None,
    upload_state_path: Path = DEFAULT_UPLOAD_STATE,
    state_file: Path = DEFAULT_STATE_FILE,
    json_out: Path | None = None,
    fetch_remote_meta: bool = True,
) -> tuple[int, dict]:
    """Thực thi trọn quy trình tải → validate → parse → QA → (dry-run/publish)."""
    if not SLUG_RE.match(slug):
        raise ValueError(f'Slug không hợp lệ: {slug!r}')
    if mode not in ('qa_only', 'dry_run', 'publish'):
        raise ValueError(f'Mode không hợp lệ: {mode!r}')

    tmp_dir: Path | None = None
    try:
        resolved_id, remote_meta = resolve_novel_source(
            slug,
            drive_file_id=drive_file_id,
            upload_state_path=upload_state_path,
            site_origin=site_origin,
            fetch_remote_meta=fetch_remote_meta,
        )

        if epub_path:
            local_epub = Path(epub_path)
            if not local_epub.exists():
                raise FileNotFoundError(f'Không tìm thấy file EPUB cục bộ: {local_epub}')
            source_used = 'local_file'
            epub_size = local_epub.stat().st_size
        else:
            tmp_dir = Path(tempfile.mkdtemp(prefix=f'hacdao-epub-{slug}-'))
            local_epub = tmp_dir / f'{slug}.epub'
            print(f'⬇️  [{slug}] Đang tải EPUB tạm (drive_file_id={resolved_id or "none"})...')
            source_used, epub_size = download_epub_for_slug(
                slug,
                local_epub,
                drive_file_id=resolved_id,
                site_origin=site_origin,
            )
            print(f'📦 [{slug}] Đã tải {epub_size / (1024 * 1024):.2f} MB từ {source_used}')

        if not is_valid_zip_file(local_epub):
            raise NonZipDownloadError(f'File không phải ZIP/EPUB hợp lệ: {local_epub}')

        _validate_epub_archive(str(local_epub))
        epub_hash = sha256_file(local_epub)
        parsed = parse_epub(str(local_epub))
        all_chapters = parsed['chapters']
        qa = qa_extracted_chapters(all_chapters, stats=parsed.get('stats'))

        print_qa_report(slug, parsed, qa, samples=samples)

        novel_meta = build_novel_meta(slug, parsed, remote_meta, resolved_id)
        selected = slice_chapters(all_chapters, first, last)

        summary = {
            'slug': slug,
            'mode': mode,
            'source': source_used,
            'epub_bytes': epub_size,
            'epub_sha256': epub_hash,
            'drive_file_id': novel_meta['drive_file_id'],
            'title': novel_meta['title'],
            'author': novel_meta['author'],
            'stats': parsed.get('stats') or {},
            'qa': qa,
            'selected_count': len(selected),
            'selected_range': [selected[0]['number'], selected[-1]['number']] if selected else [],
        }

        def _flush_json() -> None:
            if json_out:
                json_out.parent.mkdir(parents=True, exist_ok=True)
                json_out.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

        if mode == 'qa_only':
            _flush_json()
            return (0 if qa['ok'] else 2), summary

        if not qa['ok'] and not force:
            _flush_json()
            print(f'⛔ [{slug}] QA Gate FAIL — chặn {mode}. Dùng --force nếu đã kiểm tra thủ công.')
            return 2, summary

        if not selected:
            _flush_json()
            print(f'ℹ️  [{slug}] Không có chương nào trong khoảng [{first}, {last}].')
            return 0, summary

        chunks = build_sync_chunks(
            slug,
            novel_meta,
            selected,
            total_chapter_count=len(all_chapters),
            update_synopsis=update_synopsis,
        )
        est_r2 = len(selected) + (1 if update_synopsis and novel_meta['synopsis'] else 0)
        est_d1 = 4 * len(selected) + 5 * len(chunks)
        max_chunk_kb = max(_payload_bytes(c) for c in chunks) / 1024
        print(
            f'📊 [{slug}] Chuẩn bị {len(chunks)} chunk cho {len(selected)} chương '
            f'(Ch.{selected[0]["number"]}–{selected[-1]["number"]}), '
            f'chunk lớn nhất={max_chunk_kb:.1f} KB, ước tính R2={est_r2} writes / D1={est_d1} writes.'
        )

        summary['chunks_count'] = len(chunks)
        summary['max_chunk_bytes'] = max(_payload_bytes(c) for c in chunks)
        summary['est_r2_writes'] = est_r2
        summary['est_d1_writes'] = est_d1

        if mode == 'dry_run':
            _flush_json()
            print(f'✅ [{slug}] DRY-RUN hoàn tất (0 ghi production).')
            return 0, summary

        # mode == 'publish'
        sync_key = os.getenv('HACDAO_SYNC_KEY', '').strip()
        if not sync_key:
            print('❌ Thiếu biến môi trường HACDAO_SYNC_KEY để đẩy lên Worker API.', file=sys.stderr)
            return 1, summary

        from tools.sync_budget import budget_from_env

        host = (sync_host or os.getenv('HACDAO_SYNC_HOST') or DEFAULT_SYNC_HOST).strip()
        budget = budget_from_env()
        ok, synced_nums, err = publish_chunks(chunks, host=host, sync_key=sync_key, budget=budget)
        if synced_nums:
            state = load_extract_state(state_file)
            record_sync_progress(
                state,
                slug=slug,
                title=novel_meta['title'],
                drive_file_id=novel_meta['drive_file_id'],
                epub_sha256=epub_hash,
                total_chapters=len(all_chapters),
                numbering_mode=(parsed.get('stats') or {}).get('numbering_mode', 'unknown'),
                synced_numbers=synced_nums,
                qa_ok=qa['ok'],
            )
            save_extract_state(state_file, state)
        summary['synced_count'] = len(synced_nums)
        summary['sync_error'] = err
        _flush_json()
        return (0 if ok else 1), summary
    finally:
        if tmp_dir and tmp_dir.exists() and not keep_temp:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--slug', required=True, help='Slug truyện (vd: tru-tien)')
    ap.add_argument('--epub-path', default=None, help='Đường dẫn file EPUB cục bộ (bỏ trống = tải từ Drive)')
    ap.add_argument('--drive-file-id', default='', help='Override Google Drive file ID')
    ap.add_argument('--from', dest='first', type=int, default=None, help='Số chương bắt đầu')
    ap.add_argument('--to', dest='last', type=int, default=None, help='Số chương kết thúc')

    mode_group = ap.add_mutually_exclusive_group()
    mode_group.add_argument('--qa-only', action='store_true', help='Chỉ tách & in báo cáo QA (mặc định, 0 ghi cloud)')
    mode_group.add_argument('--dry-run', action='store_true', help='Chạy QA + chia chunk + ước tính D1/R2 (0 ghi cloud)')
    mode_group.add_argument('--publish', action='store_true', help='Đẩy thật lên /api/admin/sync-novel')

    ap.add_argument('--update-synopsis', action='store_true', help='Cũng ghi đè synopsis.md lên R2 (mặc định: tắt)')
    ap.add_argument('--force', action='store_true', help='Bỏ qua lỗi QA chặn cứng khi dry-run/publish')
    ap.add_argument('--samples', type=int, default=3, help='Số chương mẫu in ra trong báo cáo QA (mặc định 3)')
    ap.add_argument('--keep-temp', action='store_true', help='Giữ file EPUB tạm sau khi chạy để debug')
    ap.add_argument('--site-origin', default=DEFAULT_SITE, help=f'URL web công khai (mặc định {DEFAULT_SITE})')
    ap.add_argument('--sync-host', default=None, help='Host Worker sync (mặc định HACDAO_SYNC_HOST)')
    ap.add_argument('--state-file', default=str(DEFAULT_STATE_FILE), help='File lưu tiến độ tách EPUB')
    ap.add_argument('--json-out', default=None, help='Ghi báo cáo QA/summary ra file JSON')
    ap.add_argument('--no-remote-meta', action='store_true', help='Không gọi API /api/novels/<slug> lấy metadata')

    args = ap.parse_args(argv)
    if args.publish:
        mode = 'publish'
    elif args.dry_run:
        mode = 'dry_run'
    else:
        mode = 'qa_only'

    try:
        code, _ = run_pipeline(
            slug=args.slug,
            mode=mode,
            epub_path=args.epub_path,
            drive_file_id=args.drive_file_id,
            first=args.first,
            last=args.last,
            update_synopsis=args.update_synopsis,
            force=args.force,
            samples=args.samples,
            keep_temp=args.keep_temp,
            site_origin=args.site_origin,
            sync_host=args.sync_host,
            state_file=Path(args.state_file),
            json_out=Path(args.json_out) if args.json_out else None,
            fetch_remote_meta=not args.no_remote_meta,
        )
        return code
    except (ValueError, FileNotFoundError, EpubValidationError, NonZipDownloadError, RuntimeError) as exc:
        print(f'❌ [{args.slug}] {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
