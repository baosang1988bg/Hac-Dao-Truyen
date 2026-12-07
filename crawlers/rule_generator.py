"""
crawlers/rule_generator.py
--------------------------
AI Auto-Rule Generator (dùng Gemini 1 lần duy nhất cho mỗi domain mới):
  1. Tải 1 trang mục lục + 1–2 trang chương mẫu qua `NovelScraper` (UniversalFetcher)
  2. Rút gọn HTML thành DOM skeleton sạch (giữ tag + id/class/href, cắt text dài → tiết kiệm ~85% token)
  3. Gọi Gemini sinh JSON đúng schema `SiteRule` (cấm tuyệt đối `<js>` / `eval`)
  4. Tự kiểm chứng (`verify_generated_rule`) trên chính HTML vừa tải: mục lục đủ chương + chương đủ chữ Hán
  5. Chỉ lưu xuống `crawlers/sources/<id>.json` khi kiểm chứng ĐẠT (trừ `--dry-run`)
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from bs4 import Comment, NavigableString, Tag

from crawlers.auto_extractor import count_cjk, extract_toc_auto, make_soup
from crawlers.rule_engine import RuleEngine, RuleRegistry, SOURCES_DIR
from crawlers.rule_schema import SiteRule

_KEEP_ATTRS = frozenset({"id", "class", "href", "property", "name", "content", "src"})
_STRIP_TAGS = frozenset({"script", "style", "svg", "noscript", "iframe", "canvas", "path"})
_HTML_TAG_RE = re.compile(r"<(?:div|p|script|style|span|a)\b[^>]*>", re.IGNORECASE)


def extract_dom_skeleton(html: str, max_chars: int = 12000) -> str:
    """Rút gọn HTML thật thành khung DOM nhẹ để gửi AI sinh CSS selector chính xác."""
    if not html:
        return ""
    soup = make_soup(html)

    for tag in soup(list(_STRIP_TAGS)):
        tag.decompose()
    for comment in soup.find_all(string=lambda s: isinstance(s, Comment)):
        comment.extract()

    # Thu gọn các danh sách lặp dài (<li>, <dd>) xuống còn 6 mục đầu + chú thích
    for list_tag in soup.find_all(["ul", "ol", "dl"]):
        children = [c for c in list_tag.children if isinstance(c, Tag)]
        if len(children) > 8:
            extra = len(children) - 6
            for child in children[6:]:
                child.decompose()
            list_tag.append(soup.new_string(f" ... ({extra} more items) "))

    for tag in soup.find_all(True):
        attrs = dict(tag.attrs or {})
        cleaned_attrs = {}
        for k, v in attrs.items():
            if k not in _KEEP_ATTRS:
                continue
            if isinstance(v, list):
                cleaned_attrs[k] = v[:4]
            else:
                sval = str(v)
                cleaned_attrs[k] = sval[:120]
        tag.attrs = cleaned_attrs

    for node in list(soup.find_all(string=True)):
        if isinstance(node, NavigableString):
            txt = " ".join(str(node).split())
            if not txt:
                node.extract()
            elif len(txt) > 65:
                node.replace_with(txt[:60] + "...")
            else:
                node.replace_with(txt)

    skeleton = str(soup)
    if len(skeleton) > max_chars:
        skeleton = skeleton[:max_chars] + "\n<!-- truncated -->"
    return skeleton


def build_rule_prompt(
    toc_url: str,
    toc_skeleton: str,
    chapter_url: str,
    chapter_skeleton: str,
) -> str:
    parsed = urlparse(toc_url)
    host = (parsed.netloc or "").lower().split(":")[0]
    bare_domain = host[4:] if host.startswith("www.") else host
    suggested_id = re.sub(r"[^a-z0-9]+", "_", bare_domain.split(".")[0]).strip("_") or "custom_site"

    return f"""Bạn là kỹ sư chuyên phân tích cấu trúc HTML của website tiểu thuyết Trung Quốc.
Hãy phân tích 2 mẫu DOM skeleton (trang mục lục + trang chương) dưới đây và trả về DUY NHẤT một JSON object hợp lệ theo đúng schema SiteRule sau (KHÔNG giải thích, KHÔNG markdown code fence thừa, KHÔNG dùng JS/eval):

{{
  "id": "{suggested_id}",
  "name": "Tên website",
  "domains": ["{bare_domain}"],
  "fetcher": ["http", "playwright", "jina"],
  "charset": "auto",
  "min_interval": 1.5,
  "priority": 32,
  "book_info": {{
    "title": ["css selector 1", "meta[property='og:novel:book_name']"],
    "author": ["css selector", "meta[property='og:novel:author']"],
    "cover": ["css selector", "meta[property='og:image']"],
    "genre": ["meta[property='og:novel:category']"],
    "synopsis": ["css selector", "meta[property='og:description']"]
  }},
  "toc": {{
    "link_selectors": ["css selector lấy thẻ <a> chương trong mục lục"],
    "href_regex": "regex khớp đường dẫn URL chương (hoặc null)",
    "next_page_selector": null,
    "reverse_dedupe": true
  }},
  "chapter": {{
    "title": ["h1", "css selector tiêu đề chương"],
    "content": ["css selector thân nội dung chương"],
    "remove_selectors": ["script", "style", "iframe", "ins"],
    "noise_regex": []
  }}
}}

--- URL TRANG MỤC LỤC: {toc_url} ---
{toc_skeleton}

--- URL TRANG CHƯƠNG MẪU: {chapter_url} ---
{chapter_skeleton}
"""


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("AI không trả về JSON object hợp lệ")
    return json.loads(text[start : end + 1])


def verify_generated_rule(
    rule: SiteRule,
    toc_url: str,
    toc_html: str,
    sample_chapters: list[tuple[str, str]],
    min_chapters: int = 3,
    min_content_chars: int = 80,
) -> dict[str, Any]:
    """Tự kiểm chứng SiteRule vừa sinh trên HTML mục lục và các chương mẫu thật."""
    engine = RuleEngine(RuleRegistry(sources_dir=Path("/nonexistent")))
    errors: list[str] = []

    toc_meta = engine.parse_book_and_toc(toc_html, toc_url, rule=rule)
    toc_chapters = toc_meta.get("chapters") or []
    if not (toc_meta.get("title") or "").strip():
        errors.append("Không trích được tiêu đề truyện từ trang mục lục")
    if len(toc_chapters) < min_chapters:
        errors.append(f"Mục lục chỉ trích được {len(toc_chapters)} chương (< {min_chapters})")

    chapter_checks: list[dict[str, Any]] = []
    for ch_url, ch_html in sample_chapters:
        parsed = engine.parse_chapter(ch_html, ch_url, rule=rule)
        content = (parsed.get("content") or "").strip()
        cjk_n = count_cjk(content)
        has_html = bool(_HTML_TAG_RE.search(content))
        ok_ch = (cjk_n >= min_content_chars or len(content) >= min_content_chars * 2) and not has_html
        if not ok_ch:
            errors.append(
                f"Chương mẫu {ch_url} không đạt (cjk={cjk_n}, len={len(content)}, html_leak={has_html})"
            )
        chapter_checks.append({
            "url": ch_url,
            "title": parsed.get("title", ""),
            "chars": len(content),
            "cjk_chars": cjk_n,
            "ok": ok_ch,
        })

    return {
        "ok": len(errors) == 0,
        "title": toc_meta.get("title", ""),
        "toc_chapters": len(toc_chapters),
        "chapter_checks": chapter_checks,
        "errors": errors,
    }


def _default_ai_call(prompt: str) -> str:
    from translator import NovelTranslator

    tr = NovelTranslator()
    if tr._gemini is None:
        raise RuntimeError("Gemini chưa được cấu hình (GOOGLE_API_KEYS trong .env)")
    return tr._call_gemini(prompt, max_retries=2)


async def generate_site_rule(
    toc_url: str,
    chapter_url: str | None = None,
    dry_run: bool = False,
    save_dir: Path | None = None,
    scraper=None,
    ai_callable: Callable[[str], str] | None = None,
    min_chapters: int = 3,
    min_content_chars: int = 80,
) -> dict[str, Any]:
    """Sinh và tự kiểm chứng file JSON SiteRule cho 1 website Trung Quốc mới."""
    owns_scraper = scraper is None
    if scraper is None:
        from scraper import NovelScraper

        scraper = NovelScraper()

    try:
        toc_html = await scraper.fetch_html(toc_url)
        if not toc_html:
            return {"ok": False, "error": f"Không thể tải trang mục lục: {toc_url}", "rule": None, "rule_path": None}

        auto_toc = extract_toc_auto(toc_html, toc_url)
        candidate_ch_urls: list[str] = []
        if chapter_url:
            candidate_ch_urls.append(chapter_url)
        for ch in (auto_toc.get("chapters") or [])[:2]:
            if ch.get("url") and ch["url"] not in candidate_ch_urls:
                candidate_ch_urls.append(ch["url"])
        if not candidate_ch_urls:
            return {
                "ok": False,
                "error": "Không tự dò được URL chương mẫu — hãy truyền thêm --chapter-url",
                "rule": None,
                "rule_path": None,
            }

        sample_chapters: list[tuple[str, str]] = []
        for ch_u in candidate_ch_urls[:2]:
            ch_html = await scraper.fetch_html(ch_u)
            if ch_html:
                sample_chapters.append((ch_u, ch_html))
        if not sample_chapters:
            return {"ok": False, "error": "Không tải được trang chương mẫu nào", "rule": None, "rule_path": None}

        toc_skel = extract_dom_skeleton(toc_html)
        ch_skel = extract_dom_skeleton(sample_chapters[0][1])
        prompt = build_rule_prompt(toc_url, toc_skel, sample_chapters[0][0], ch_skel)

        raw_ai = (ai_callable or _default_ai_call)(prompt)
        rule_dict = _extract_json_object(raw_ai)
        rule = SiteRule.from_dict(rule_dict)

        verification = verify_generated_rule(
            rule,
            toc_url=toc_url,
            toc_html=toc_html,
            sample_chapters=sample_chapters,
            min_chapters=min_chapters,
            min_content_chars=min_content_chars,
        )

        saved_path: Path | None = None
        if verification["ok"] and not dry_run:
            target_dir = Path(save_dir) if save_dir else SOURCES_DIR
            target_dir.mkdir(parents=True, exist_ok=True)
            saved_path = target_dir / f"{rule.id}.json"
            saved_path.write_text(
                json.dumps(rule.to_dict(), ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

        return {
            "ok": verification["ok"],
            "rule": rule.to_dict(),
            "rule_path": str(saved_path) if saved_path else None,
            "verification": verification,
        }
    finally:
        if owns_scraper:
            await scraper.close()
