"""
crawlers/rule_engine.py
-----------------------
Quản lý kho luật JSON (`crawlers/sources/*.json` + `local/*.json`), thực thi parse
metadata/mục lục/chương theo luật và chuyển đổi an toàn nguồn mở kiểu Legado (阅读).
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from chapter_utils import extract_chapter_number_from_text
from crawlers.auto_extractor import (
    clean_chapter_noise,
    extract_chapter_auto,
    extract_navigation_links,
    extract_toc_auto,
    make_soup,
    resolve_url,
    strip_title_pagination,
    _dedupe_latest_chapters_prefix,
)
from crawlers.rule_schema import BookInfoRule, ChapterRule, SiteRule, TocRule

SOURCES_DIR = Path(__file__).resolve().parent / "sources"
LOCAL_SOURCES_DIR = SOURCES_DIR / "local"


class RuleRegistry:
    """Nạp và tra cứu tất cả SiteRule từ file JSON."""

    def __init__(self, sources_dir: Path | None = None, local_dir: Path | None = None):
        self.sources_dir = sources_dir or SOURCES_DIR
        self.local_dir = local_dir or (self.sources_dir / "local")
        self._rules: dict[str, SiteRule] = {}
        self.reload()

    def reload(self) -> None:
        self._rules.clear()
        for folder in (self.sources_dir, self.local_dir):
            if not folder or not folder.is_dir():
                continue
            for fp in sorted(folder.glob("*.json")):
                try:
                    data = json.loads(fp.read_text(encoding="utf-8"))
                    rule = SiteRule.from_dict(data)
                    self._rules[rule.id] = rule
                except Exception as exc:
                    print(f"[RuleRegistry] Bỏ qua file rule lỗi {fp.name}: {exc}")

    def all_rules(self) -> list[SiteRule]:
        return sorted(self._rules.values(), key=lambda r: (r.priority, r.id))

    def get_by_id(self, rule_id: str) -> SiteRule | None:
        return self._rules.get(rule_id)

    def match_url(self, url: str) -> SiteRule | None:
        for rule in self.all_rules():
            if rule.matches_url(url):
                return rule
        return None

    def all_domains_map(self) -> dict[str, str]:
        """Trả về `{domain: rule_id}` cho toàn bộ rule đã nạp (phục vụ source_finder)."""
        mapping: dict[str, str] = {}
        for rule in self.all_rules():
            for domain in rule.domains:
                if domain != "*":
                    mapping.setdefault(domain, rule.id)
        return mapping


def _select_first_text(soup, selectors: list[str], is_image: bool = False, base_url: str = "") -> str:
    for sel in selectors:
        try:
            el = soup.select_one(sel)
        except Exception:
            continue
        if not el:
            continue
        if el.name == "meta":
            val = el.get("content") or ""
        elif is_image or el.name == "img":
            val = el.get("src") or el.get("data-src") or el.get("data-original") or ""
            val = resolve_url(val, base_url) or ""
        else:
            val = el.get_text(" ", strip=True)
        if val and val.strip():
            return val.strip()
    return ""


class RuleEngine:
    """Thực thi parse trang theo SiteRule và fallback êm sang AutoExtractor khi selector rỗng."""

    def __init__(self, registry: RuleRegistry | None = None):
        self.registry = registry or RuleRegistry()

    def get_rule(self, url: str) -> SiteRule | None:
        return self.registry.match_url(url)

    def parse_chapter(self, html: str, url: str = "", rule: SiteRule | None = None) -> dict[str, Any]:
        """Parse chương bằng SiteRule (nếu có); fallback sang AutoExtractor nếu không tìm thấy thân chương."""
        if not html:
            return {"title": "", "content": "", "prev_url": None, "next_url": None, "next_page_url": None, "rule_id": None}

        active_rule = rule or self.get_rule(url)
        if active_rule is None:
            auto = extract_chapter_auto(html, url)
            auto["rule_id"] = "auto"
            return auto

        soup = make_soup(html)
        ch_rule = active_rule.chapter

        # Lấy link điều hướng trước khi decompose DOM
        prev_url, next_url, next_page_url = extract_navigation_links(
            soup,
            url,
            prev_keywords=ch_rule.prev_keywords,
            next_keywords=ch_rule.next_keywords,
            next_page_keywords=ch_rule.next_page_keywords,
        )
        if ch_rule.next_page_selector and not next_page_url:
            try:
                el = soup.select_one(ch_rule.next_page_selector)
                if el and el.get("href"):
                    next_page_url = resolve_url(el.get("href"), url)
            except Exception:
                pass

        title = strip_title_pagination(_select_first_text(soup, ch_rule.title)) or "Untitled Chapter"

        content_el = None
        for sel in ch_rule.content:
            try:
                content_el = soup.select_one(sel)
            except Exception:
                continue
            if content_el is not None:
                break

        content = ""
        if content_el is not None:
            for rm_sel in ch_rule.remove_selectors:
                try:
                    for bad in content_el.select(rm_sel):
                        if bad is not content_el:
                            bad.decompose()
                except Exception:
                    continue
            for div in list(content_el.find_all("div")):
                if div is content_el or getattr(div, "attrs", None) is None:
                    continue
                cls = " ".join(div.get("class") or []).lower()
                if any(k in cls for k in ("ad", "nav", "btn", "tool", "share", "tip", "hide")):
                    div.decompose()
            raw_text = content_el.get_text(separator="\n", strip=True)
            content = clean_chapter_noise(raw_text, extra_regexes=ch_rule.noise_regex)

        # Fallback thông minh sang AutoExtractor nếu rule không bắt được nội dung thực tế
        if len(content.strip()) < 40:
            auto = extract_chapter_auto(html, url)
            if len(auto.get("content", "")) > len(content):
                return {
                    "title": title if title != "Untitled Chapter" else auto["title"],
                    "content": auto["content"],
                    "prev_url": prev_url or auto["prev_url"],
                    "next_url": next_url or auto["next_url"],
                    "next_page_url": next_page_url or auto["next_page_url"],
                    "rule_id": f"{active_rule.id}+auto",
                }

        return {
            "title": title,
            "content": content,
            "prev_url": prev_url,
            "next_url": next_url,
            "next_page_url": next_page_url,
            "rule_id": active_rule.id,
        }

    def parse_book_and_toc(self, html: str, url: str = "", rule: SiteRule | None = None) -> dict[str, Any]:
        """Parse metadata + danh sách chương mục lục theo SiteRule, bổ sung các trường thiếu từ AutoExtractor."""
        auto_meta = extract_toc_auto(html, url)
        active_rule = rule or self.get_rule(url)
        if active_rule is None:
            auto_meta["rule_id"] = "auto"
            return auto_meta

        soup = make_soup(html)
        bi = active_rule.book_info
        toc = active_rule.toc

        title = _select_first_text(soup, bi.title) or auto_meta["title"]
        title = re.sub(r"(?:最新章节|最新章節|章节列表|章節列表|章节目录|章節目錄|全文阅读|全文閱讀)+$", "", title).strip()
        author = _select_first_text(soup, bi.author) or auto_meta["author"]
        author = re.sub(r"^作\s*者\s*[：:]\s*", "", author).strip()
        author = re.split(r"\s+(?:收藏|加入书架|状态|类别|字数)", author, maxsplit=1)[0].strip()
        cover_url = _select_first_text(soup, bi.cover, is_image=True, base_url=url) or auto_meta["cover_url"]
        genre = _select_first_text(soup, bi.genre) or auto_meta["genre"]
        synopsis = _select_first_text(soup, bi.synopsis) or auto_meta["synopsis"]

        # Lấy danh sách link chương theo selector đầu tiên khớp trong rule (ưu tiên theo thứ tự)
        anchors = []
        for sel in toc.link_selectors:
            try:
                found = soup.select(sel)
            except Exception:
                continue
            if found:
                anchors = found
                break

        href_rx = re.compile(toc.href_regex) if toc.href_regex else None
        raw_items: list[dict[str, Any]] = []
        for a in anchors:
            full_url = resolve_url(a.get("href"), url)
            text = strip_title_pagination(a.get_text(" ", strip=True))
            if not full_url or not text:
                continue
            if href_rx and not href_rx.search(urlparse(full_url).path + ("?" + urlparse(full_url).query if urlparse(full_url).query else "")):
                continue
            parsed_num = extract_chapter_number_from_text(text)
            raw_items.append({
                "title": text,
                "url": full_url,
                "parsed_num": None if parsed_num == 999999 else parsed_num,
            })

        if toc.reverse_dedupe:
            raw_items = _dedupe_latest_chapters_prefix(raw_items)
        else:
            seen: set[str] = set()
            deduped = []
            for it in raw_items:
                if it["url"] not in seen:
                    seen.add(it["url"])
                    deduped.append(it)
            raw_items = deduped

        chapters = []
        for idx, item in enumerate(raw_items, start=1):
            chapters.append({
                "number": item["parsed_num"] if item["parsed_num"] is not None else idx,
                "title": item["title"],
                "url": item["url"],
            })

        # Fallback sang AutoExtractor nếu selector mục lục của rule không khớp trang mới đổi layout
        rule_used = active_rule.id
        if not chapters and auto_meta["chapters"]:
            chapters = auto_meta["chapters"]
            rule_used = f"{active_rule.id}+auto"

        next_toc_url = auto_meta.get("next_toc_url")
        if toc.next_page_selector:
            try:
                el = soup.select_one(toc.next_page_selector)
                if el and el.get("href"):
                    next_toc_url = resolve_url(el.get("href"), url)
            except Exception:
                pass

        return {
            "title": title,
            "original_title": title,
            "author": author,
            "cover_url": cover_url,
            "genre": genre or "Tiên Hiệp, Hệ Thống",
            "synopsis": synopsis,
            "chapters": chapters,
            "reported_chapter_count": max(auto_meta["reported_chapter_count"], len(chapters)),
            "scraped_chapter_count": len(chapters),
            "next_toc_url": next_toc_url,
            "rule_id": rule_used,
        }


# ── Legado (阅读) BookSource JSON Converter (an toàn, không thực thi JS) ─────

def _legado_sel_to_css(raw: str | None) -> list[str]:
    """Chuyển đổi selector CSS đơn giản kiểu Legado (vd `class.content@tag.p`, `#content@text`) sang CSS chuẩn."""
    if not raw or not isinstance(raw, str):
        return []
    raw = raw.strip()
    if any(tok in raw.lower() for tok in ("<js>", "@js:", "javascript:", "eval(")):
        raise ValueError("Từ chối rule Legado chứa mã thực thi JS (<js>/@js:/eval)")
    # Bỏ hậu tố thuộc tính kiểu @text, @html, @href, @src, ##regex
    clean = raw.split("##", 1)[0].strip()
    parts = [p.strip() for p in clean.split("||") if p.strip()]
    css_list: list[str] = []
    for part in parts:
        tokens = [t.strip() for t in part.split("@") if t.strip()]
        css_tokens: list[str] = []
        for tok in tokens:
            low = tok.lower()
            if low in ("text", "textnodes", "html", "ownText".lower(), "href", "src", "all"):
                continue
            if tok.startswith("id."):
                css_tokens.append("#" + tok[3:].split(".")[0])
            elif tok.startswith("class."):
                css_tokens.append("." + tok[6:].split(".")[0])
            elif tok.startswith("tag."):
                css_tokens.append(tok[4:].split(".")[0])
            elif tok.startswith("@css:"):
                css_tokens.append(tok[5:].strip())
            else:
                css_tokens.append(tok)
        joined = " ".join(css_tokens).strip()
        if joined:
            css_list.append(joined)
    return css_list


def import_legado_source(legado_json: dict[str, Any]) -> SiteRule:
    """Chuyển đổi 1 BookSource JSON chuẩn Legado (阅读) sang SiteRule an toàn."""
    if not isinstance(legado_json, dict):
        raise ValueError("Legado source phải là JSON object")
    source_url = str(legado_json.get("bookSourceUrl") or "").strip()
    if not source_url:
        raise ValueError("Thiếu bookSourceUrl trong Legado source")
    netloc = (urlparse(source_url).netloc or source_url).lower().split(":")[0]
    rule_id = re.sub(r"[^a-z0-9]+", "_", netloc.replace("www.", "")).strip("_")[:60] or "legado_site"
    name = str(legado_json.get("bookSourceName") or netloc).strip()

    bi = legado_json.get("ruleBookInfo") or {}
    toc = legado_json.get("ruleToc") or {}
    ch = legado_json.get("ruleContent") or {}

    book_info = BookInfoRule(
        title=_legado_sel_to_css(bi.get("name")) or BookInfoRule().title,
        author=_legado_sel_to_css(bi.get("author")) or BookInfoRule().author,
        cover=_legado_sel_to_css(bi.get("coverUrl")) or BookInfoRule().cover,
        genre=_legado_sel_to_css(bi.get("kind")) or BookInfoRule().genre,
        synopsis=_legado_sel_to_css(bi.get("intro")) or BookInfoRule().synopsis,
    )
    toc_links = _legado_sel_to_css(toc.get("chapterList"))
    toc_rule = TocRule(
        link_selectors=[f"{s} a" if not s.endswith("a") else s for s in toc_links] or ["a[href*='.html']"],
        next_page_selector=(_legado_sel_to_css(toc.get("nextTocUrl")) or [None])[0],
    )
    ch_content = _legado_sel_to_css(ch.get("content")) or ChapterRule().content
    noise: list[str] = []
    if isinstance(ch.get("replaceRegex"), str) and ch["replaceRegex"].strip():
        for line in ch["replaceRegex"].splitlines():
            pat = line.split("##")[1] if line.startswith("##") and len(line.split("##")) >= 2 else ""
            if pat:
                noise.append(pat)
    ch_rule = ChapterRule(
        content=ch_content,
        noise_regex=noise,
        next_page_selector=(_legado_sel_to_css(ch.get("nextContentUrl")) or [None])[0],
    )

    domains = [netloc]
    if netloc.startswith("www."):
        domains.append(netloc[4:])

    return SiteRule(
        id=rule_id,
        name=name,
        domains=domains,
        fetcher=["http", "playwright", "jina"],
        charset="auto",
        book_info=book_info,
        toc=toc_rule,
        chapter=ch_rule,
        notes=f"Imported from Legado BookSource ({source_url})",
    )
