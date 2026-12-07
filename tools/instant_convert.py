#!/usr/bin/env python3
"""
tools/instant_convert.py
------------------------
Đường ống "Đọc tức thì" ($0, ~0.01s/chương convert):
  1. Đọc danh sách chương từ `novels/<slug>/catalog.json` (và tận dụng `text_raw/` nếu đã crawl)
  2. Tải raw các chương còn thiếu bằng `NovelScraper` (UniversalFetcher nhanh + HostRateLimiter lịch sự)
  3. Chuyển ngữ ngay bằng `VietphraseConverter(profile.glossary)`
  4. Lưu vào đúng cấu trúc bản dịch phụ `novels/<slug>/editions/convert/`:
       - `edition.json` (kind="convert", tương thích 100% `migrate_to_cloudflare.py --edition convert`)
       - `translated/NNNN_chuong-N_VI.md`

Cách dùng:
  python tools/instant_convert.py --novel <slug> --from-chapter 1 --chapters 50
  python main.py convert --novel <slug> --all
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from chapter_utils import extract_chapter_number_from_text, safe_filename
from novel_manager import NOVELS_BASE_DIR, _atomic_write_json, load_novel
from tools.converter.vietphrase import VietphraseConverter

EDITION_CODE = "convert"
DEFAULT_EDITION_META = {
    "name": "Bản Convert nhanh (VietPhrase)",
    "translator": "Hắc Đạo Convert",
    "kind": "convert",
    "license_note": "Tự động chuyển ngữ VietPhrase cục bộ từ nguồn công khai",
    "published": True,
}


def _find_existing_raw_file(raw_dir: Path, chapter_number: int) -> Path | None:
    if not raw_dir.is_dir():
        return None
    prefix = f"{chapter_number:04d}_"
    for fp in sorted(raw_dir.glob("*.txt")):
        if fp.name.startswith(prefix) or extract_chapter_number_from_text(fp.name) == chapter_number:
            return fp
    return None


def _ensure_edition_meta(ed_dir: Path) -> Path:
    ed_dir.mkdir(parents=True, exist_ok=True)
    (ed_dir / "translated").mkdir(exist_ok=True)
    meta_path = ed_dir / "edition.json"
    if not meta_path.exists():
        _atomic_write_json(str(meta_path), dict(DEFAULT_EDITION_META))
    return meta_path


def _load_catalog_entries(novel_dir: Path, raw_dir: Path) -> list[dict[str, Any]]:
    """Đọc danh sách chương từ catalog.json; nếu không có thì suy từ các file text_raw/*.txt."""
    catalog_path = novel_dir / "catalog.json"
    if catalog_path.is_file():
        try:
            data = json.loads(catalog_path.read_text(encoding="utf-8"))
            if isinstance(data, list) and data:
                return sorted(data, key=lambda c: int(c.get("number") or 0))
        except Exception:
            pass

    entries = []
    if raw_dir.is_dir():
        for fp in sorted(raw_dir.glob("*.txt")):
            num = extract_chapter_number_from_text(fp.name)
            if num == 999999:
                continue
            entries.append({
                "number": num,
                "title": f"Chương {num}",
                "original_title": fp.stem,
                "url": "",
            })
    return sorted(entries, key=lambda c: c["number"])


async def convert_novel_range(
    slug: str,
    from_chapter: int = 1,
    chapters: int = 50,
    all_chapters: bool = False,
    concurrency: int = 2,
    force: bool = False,
    novels_base: str | Path | None = None,
    scraper=None,
) -> dict[str, Any]:
    """Crawl (nếu thiếu raw) + Convert tức thì sang `novels/<slug>/editions/convert/`."""
    t0 = time.monotonic()
    base_dir = Path(novels_base) if novels_base else Path(NOVELS_BASE_DIR)
    novel_dir = base_dir / slug
    novel_json = novel_dir / "novel.json"
    if not novel_json.is_file():
        raise FileNotFoundError(f"Không tìm thấy truyện '{slug}' tại {novel_json}")

    profile_data = json.loads(novel_json.read_text(encoding="utf-8"))
    glossary = profile_data.get("glossary") or {}
    raw_dir = novel_dir / "text_raw"
    raw_dir.mkdir(exist_ok=True)
    ed_dir = novel_dir / "editions" / EDITION_CODE
    trans_dir = ed_dir / "translated"
    _ensure_edition_meta(ed_dir)

    catalog = _load_catalog_entries(novel_dir, raw_dir)
    selected = [c for c in catalog if int(c.get("number") or 0) >= from_chapter]
    if not all_chapters:
        selected = selected[: max(1, chapters)]

    converter = VietphraseConverter(glossary)
    owns_scraper = scraper is None
    sem = asyncio.Semaphore(max(1, min(concurrency, 4)))

    stats = {
        "slug": slug,
        "edition": EDITION_CODE,
        "requested": len(selected),
        "converted": 0,
        "skipped": 0,
        "failed": 0,
        "from_raw": 0,
        "crawled": 0,
        "elapsed_s": 0.0,
    }

    async def _get_scraper():
        nonlocal scraper
        if scraper is None:
            from scraper import NovelScraper
            scraper = NovelScraper()
        return scraper

    async def _process_one(entry: dict[str, Any]):
        ch_num = int(entry.get("number") or 0)
        out_name = f"{ch_num:04d}_chuong-{ch_num}_VI.md"
        out_path = trans_dir / out_name
        if not force and out_path.is_file() and out_path.stat().st_size > 20:
            stats["skipped"] += 1
            return

        orig_title = (entry.get("original_title") or entry.get("title") or f"第{ch_num}章").strip()
        raw_text = ""
        existing_raw = _find_existing_raw_file(raw_dir, ch_num)
        if existing_raw is not None:
            text_disk = existing_raw.read_text(encoding="utf-8", errors="ignore").strip()
            if text_disk:
                lines = text_disk.splitlines()
                # Nếu dòng đầu là tiêu đề trùng chương thì tách riêng
                if len(lines) >= 2 and re.match(r"^(?:第\s*[\d一二三四五六七八九十百千万]+\s*章|Chương\s+\d+)", lines[0].strip()):
                    orig_title = lines[0].strip()
                    raw_text = "\n".join(lines[1:]).strip()
                else:
                    raw_text = text_disk
                stats["from_raw"] += 1

        if not raw_text:
            url = (entry.get("url") or "").strip()
            if not url:
                stats["failed"] += 1
                return
            async with sem:
                sc = await _get_scraper()
                html = await sc.fetch_html(url)
                if not html:
                    stats["failed"] += 1
                    return
                parsed_title, parsed_content, _, _ = sc.parse_content(html, url)
                if not parsed_content or parsed_content == "Could not find chapter content.":
                    stats["failed"] += 1
                    return
                if parsed_title and parsed_title != "Untitled Chapter":
                    orig_title = parsed_title
                raw_text = parsed_content.strip()
                # Lưu text_raw để lần sau dịch AI (rolling prefetch) không phải crawl lại
                raw_fname = f"{ch_num:04d}_{safe_filename(orig_title)}.txt"
                (raw_dir / raw_fname).write_text(f"{orig_title}\n\n{raw_text}\n", encoding="utf-8")
                stats["crawled"] += 1

        vi_title = converter.convert_title(orig_title, chapter_number=ch_num)
        md_content = converter.convert_chapter(raw_text, chapter_title=vi_title)
        out_path.write_text(md_content, encoding="utf-8")
        stats["converted"] += 1

    try:
        tasks = [asyncio.create_task(_process_one(item)) for item in selected]
        if tasks:
            await asyncio.gather(*tasks)
    finally:
        if owns_scraper and scraper is not None:
            await scraper.close()

    stats["elapsed_s"] = round(time.monotonic() - t0, 2)
    return stats


def main():
    ap = argparse.ArgumentParser(description="Convert tức thì sang bản ?ban=convert (VietPhrase $0)")
    ap.add_argument("--novel", required=True, help="Slug của truyện")
    ap.add_argument("--from-chapter", type=int, default=1, help="Số chương bắt đầu (mặc định: 1)")
    ap.add_argument("--chapters", type=int, default=50, help="Số chương tối đa (mặc định: 50)")
    ap.add_argument("--all", action="store_true", dest="all_chapters", help="Convert toàn bộ catalog")
    ap.add_argument("--concurrency", type=int, default=2, help="Số luồng tải raw lịch sự (1–4)")
    ap.add_argument("--force", action="store_true", help="Ghi đè bản convert đã có")
    args = ap.parse_args()

    stats = asyncio.run(
        convert_novel_range(
            slug=args.novel,
            from_chapter=args.from_chapter,
            chapters=args.chapters,
            all_chapters=args.all_chapters,
            concurrency=args.concurrency,
            force=args.force,
        )
    )
    print(
        f"\n✅ Convert tức thì xong [{stats['slug']}] → ?ban={stats['edition']}\n"
        f"   Đã convert: {stats['converted']} (từ raw: {stats['from_raw']}, crawl mới: {stats['crawled']})\n"
        f"   Bỏ qua    : {stats['skipped']} | Lỗi: {stats['failed']} | Thời gian: {stats['elapsed_s']}s\n"
        f"   👉 Đọc local: http://localhost:5173/novel/{stats['slug']}?ban=convert\n"
    )


if __name__ == "__main__":
    main()
