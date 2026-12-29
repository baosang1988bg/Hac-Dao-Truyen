#!/usr/bin/env python3
"""
tools/audit_novel_chapters.py — Rà soát tính toàn vẹn chương của 1 hoặc nhiều bộ truyện
(catalog.json, translated/*.md, failed_chapters.json, và tùy chọn đối chiếu API live)
và hỗ trợ dọn trùng/lọc rác `chapter_number <= 0` trong catalog.json cục bộ.

Chỉ đọc mặc định (không ghi production). Dùng `--clean-catalog` để dọn trùng
`novels/<slug>/catalog.json` tại local.
"""

import argparse
import json
import re
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[1]
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from chapter_utils import (  # noqa: E402
    extract_chapter_number_from_text,
    is_failed_translation,
    is_source_error_page,
)

NOVELS_DIR = BASE_DIR / "novels"
_PAGINATION_RE = re.compile(r"[\(\（]\s*\d+\s*/\s*\d+\s*[\)\）]")
_SUSPECT_12_RE = re.compile(r"\s\d{2}_VI\.md$")
_EMPTY_TITLE_RE = re.compile(r"^Chương\s+\d+\s*[:\-]?\s*$", re.IGNORECASE)


def deduplicate_catalog(entries: list[dict]) -> tuple[list[dict], dict]:
    """Dọn sạch catalog.json:
    - Bỏ các mục có `number <= 0` hoặc thiếu `number` hợp lệ (vd rác `#0`).
    - Khi trùng `number`, ưu tiên giữ mục có `url` thật (và tiêu đề gốc `original_title`),
      nếu đều có `url` thì giữ mục xuất hiện sau cùng (mới hơn).
    - Sắp xếp tăng dần theo `number`.
    Trả `(cleaned_entries, stats)`.
    """
    best_by_num: dict[int, dict] = {}
    removed_invalid = 0
    removed_duplicates = 0

    for item in entries:
        if not isinstance(item, dict):
            removed_invalid += 1
            continue
        num = item.get("number")
        if not isinstance(num, int) or num <= 0:
            removed_invalid += 1
            continue
        existing = best_by_num.get(num)
        if existing is None:
            best_by_num[num] = item
            continue
        removed_duplicates += 1
        existing_has_url = bool(str(existing.get("url") or "").strip())
        new_has_url = bool(str(item.get("url") or "").strip())
        if new_has_url and not existing_has_url:
            best_by_num[num] = item
        elif new_has_url == existing_has_url:
            # Ưu tiên mục có original_title hoặc mục mới hơn
            if item.get("original_title") or not existing.get("original_title"):
                best_by_num[num] = item

    cleaned = [best_by_num[n] for n in sorted(best_by_num)]
    stats = {
        "before": len(entries),
        "after": len(cleaned),
        "removed_invalid": removed_invalid,
        "removed_duplicates": removed_duplicates,
    }
    return cleaned, stats


def audit_catalog(catalog: list[dict]) -> dict:
    by_num = defaultdict(list)
    invalid_entries = []
    for item in catalog:
        num = item.get("number") if isinstance(item, dict) else None
        if not isinstance(num, int) or num <= 0:
            invalid_entries.append(item)
        else:
            by_num[num].append(item)
    nums = sorted(by_num)
    max_num = nums[-1] if nums else 0
    missing = [n for n in range(1, max_num + 1) if n not in by_num]
    duplicates = sorted(n for n, items in by_num.items() if len(items) > 1)
    return {
        "total_entries": len(catalog),
        "unique_valid_numbers": len(nums),
        "max_number": max_num,
        "invalid_entries_count": len(invalid_entries),
        "duplicate_numbers_count": len(duplicates),
        "duplicate_numbers_sample": duplicates[:20],
        "missing_numbers": missing,
    }


def audit_translated_dir(trans_dir: Path) -> dict:
    issues = []
    if not trans_dir.exists():
        return {"total_files": 0, "issues": issues}
    files = sorted(trans_dir.glob("*.md"))
    for fp in files:
        text = fp.read_text(encoding="utf-8", errors="replace")
        first_line = text.splitlines()[0] if text else ""
        title = first_line.lstrip("#").strip()
        num = extract_chapter_number_from_text(title or fp.name)
        flags = []
        if is_failed_translation(str(fp)):
            flags.append("FAILED_OR_SOURCE_ERROR")
        if _PAGINATION_RE.search(title) or _SUSPECT_12_RE.search(fp.name):
            flags.append("PAGINATION_ARTIFACT")
        if _EMPTY_TITLE_RE.match(title):
            flags.append("EMPTY_TITLE")
        if len(text.strip()) < 1000:
            flags.append(f"SHORT({len(text.strip())})")
        if flags:
            issues.append({"number": num, "filename": fp.name, "title": title, "flags": flags})
    return {"total_files": len(files), "issues": issues}


def audit_live_api(slug: str, host: str = "https://hacdaotruyen.com") -> dict:
    url = f"{host.rstrip('/')}/api/novels/{slug}/chapters"
    req = urllib.request.Request(url, headers={"User-Agent": "HacDaoAuditCLI/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        chapters = json.loads(resp.read().decode("utf-8"))

    by_num = defaultdict(list)
    invalid_nums = []
    suspect_titles = []
    empty_titles = []
    pagination_artifacts = []

    for ch in chapters:
        num = ch.get("chapter_number")
        title = (ch.get("title") or "").strip()
        fname = (ch.get("filename") or "").strip()
        if not isinstance(num, int) or num <= 0:
            invalid_nums.append({"number": num, "title": title, "filename": fname})
        else:
            by_num[num].append(ch)
        if is_source_error_page(title, ""):
            suspect_titles.append({"number": num, "title": title, "filename": fname})
        if _EMPTY_TITLE_RE.match(title):
            empty_titles.append(num)
        if _PAGINATION_RE.search(title) or _SUSPECT_12_RE.search(fname):
            pagination_artifacts.append({"number": num, "title": title, "filename": fname})

    nums = sorted(by_num)
    max_num = nums[-1] if nums else 0
    missing = [n for n in range(1, max_num + 1) if n not in by_num]
    return {
        "api_count": len(chapters),
        "max_number": max_num,
        "missing_count": len(missing),
        "missing_numbers": missing,
        "invalid_number_entries": invalid_nums,
        "suspect_error_titles": suspect_titles,
        "empty_title_numbers": empty_titles,
        "pagination_artifacts": pagination_artifacts,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--slug", required=True, help="Slug bộ truyện cần rà soát")
    parser.add_argument("--check-live", action="store_true", help="Đối chiếu thêm API live hacdaotruyen.com")
    parser.add_argument("--clean-catalog", action="store_true", help="Dọn trùng & bỏ mục <= 0 trong catalog.json local")
    args = parser.parse_args()

    novel_dir = NOVELS_DIR / args.slug
    catalog_path = novel_dir / "catalog.json"
    if not novel_dir.exists():
        print(f"❌ Không tìm thấy thư mục truyện: {novel_dir}")
        sys.exit(1)

    report = {"slug": args.slug}
    if catalog_path.exists():
        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
        if args.clean_catalog:
            cleaned, stats = deduplicate_catalog(catalog)
            catalog_path.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            report["catalog_cleaned"] = stats
            catalog = cleaned
        report["catalog"] = audit_catalog(catalog)

    report["translated_local"] = audit_translated_dir(novel_dir / "translated")

    if args.check_live:
        report["live"] = audit_live_api(args.slug)

    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
