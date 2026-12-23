#!/usr/bin/env python3
"""
Quét các chương có tiêu đề không dấu kiểu tên file (`0001_chuong 1 xuyen viet...`)
qua API công khai của site, rút dòng H1 `# Chương ...` tiếng Việt có dấu từ nội
dung chương và sinh các file SQL chia lô an toàn (`batch_0001.sql`, `rollback_0001.sql`)
kèm `refresh_chapter_counts.sql` đồng bộ lại cột `novels.chapter_count` bị lệch.

Chỉ đọc production (0 ghi D1/R2); áp lên D1 thủ công từng lô bằng wrangler.

Cách dùng:
  # Quét 1 bộ truyện cụ thể
  python3 tools/fix_chapter_titles_from_r2.py --slug cung-cao-lanh-nu-yeu-ton-vay-o-cung-mot-cho-ta-tot-hoang-nha --batch-size 500

  # Quét tất cả truyện đọc online đang có tiêu đề không dấu
  python3 tools/fix_chapter_titles_from_r2.py --all-online --batch-size 500 --workers 4
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.publish_qa_gate import extract_clean_chapter_title, is_ugly_chapter_title  # noqa: E402

DEFAULT_API_BASE = "https://hacdaotruyen.com"
UA = "HacDaoTitleFixer/1.1 (+https://hacdaotruyen.com)"


def sql_quote(val: str) -> str:
    return "'" + str(val).replace("'", "''") + "'"


class _RatePacer:
    """Giới hạn tốc độ request (rpm) để không chạm ngưỡng 120 req/phút của Worker."""

    def __init__(self, rpm: float = 0.0):
        self._interval = (60.0 / rpm) if rpm and rpm > 0 else 0.0
        self._lock = threading.Lock()
        self._next_at = 0.0

    def wait(self) -> None:
        if self._interval <= 0:
            return
        with self._lock:
            now = time.monotonic()
            if now < self._next_at:
                delay = self._next_at - now
                self._next_at += self._interval
            else:
                delay = 0.0
                self._next_at = now + self._interval
        if delay > 0:
            time.sleep(delay)


def fetch_json(url: str, timeout: int = 15, retries: int = 5, pacer: _RatePacer | None = None):
    last_err = None
    for attempt in range(retries + 1):
        if pacer is not None:
            pacer.wait()
        req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": UA})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code == 429 and attempt < retries:
                retry_after = 0
                try:
                    retry_after = int(e.headers.get("Retry-After") or 0)
                except (TypeError, ValueError):
                    retry_after = 0
                sleep_s = max(retry_after, 62) if retry_after >= 0 else 62
                time.sleep(min(sleep_s, 120))
                continue
            raise
        except Exception as e:
            last_err = e
            if attempt < retries:
                time.sleep(1.0 * (attempt + 1))
                continue
            raise
    raise last_err  # pragma: no cover


def discover_online_slugs(api_base: str, limit: int = 100, get_json=fetch_json) -> list[str]:
    """Trả về danh sách slug của các bộ truyện có chương đọc online (chapter_count > 0)."""
    base = api_base.rstrip("/")
    data = get_json(f"{base}/api/novels?sort=chapter_count&limit={limit}")
    items = data if isinstance(data, list) else (data.get("novels") or data.get("items") or [])
    return [
        str(n.get("slug") or "").strip()
        for n in items
        if int(n.get("chapter_count") or 0) > 0 and str(n.get("slug") or "").strip()
    ]


def scan_novel(
    api_base: str,
    slug: str,
    limit: int = 0,
    workers: int = 4,
    get_json=fetch_json,
    already_done: set[tuple[str, str]] | None = None,
    on_update=None,
) -> dict:
    """
    Quét 1 bộ truyện, trả về dict:
      {slug, total_chapters, ugly_found, updates: [...], errors: int}
    """
    base = api_base.rstrip("/")
    chapters = get_json(f"{base}/api/novels/{urllib.parse.quote(slug)}/chapters")
    if not isinstance(chapters, list):
        return {"slug": slug, "total_chapters": 0, "ugly_found": 0, "updates": [], "errors": 0}

    ugly = [c for c in chapters if is_ugly_chapter_title(c.get("title") or "")]
    if limit > 0:
        ugly = ugly[:limit]
    if already_done:
        ugly = [c for c in ugly if (slug, c.get("filename") or "") not in already_done]

    updates: list[dict] = []
    errors = 0

    def _fetch_one(ch: dict) -> dict | None:
        num = ch.get("chapter_number")
        fname = ch.get("filename") or ""
        old_title = ch.get("title") or ""
        detail = get_json(f"{base}/api/novels/{urllib.parse.quote(slug)}/chapters/{num}")
        content = detail.get("content") or ""
        new_title = extract_clean_chapter_title(content, fallback_title=old_title, chapter_num=num)
        if new_title and new_title != old_title:
            return {
                "slug": slug,
                "filename": fname,
                "chapter_number": num,
                "old_title": old_title,
                "new_title": new_title[:200],
            }
        return None

    max_workers = max(1, min(workers, 8))
    total_to_scan = len(ugly)
    started_at = time.monotonic()
    last_print_at = 0.0
    scanned = 0
    consecutive_503 = 0
    circuit_tripped = False
    is_tty = sys.stdout.isatty()

    def _render_bar(pct: float, width: int = 24) -> str:
        filled = int(round((pct / 100.0) * width))
        return "█" * filled + "░" * max(0, width - filled)

    def _log_progress(item: dict | None) -> None:
        nonlocal scanned, last_print_at
        scanned += 1
        now = time.monotonic()
        should_print = (
            scanned == 1
            or scanned == total_to_scan
            or (now - last_print_at) >= 1.2
        )
        if not should_print:
            return
        last_print_at = now
        elapsed = max(0.1, now - started_at)
        rate = scanned / elapsed
        eta_s = int((total_to_scan - scanned) / rate) if rate > 0 else 0
        eta_str = f"{eta_s // 60}m{eta_s % 60:02d}s" if eta_s >= 60 else f"{eta_s}s"
        sample = f" | {item['new_title'][:42]}" if item else ""
        pct = (scanned / total_to_scan) * 100.0 if total_to_scan else 100.0
        bar = _render_bar(pct)
        line = f"\r  [{bar}] {pct:5.1f}% ({scanned}/{total_to_scan}) ETA {eta_str}{sample}"
        if is_tty:
            end = "\n" if scanned == total_to_scan else ""
            print(f"{line:<115}", end=end, flush=True)
        else:
            print(line.lstrip("\r"), flush=True)

    if total_to_scan > 0:
        print(f"▶ Đang quét {slug}: {total_to_scan} chương cần chuẩn hoá...", flush=True)

    def _is_503(exc: Exception) -> bool:
        return isinstance(exc, urllib.error.HTTPError) and exc.code == 503

    if max_workers == 1 or len(ugly) <= 1:
        for ch in ugly:
            try:
                item = _fetch_one(ch)
                consecutive_503 = 0
                if item:
                    updates.append(item)
                    if on_update:
                        on_update(item)
                _log_progress(item)
            except Exception as exc:
                errors += 1
                _log_progress(None)
                if _is_503(exc):
                    consecutive_503 += 1
                    if consecutive_503 >= 8:
                        circuit_tripped = True
                        print(f"\n  ⏭️ Bỏ qua phần còn lại của {slug} (8 lỗi 503 liên tiếp — chương chưa có trên R2).", flush=True)
                        break
                else:
                    consecutive_503 = 0
                print(f"\n  [WARN] Không đọc được ch.{ch.get('chapter_number')} ({slug}): {exc}", flush=True)
    else:
        # Gửi từng đợt nhỏ 16 chương thay vì nộp cả nghìn chương 1 lúc để cầu chì 503 dừng ngay lập tức
        chunk_sz = max(max_workers * 4, 16)
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            for start_idx in range(0, len(ugly), chunk_sz):
                if circuit_tripped:
                    break
                batch = ugly[start_idx : start_idx + chunk_sz]
                futs = {pool.submit(_fetch_one, ch): ch for ch in batch}
                for fut in as_completed(futs):
                    ch = futs[fut]
                    try:
                        item = fut.result()
                        consecutive_503 = 0
                        if item:
                            updates.append(item)
                            if on_update:
                                on_update(item)
                        _log_progress(item)
                    except Exception as exc:
                        errors += 1
                        _log_progress(None)
                        if _is_503(exc):
                            consecutive_503 += 1
                            if consecutive_503 >= 8 and not circuit_tripped:
                                circuit_tripped = True
                                print(f"\n  ⏭️ Bỏ qua phần còn lại của {slug} (8 lỗi 503 liên tiếp — chương chưa có trên R2).", flush=True)
                        else:
                            consecutive_503 = 0
                        if not circuit_tripped:
                            print(f"\n  [WARN] Không đọc được ch.{ch.get('chapter_number')} ({slug}): {exc}", flush=True)

    updates.sort(key=lambda u: (u["chapter_number"] if u["chapter_number"] is not None else 0, u["filename"]))
    return {
        "slug": slug,
        "total_chapters": len(chapters),
        "ugly_found": len(ugly),
        "updates": updates,
        "errors": errors,
    }


def write_batched_sql(
    updates: list[dict],
    touched_slugs: list[str],
    out_dir: Path,
    batch_size: int = 500,
    prefix: str = "batch",
) -> dict:
    """
    Chia danh sách UPDATE thành các lô nhỏ `batch_0001.sql` + `rollback_0001.sql`,
    và sinh thêm `refresh_chapter_counts.sql` đồng bộ `novels.chapter_count`.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    size = max(1, int(batch_size))
    update_files: list[Path] = []
    rollback_files: list[Path] = []

    for idx in range(0, len(updates), size):
        chunk = updates[idx : idx + size]
        batch_no = idx // size + 1
        up_path = out_dir / f"{prefix}_{batch_no:04d}.sql"
        rb_path = out_dir / f"rollback_{batch_no:04d}.sql"
        up_lines = [f"-- Chuẩn hoá tiêu đề chương lô #{batch_no} ({len(chunk)} chương)"]
        rb_lines = [f"-- Rollback tiêu đề chương lô #{batch_no} ({len(chunk)} chương)"]
        for u in chunk:
            up_lines.append(
                f"UPDATE chapters SET title = {sql_quote(u['new_title'])} "
                f"WHERE novel_slug = {sql_quote(u['slug'])} AND filename = {sql_quote(u['filename'])} "
                f"AND title = {sql_quote(u['old_title'])};"
            )
            rb_lines.append(
                f"UPDATE chapters SET title = {sql_quote(u['old_title'])} "
                f"WHERE novel_slug = {sql_quote(u['slug'])} AND filename = {sql_quote(u['filename'])};"
            )
        up_path.write_text("\n".join(up_lines) + "\n", encoding="utf-8")
        rb_path.write_text("\n".join(rb_lines) + "\n", encoding="utf-8")
        update_files.append(up_path)
        rollback_files.append(rb_path)

    refresh_path = out_dir / "refresh_chapter_counts.sql"
    unique_slugs = sorted({s for s in touched_slugs if s})
    ref_lines = [f"-- Đồng bộ lại novels.chapter_count cho {len(unique_slugs)} truyện"]
    for s in unique_slugs:
        ref_lines.append(
            "UPDATE novels SET "
            "chapter_count = (SELECT COUNT(*) FROM chapters WHERE chapters.novel_slug = novels.slug AND chapters.chapter_number > 0), "
            "updated_at = datetime('now') "
            f"WHERE slug = {sql_quote(s)};"
        )
    refresh_path.write_text("\n".join(ref_lines) + "\n", encoding="utf-8")

    return {
        "update_files": update_files,
        "rollback_files": rollback_files,
        "refresh_file": refresh_path,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Sinh SQL chia lô chuẩn hoá tiêu đề chương không dấu từ H1 tiếng Việt")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--slug", help="Slug 1 bộ truyện cần quét")
    group.add_argument("--all-online", action="store_true", help="Tự quét tất cả truyện có chương đọc online")
    parser.add_argument("--extra-slugs", default="", help="Danh sách slug bổ sung cách nhau bởi dấu phẩy (vd bộ bị kẹt chapter_count=0)")
    parser.add_argument("--api-base", default=DEFAULT_API_BASE)
    parser.add_argument("--limit", type=int, default=0, help="Giới hạn số chương mỗi bộ (0 = tất cả)")
    parser.add_argument("--batch-size", type=int, default=500, help="Số câu UPDATE mỗi file SQL (mặc định 500)")
    parser.add_argument("--workers", type=int, default=4, help="Số luồng tải song song (1–8, mặc định 4)")
    parser.add_argument("--rpm", type=float, default=100.0, help="Giới hạn request/phút để không đụng 429 (mặc định 100, 0 = không giới hạn)")
    parser.add_argument("--resume", action="store_true", help="Tiếp tục từ checkpoint progress.jsonl trong --out-dir")
    parser.add_argument("--out-dir", default="out/fix_titles")
    args = parser.parse_args()

    pacer = _RatePacer(args.rpm)
    paced_get = lambda url: fetch_json(url, pacer=pacer)  # noqa: E731

    print("🔍 Đang tải danh sách truyện online từ API công khai (chỉ đọc)...", flush=True)
    slugs = [args.slug] if args.slug else discover_online_slugs(args.api_base, get_json=paced_get)
    # Ưu tiên quét các slug truyền thêm (--extra-slugs) trước
    extras = [s.strip() for s in args.extra_slugs.split(",") if s.strip()]
    slugs = extras + [s for s in slugs if s not in extras]
    print(f"📚 Tìm thấy {len(slugs)} bộ truyện cần kiểm tra (tốc độ {args.rpm:.0f} req/phút, resume={'ON' if args.resume else 'OFF'}).", flush=True)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    checkpoint_path = out_dir / "progress.jsonl"
    all_updates: list[dict] = []
    already_done: set[tuple[str, str]] = set()
    touched_slugs: list[str] = []
    if args.resume and checkpoint_path.exists():
        for line in checkpoint_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                u = json.loads(line)
                key = (u["slug"], u["filename"])
                if key not in already_done:
                    already_done.add(key)
                    all_updates.append(u)
                    if u["slug"] not in touched_slugs:
                        touched_slugs.append(u["slug"])
            except Exception:
                continue
        print(f"♻️ Resume: đã nạp sẵn {len(all_updates)} chương từ {checkpoint_path}")

    ckpt_lock = threading.Lock()

    def _record_update(item: dict) -> None:
        with ckpt_lock:
            with checkpoint_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

    total_errors = 0

    for slug in slugs:
        res = scan_novel(
            args.api_base,
            slug,
            limit=args.limit,
            workers=args.workers,
            get_json=paced_get,
            already_done=already_done if args.resume else None,
            on_update=_record_update,
        )
        total_errors += res["errors"]
        if res["ugly_found"] > 0 or res["updates"]:
            if slug not in touched_slugs:
                touched_slugs.append(slug)
            all_updates.extend(res["updates"])
            print(
                f"  • {slug}: +{len(res['updates'])}/{res['ugly_found']} chương mới chuẩn hoá "
                f"(tổng {res['total_chapters']} chương, lỗi={res['errors']})"
            )

    print(f"\nTổng kết: {len(all_updates)} chương cần sửa trên {len(touched_slugs)} bộ (ước tính ~{len(all_updates):,} D1 writes / 100.000 ngày).")
    for u in all_updates[:8]:
        print(f"    #{u['chapter_number']} [{u['slug']}]: {u['old_title']!r} -> {u['new_title']!r}")
    if len(all_updates) > 8:
        print(f"    ... và {len(all_updates) - 8} chương khác")

    if all_updates or touched_slugs:
        out = write_batched_sql(
            all_updates,
            touched_slugs,
            Path(args.out_dir),
            batch_size=args.batch_size,
            prefix=f"update_{args.slug}" if args.slug else "batch",
        )
        print(f"\nĐã sinh {len(out['update_files'])} file SQL cập nhật + rollback trong {args.out_dir}/")
        print(f"File đồng bộ chapter_count: {out['refresh_file']}")
        if out["update_files"]:
            print(f"Áp lô đầu tiên lên D1:\n  npx wrangler d1 execute hacdao-db --file={out['update_files'][0]} --remote")
    # Chỉ coi là lỗi exit 1 nếu KHÔNG xuất được chương nào (còn các chương 503 chưa có R2 chỉ bỏ qua an toàn)
    return 0 if (all_updates or total_errors == 0) else 1


if __name__ == "__main__":
    raise SystemExit(main())
