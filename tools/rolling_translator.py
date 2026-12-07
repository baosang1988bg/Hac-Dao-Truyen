#!/usr/bin/env python3
"""
tools/rolling_translator.py
---------------------------
Dịch AI cuốn chiếu theo tiến độ đọc (Rolling AI Prefetch):
  - Từ chương hiện tại `from_chapter`, lập kế hoạch cho cửa sổ `[from_chapter, from_chapter + window - 1]`.
  - Bỏ qua các chương ĐÃ có bản dịch AI hợp lệ trong `novels/<slug>/translated/`.
  - Ưu tiên dùng file raw có sẵn trong `novels/<slug>/text_raw/` (không crawl lại);
    nếu thiếu raw thì tự crawl từ `catalog.json` bằng `UniversalFetcher`.
  - Dịch qua `NovelTranslator` (giữ nguyên glossary + key rotation + fallback provider) và lưu vào `translated/`.

Cách dùng:
  python tools/rolling_translator.py --novel <slug> --from-chapter 50 --window 15
  python main.py prefetch-ai --novel <slug> --from-chapter 50 --window 15
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from chapter_utils import (
    extract_chapter_number_from_text,
    is_failed_translation,
    safe_filename,
)
from novel_manager import NOVELS_BASE_DIR, load_novel


def _find_ai_translated_numbers(trans_dir: Path) -> set[int]:
    """Tập số chương đã có bản dịch AI hợp lệ (không dính marker [Translation failed)."""
    done: set[int] = set()
    if not trans_dir.is_dir():
        return done
    for fp in trans_dir.glob("*_VI.md"):
        if is_failed_translation(str(fp)):
            continue
        num = extract_chapter_number_from_text(fp.name)
        if num != 999999:
            done.add(num)
    return done


def _index_raw_files(raw_dir: Path) -> dict[int, Path]:
    mapping: dict[int, Path] = {}
    if not raw_dir.is_dir():
        return mapping
    for fp in sorted(raw_dir.glob("*.txt")):
        num = extract_chapter_number_from_text(fp.name)
        if num != 999999 and num not in mapping:
            mapping[num] = fp
    return mapping


def _index_catalog(catalog_path: Path) -> dict[int, dict[str, Any]]:
    if not catalog_path.is_file():
        return {}
    try:
        data = json.loads(catalog_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(data, list):
        return {}
    return {int(item["number"]): item for item in data if item.get("number") is not None}


def plan_rolling_window(
    slug: str,
    from_chapter: int,
    window: int = 15,
    novels_base: str | Path | None = None,
) -> list[dict[str, Any]]:
    """
    Lập danh sách các chương cần dịch AI trong cửa sổ `[from_chapter, from_chapter + window - 1]`.
    Mỗi phần tử: `{number, raw_path, url, original_title}`.
    """
    base = Path(novels_base) if novels_base else Path(NOVELS_BASE_DIR)
    novel_dir = base / slug
    if not (novel_dir / "novel.json").is_file():
        raise FileNotFoundError(f"Không tìm thấy truyện '{slug}'")

    done_nums = _find_ai_translated_numbers(novel_dir / "translated")
    raw_by_num = _index_raw_files(novel_dir / "text_raw")
    cat_by_num = _index_catalog(novel_dir / "catalog.json")

    start = max(1, int(from_chapter))
    end = start + max(1, int(window)) - 1
    plan: list[dict[str, Any]] = []
    for num in range(start, end + 1):
        if num in done_nums:
            continue
        raw_fp = raw_by_num.get(num)
        cat_item = cat_by_num.get(num)
        if raw_fp is None and (not cat_item or not cat_item.get("url")):
            continue
        plan.append({
            "number": num,
            "raw_path": str(raw_fp) if raw_fp else None,
            "url": (cat_item or {}).get("url") or "",
            "original_title": (cat_item or {}).get("original_title") or (cat_item or {}).get("title") or f"第{num}章",
        })
    return plan


async def run_rolling_prefetch(
    slug: str,
    from_chapter: int,
    window: int = 15,
    novels_base: str | Path | None = None,
    translator=None,
    scraper=None,
    progress_callback: Callable[..., None] | None = None,
) -> dict[str, Any]:
    """Dịch AI cuốn chiếu các chương thiếu trong cửa sổ `[from_chapter, from_chapter + window - 1]`."""
    t0 = time.monotonic()
    base = Path(novels_base) if novels_base else Path(NOVELS_BASE_DIR)
    novel_dir = base / slug
    raw_dir = novel_dir / "text_raw"
    trans_dir = novel_dir / "translated"
    raw_dir.mkdir(parents=True, exist_ok=True)
    trans_dir.mkdir(parents=True, exist_ok=True)

    profile_data = json.loads((novel_dir / "novel.json").read_text(encoding="utf-8"))
    glossary = profile_data.get("glossary") or {}
    style = profile_data.get("translation_style") or ""

    plan = plan_rolling_window(slug, from_chapter=from_chapter, window=window, novels_base=base)
    stats = {
        "slug": slug,
        "from_chapter": from_chapter,
        "window": window,
        "planned": len(plan),
        "translated": 0,
        "failed": 0,
        "from_raw": 0,
        "crawled": 0,
        "elapsed_s": 0.0,
    }
    if not plan:
        if progress_callback:
            progress_callback(0, 0, "done", log_msg="Tất cả chương trong cửa sổ đã có bản dịch AI.")
        return stats

    owns_scraper = scraper is None
    if translator is None:
        from translator import NovelTranslator
        translator = NovelTranslator()

    async def _get_scraper():
        nonlocal scraper
        if scraper is None:
            from scraper import NovelScraper
            scraper = NovelScraper()
        return scraper

    previous_summary = ""
    try:
        for idx, item in enumerate(plan, start=1):
            ch_num = item["number"]
            orig_title = item["original_title"]
            raw_text = ""

            if item["raw_path"]:
                disk_text = Path(item["raw_path"]).read_text(encoding="utf-8", errors="ignore").strip()
                lines = disk_text.splitlines()
                if len(lines) >= 2 and re.match(r"^(?:第\s*[\d一二三四五六七八九十百千万]+\s*章|Chương\s+\d+)", lines[0].strip()):
                    orig_title = lines[0].strip()
                    raw_text = "\n".join(lines[1:]).strip()
                else:
                    raw_text = disk_text
                stats["from_raw"] += 1
            elif item["url"]:
                sc = await _get_scraper()
                html = await sc.fetch_html(item["url"])
                if html:
                    p_title, p_content, _, _ = sc.parse_content(html, item["url"])
                    if p_content and p_content != "Could not find chapter content.":
                        if p_title and p_title != "Untitled Chapter":
                            orig_title = p_title
                        raw_text = p_content.strip()
                        raw_fname = f"{ch_num:04d}_{safe_filename(orig_title)}.txt"
                        (raw_dir / raw_fname).write_text(f"{orig_title}\n\n{raw_text}\n", encoding="utf-8")
                        stats["crawled"] += 1

            if not raw_text:
                stats["failed"] += 1
                if progress_callback:
                    progress_callback(idx, len(plan), "running", log_msg=f"[!] Thiếu nội dung raw chương {ch_num}")
                continue

            if progress_callback:
                progress_callback(idx - 1, len(plan), "running", current_chapter=f"Chương {ch_num}")

            try:
                result = await asyncio.to_thread(
                    translator.translate_chapter,
                    orig_title,
                    raw_text,
                    glossary=glossary,
                    translation_style=style,
                    previous_summary=previous_summary,
                )
                if isinstance(result, tuple):
                    translated_text = result[0]
                    if len(result) > 1 and isinstance(result[1], str):
                        previous_summary = result[1]
                else:
                    translated_text = str(result or "")
            except Exception as exc:
                stats["failed"] += 1
                if progress_callback:
                    progress_callback(idx, len(plan), "running", log_msg=f"[!] Lỗi dịch chương {ch_num}: {exc}")
                continue

            if not translated_text or "[Translation failed" in translated_text[:200]:
                stats["failed"] += 1
                continue

            out_path = trans_dir / f"{ch_num:04d}_chuong-{ch_num}_VI.md"
            body = translated_text.strip()
            if not body.startswith("# "):
                body = f"# Chương {ch_num}\n\n{body}"
            out_path.write_text(body + "\n", encoding="utf-8")
            stats["translated"] += 1
            if progress_callback:
                progress_callback(idx, len(plan), "running", log_msg=f"[✓] Đã dịch AI chương {ch_num}")
    finally:
        if owns_scraper and scraper is not None:
            await scraper.close()

    stats["elapsed_s"] = round(time.monotonic() - t0, 2)
    if progress_callback:
        progress_callback(len(plan), len(plan), "done", log_msg=f"Hoàn tất prefetch AI ({stats['translated']}/{len(plan)} chương).")
    return stats


def main():
    ap = argparse.ArgumentParser(description="Dịch AI cuốn chiếu theo tiến độ đọc (Rolling AI Prefetch)")
    ap.add_argument("--novel", required=True, help="Slug của truyện")
    ap.add_argument("--from-chapter", type=int, required=True, help="Chương đang đọc hiện tại")
    ap.add_argument("--window", type=int, default=15, help="Số chương dịch trước (mặc định: 15)")
    args = ap.parse_args()

    stats = asyncio.run(
        run_rolling_prefetch(slug=args.novel, from_chapter=args.from_chapter, window=args.window)
    )
    print(
        f"\n✨ Rolling AI Prefetch xong [{stats['slug']}] (Ch.{stats['from_chapter']} +{stats['window']})\n"
        f"   Đã dịch: {stats['translated']}/{stats['planned']} (từ raw: {stats['from_raw']}, crawl mới: {stats['crawled']})\n"
        f"   Lỗi    : {stats['failed']} | Thời gian: {stats['elapsed_s']}s\n"
    )


if __name__ == "__main__":
    main()
