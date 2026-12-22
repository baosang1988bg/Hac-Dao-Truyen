#!/usr/bin/env python3
"""
Quét các chương có tiêu đề không dấu kiểu tên file (`0001_chuong 1 xuyen viet...`)
qua API công khai của site, rút dòng H1 `# Chương ...` tiếng Việt có dấu từ nội
dung chương và sinh file SQL `UPDATE chapters` + `rollback.sql` (chỉ đọc, an toàn).

Cách dùng:
  python3 tools/fix_chapter_titles_from_r2.py --slug cuop-cai-co-duyen-the-nao-con-mang-van-lan-tra-ve --limit 50
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.publish_qa_gate import extract_clean_chapter_title, is_ugly_chapter_title  # noqa: E402

DEFAULT_API_BASE = "https://hacdaotruyen.com"
UA = "HacDaoTitleFixer/1.0"


def sql_quote(val: str) -> str:
    return "'" + str(val).replace("'", "''") + "'"


def fetch_json(url: str, timeout: int = 15):
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def scan_novel(api_base: str, slug: str, limit: int = 100) -> list[dict]:
    base = api_base.rstrip("/")
    chapters = fetch_json(f"{base}/api/novels/{urllib.parse.quote(slug)}/chapters")
    if not isinstance(chapters, list):
        return []
    ugly = [c for c in chapters if is_ugly_chapter_title(c.get("title") or "")]
    ugly = ugly[: max(1, limit)]
    updates = []
    for ch in ugly:
        num = ch.get("chapter_number")
        fname = ch.get("filename") or ""
        old_title = ch.get("title") or ""
        try:
            detail = fetch_json(f"{base}/api/novels/{urllib.parse.quote(slug)}/chapters/{num}")
            content = detail.get("content") or ""
        except Exception as exc:
            print(f"  [WARN] Không đọc được ch.{num} ({slug}): {exc}")
            continue
        new_title = extract_clean_chapter_title(content, fallback_title=old_title, chapter_num=num)
        if new_title and new_title != old_title:
            updates.append({
                "slug": slug,
                "filename": fname,
                "chapter_number": num,
                "old_title": old_title,
                "new_title": new_title[:200],
            })
    return updates


def write_sql(updates: list[dict], out_dir: Path, slug: str) -> tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    up_path = out_dir / f"update_titles_{slug}.sql"
    rb_path = out_dir / f"rollback_titles_{slug}.sql"
    up_lines = [f"-- Chuẩn hoá tiêu đề chương cho {slug} ({len(updates)} chương)"]
    rb_lines = [f"-- Rollback tiêu đề chương cho {slug}"]
    for u in updates:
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
    return up_path, rb_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Sinh SQL chuẩn hoá tiêu đề chương không dấu từ H1 tiếng Việt")
    parser.add_argument("--slug", required=True, help="Slug bộ truyện cần quét")
    parser.add_argument("--api-base", default=DEFAULT_API_BASE)
    parser.add_argument("--limit", type=int, default=100, help="Số chương tối đa xử lý mỗi lượt")
    parser.add_argument("--out-dir", default="out/fix_titles")
    args = parser.parse_args()

    updates = scan_novel(args.api_base, args.slug, limit=args.limit)
    print(f"Tìm thấy {len(updates)} chương cần chuẩn hoá tiêu đề cho '{args.slug}'.")
    for u in updates[:10]:
        print(f"  • #{u['chapter_number']}: {u['old_title']!r} -> {u['new_title']!r}")
    if len(updates) > 10:
        print(f"  ... và {len(updates) - 10} chương khác")

    if updates:
        up, rb = write_sql(updates, Path(args.out_dir), args.slug)
        print(f"\nĐã xuất SQL: {up}\nRollback:    {rb}")
        print(f"Áp lên D1 khi sẵn sàng:\n  npx wrangler d1 execute hacdao-db --file={up} --remote")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
