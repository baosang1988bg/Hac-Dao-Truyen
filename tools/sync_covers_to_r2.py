#!/usr/bin/env python3
"""
Đồng bộ ảnh bìa cho các truyện CÓ CHƯƠNG ĐỌC ONLINE (chapter_count > 0) lên R2
dưới key `covers/<slug>.<ext>` và sinh file SQL cập nhật `novels.cover_url = '/api/covers/<slug>'`.

Nguyên tắc an toàn:
- Mặc định chạy ở chế độ --dry-run (CHỈ kiểm tra, không ghi R2/D1).
- Chỉ xử lý truyện có chapter_count > 0 và cover_url đang là URL ngoài (http/https),
  tuyệt đối KHÔNG mirror ảnh bìa của 28.500 EPUB để bảo vệ dung lượng R2.
- Tôn trọng cầu chì ngân sách tools/sync_budget.py trước khi ghi R2.
- Sinh kèm file rollback SQL để hoàn tác tức thì nếu cần.

Cách dùng:
  python3 tools/sync_covers_to_r2.py --dry-run --limit 10
  python3 tools/sync_covers_to_r2.py --apply --limit 50 --out-dir out/covers_sync
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.sync_budget import SyncBudget, real_usage_from_env  # noqa: E402

SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
MAX_COVER_BYTES = 512 * 1024  # 512 KB / ảnh bìa
DEFAULT_API_BASE = "https://hacdaotruyen.com"
R2_BUCKET = "hacdao-chapters"


def sniff_image_ext(data: bytes) -> tuple[str, str] | None:
    """Nhận diện định dạng ảnh thật từ magic bytes → (ext, mime) hoặc None."""
    if len(data) < 12:
        return None
    if data[:3] == b"\xff\xd8\xff":
        return ("jpg", "image/jpeg")
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ("png", "image/png")
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ("webp", "image/webp")
    return None


def sql_quote(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def fetch_online_novels(api_base: str, limit: int = 200) -> list[dict]:
    """Lấy danh sách truyện có chương đọc online từ API công khai (chỉ đọc)."""
    url = f"{api_base.rstrip('/')}/api/novels?sort=chapter_count&limit={limit}"
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "HacDaoCoverSync/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    items = data if isinstance(data, list) else data.get("novels", data.get("items", []))
    out = []
    for n in items:
        slug = str(n.get("slug") or "").strip()
        cover = str(n.get("cover_url") or "").strip()
        ch_count = int(n.get("chapter_count") or 0)
        if ch_count <= 0 or not SLUG_RE.match(slug):
            continue
        if not re.match(r"^https?://", cover, re.I):
            continue
        out.append({"slug": slug, "title": n.get("title") or slug, "cover_url": cover, "chapter_count": ch_count})
    return out


def download_cover(url: str, timeout: int = 15) -> tuple[bytes, str, str]:
    """Tải ảnh bìa từ host ngoài, kiểm tra kích thước & magic bytes."""
    req = urllib.request.Request(url, headers={"Accept": "image/avif,image/webp,image/*,*/*;q=0.8"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = resp.read(MAX_COVER_BYTES + 1)
    if len(data) > MAX_COVER_BYTES:
        raise ValueError(f"Ảnh vượt quá {MAX_COVER_BYTES} bytes")
    detected = sniff_image_ext(data)
    if not detected:
        raise ValueError("Không nhận diện được định dạng ảnh hợp lệ (jpg/png/webp)")
    ext, mime = detected
    return data, ext, mime


def upload_cover_to_r2(local_path: Path, r2_key: str, content_type: str) -> None:
    cmd = [
        "npx", "wrangler", "r2", "object", "put",
        f"{R2_BUCKET}/{r2_key}",
        "--file", str(local_path),
        "--content-type", content_type,
        "--remote",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"wrangler r2 put failed: {res.stderr.strip() or res.stdout.strip()}")


def build_sql_files(entries: list[dict], out_dir: Path) -> tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    update_path = out_dir / "update_covers.sql"
    rollback_path = out_dir / "rollback_covers.sql"
    up_lines = ["-- Cập nhật cover_url sang R2 nội bộ (/api/covers/<slug>)"]
    rb_lines = ["-- Rollback cover_url về URL ngoài cũ"]
    for e in entries:
        slug = e["slug"]
        old_url = e["cover_url"]
        new_url = f"/api/covers/{slug}"
        up_lines.append(
            f"UPDATE novels SET cover_url = {sql_quote(new_url)}, updated_at = datetime('now') "
            f"WHERE slug = {sql_quote(slug)} AND cover_url = {sql_quote(old_url)};"
        )
        rb_lines.append(
            f"UPDATE novels SET cover_url = {sql_quote(old_url)}, updated_at = datetime('now') "
            f"WHERE slug = {sql_quote(slug)};"
        )
    update_path.write_text("\n".join(up_lines) + "\n", encoding="utf-8")
    rollback_path.write_text("\n".join(rb_lines) + "\n", encoding="utf-8")
    return update_path, rollback_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Đồng bộ ảnh bìa truyện đọc online lên R2")
    parser.add_argument("--api-base", default=DEFAULT_API_BASE)
    parser.add_argument("--slug", default="", help="Chỉ xử lý 1 slug cụ thể")
    parser.add_argument("--limit", type=int, default=50, help="Giới hạn số truyện mỗi lượt (mặc định 50)")
    parser.add_argument("--out-dir", default="out/covers_sync", help="Thư mục xuất file SQL cập nhật & rollback")
    parser.add_argument("--apply", action="store_true", help="Thực sự upload lên R2 (mặc định là dry-run)")
    parser.add_argument("--dry-run", action="store_true", help="Chỉ kiểm tra không ghi R2 (mặc định)")
    args = parser.parse_args()

    do_apply = bool(args.apply and not args.dry_run)
    novels = fetch_online_novels(args.api_base, limit=max(args.limit, 100))
    if args.slug:
        novels = [n for n in novels if n["slug"] == args.slug]
    novels = novels[: max(1, args.limit)]

    print(f"Tìm thấy {len(novels)} truyện đọc online có cover_url ngoài (mode={'APPLY' if do_apply else 'DRY-RUN'}).")
    if not novels:
        return 0

    if do_apply:
        if os.getenv("HACDAO_ALLOW_CLOUD_WRITES", "").lower() not in ("1", "true", "yes"):
            print("CHẶN: đặt HACDAO_ALLOW_CLOUD_WRITES=true để cho phép ghi R2.", file=sys.stderr)
            return 2
        budget = SyncBudget(
            ROOT / "tools" / ".cloud_sync_budget.json",
            r2_monthly_budget=int(os.getenv("HACDAO_R2_WRITE_BUDGET", "1000")),
            d1_daily_budget=int(os.getenv("HACDAO_D1_WRITE_BUDGET", "3000")),
            max_ops_per_run=int(os.getenv("HACDAO_MAX_OPS_PER_RUN", "3000")),
            real_usage=real_usage_from_env(),
        )
        ok, reason = budget.try_reserve(r2_ops=len(novels), d1_ops=0)
        if not ok:
            print(f"CHẶN ngân sách: {reason}", file=sys.stderr)
            return 2

    synced = []
    failed = []
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        for n in novels:
            slug = n["slug"]
            try:
                data, ext, mime = download_cover(n["cover_url"])
                r2_key = f"covers/{slug}.{ext}"
                if do_apply:
                    f = tmp_dir / f"{slug}.{ext}"
                    f.write_bytes(data)
                    upload_cover_to_r2(f, r2_key, mime)
                synced.append({**n, "r2_key": r2_key, "bytes": len(data), "mime": mime})
                print(f"  [OK] {slug} -> {r2_key} ({len(data) // 1024} KB, {mime})")
            except Exception as exc:
                failed.append({"slug": slug, "error": str(exc)})
                print(f"  [ERR] {slug}: {exc}")

    if synced:
        up, rb = build_sql_files(synced, Path(args.out_dir))
        print(f"\nĐã sinh SQL: {up} ({len(synced)} truyện) | Rollback: {rb}")
        if do_apply:
            print(f"Chạy tiếp để cập nhật D1:\n  npx wrangler d1 execute hacdao-db --file={up} --remote")

    print(f"Tổng kết: OK={len(synced)}, Lỗi={len(failed)}")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
