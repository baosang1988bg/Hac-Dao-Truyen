"""
crawlers/rule_schema.py
-----------------------
Schema & validator cho file cấu hình nguồn truyện JSON (`crawlers/sources/*.json`).
Không bao giờ dùng eval / <js> — mọi luật chỉ là CSS selector, regex hoặc cấu hình khai báo.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

ALLOWED_FETCHERS = frozenset({"http", "playwright", "jina"})
_FORBIDDEN_SCRIPT_RE = re.compile(r"(?i)<js>|@js:|javascript:|eval\s*\(")


def _check_safe_string(val: str, field_name: str) -> str:
    if not isinstance(val, str):
        raise ValueError(f"Trường '{field_name}' phải là chuỗi")
    if _FORBIDDEN_SCRIPT_RE.search(val):
        raise ValueError(f"Trường '{field_name}' chứa đoạn mã kịch bản không được phép: {val!r}")
    return val.strip()


def _as_str_list(val: Any, field_name: str, default: list[str] | None = None) -> list[str]:
    if val is None:
        return list(default or [])
    if isinstance(val, str):
        items = [val]
    elif isinstance(val, list):
        items = list(val)
    else:
        raise ValueError(f"Trường '{field_name}' phải là chuỗi hoặc mảng chuỗi")
    out: list[str] = []
    for item in items:
        s = _check_safe_string(str(item), field_name)
        if s:
            out.append(s)
    return out


def _validate_regex(pattern: str | None, field_name: str) -> str | None:
    if not pattern:
        return None
    pattern = _check_safe_string(pattern, field_name)
    try:
        re.compile(pattern)
    except re.error as exc:
        raise ValueError(f"Regex không hợp lệ ở '{field_name}': {pattern!r} ({exc})") from exc
    return pattern


@dataclass
class BookInfoRule:
    title: list[str] = field(default_factory=lambda: ["h1", "meta[property='og:novel:book_name']", "meta[property='og:title']"])
    author: list[str] = field(default_factory=lambda: ["meta[property='og:novel:author']", ".author", ".writer"])
    cover: list[str] = field(default_factory=lambda: ["meta[property='og:image']", "img[src*='cover']"])
    genre: list[str] = field(default_factory=lambda: ["meta[property='og:novel:category']", ".tag", ".sort"])
    synopsis: list[str] = field(default_factory=lambda: ["meta[property='og:description']", "#intro", ".intro"])

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "BookInfoRule":
        if not data:
            return cls()
        defaults = cls()
        return cls(
            title=_as_str_list(data.get("title"), "book_info.title", defaults.title),
            author=_as_str_list(data.get("author"), "book_info.author", defaults.author),
            cover=_as_str_list(data.get("cover"), "book_info.cover", defaults.cover),
            genre=_as_str_list(data.get("genre"), "book_info.genre", defaults.genre),
            synopsis=_as_str_list(data.get("synopsis"), "book_info.synopsis", defaults.synopsis),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "title": list(self.title),
            "author": list(self.author),
            "cover": list(self.cover),
            "genre": list(self.genre),
            "synopsis": list(self.synopsis),
        }


@dataclass
class TocRule:
    url_template: str | None = None
    api_type: str | None = None
    link_selectors: list[str] = field(default_factory=list)
    href_regex: str | None = None
    next_page_selector: str | None = None
    max_toc_pages: int = 20
    reverse_dedupe: bool = True

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "TocRule":
        if not data:
            return cls()
        max_pages = int(data.get("max_toc_pages", 20))
        if max_pages < 1 or max_pages > 200:
            raise ValueError("toc.max_toc_pages phải trong khoảng 1..200")
        url_tpl = data.get("url_template")
        if url_tpl is not None:
            url_tpl = _check_safe_string(url_tpl, "toc.url_template") or None
        api_type = data.get("api_type")
        if api_type is not None:
            api_type = _check_safe_string(api_type, "toc.api_type") or None
        next_sel = data.get("next_page_selector")
        if next_sel is not None:
            next_sel = _check_safe_string(next_sel, "toc.next_page_selector") or None
        return cls(
            url_template=url_tpl,
            api_type=api_type,
            link_selectors=_as_str_list(data.get("link_selectors"), "toc.link_selectors"),
            href_regex=_validate_regex(data.get("href_regex"), "toc.href_regex"),
            next_page_selector=next_sel,
            max_toc_pages=max_pages,
            reverse_dedupe=bool(data.get("reverse_dedupe", True)),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "url_template": self.url_template,
            "api_type": self.api_type,
            "link_selectors": list(self.link_selectors),
            "href_regex": self.href_regex,
            "next_page_selector": self.next_page_selector,
            "max_toc_pages": self.max_toc_pages,
            "reverse_dedupe": self.reverse_dedupe,
        }


@dataclass
class ChapterRule:
    title: list[str] = field(default_factory=lambda: ["h1", ".title", ".chapter-title"])
    content: list[str] = field(default_factory=lambda: ["#content", ".content", ".txtnav"])
    remove_selectors: list[str] = field(default_factory=lambda: ["script", "style", "iframe", "ins", "noscript"])
    noise_regex: list[str] = field(default_factory=list)
    next_page_selector: str | None = None
    paginated_url_mode: str | None = None
    prev_keywords: list[str] = field(default_factory=lambda: ["上一章", "上一頁", "前一章", "上一", "Prev", "Previous"])
    next_keywords: list[str] = field(default_factory=lambda: ["下一章", "下一頁", "后一章", "下一", "Next"])
    next_page_keywords: list[str] = field(default_factory=lambda: ["下一页", "下一頁"])

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "ChapterRule":
        if not data:
            return cls()
        defaults = cls()
        noise = _as_str_list(data.get("noise_regex"), "chapter.noise_regex")
        for idx, pat in enumerate(noise):
            _validate_regex(pat, f"chapter.noise_regex[{idx}]")
        next_page_sel = data.get("next_page_selector")
        if next_page_sel is not None:
            next_page_sel = _check_safe_string(next_page_sel, "chapter.next_page_selector") or None
        pag_mode = data.get("paginated_url_mode")
        if pag_mode is not None:
            pag_mode = _check_safe_string(pag_mode, "chapter.paginated_url_mode") or None
        return cls(
            title=_as_str_list(data.get("title"), "chapter.title", defaults.title),
            content=_as_str_list(data.get("content"), "chapter.content", defaults.content),
            remove_selectors=_as_str_list(
                data.get("remove_selectors"), "chapter.remove_selectors", defaults.remove_selectors
            ),
            noise_regex=noise,
            next_page_selector=next_page_sel,
            paginated_url_mode=pag_mode,
            prev_keywords=_as_str_list(data.get("prev_keywords"), "chapter.prev_keywords", defaults.prev_keywords),
            next_keywords=_as_str_list(data.get("next_keywords"), "chapter.next_keywords", defaults.next_keywords),
            next_page_keywords=_as_str_list(
                data.get("next_page_keywords"), "chapter.next_page_keywords", defaults.next_page_keywords
            ),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "title": list(self.title),
            "content": list(self.content),
            "remove_selectors": list(self.remove_selectors),
            "noise_regex": list(self.noise_regex),
            "next_page_selector": self.next_page_selector,
            "paginated_url_mode": self.paginated_url_mode,
            "prev_keywords": list(self.prev_keywords),
            "next_keywords": list(self.next_keywords),
            "next_page_keywords": list(self.next_page_keywords),
        }


@dataclass
class SiteRule:
    id: str
    name: str
    domains: list[str]
    fetcher: list[str] = field(default_factory=lambda: ["http", "playwright", "jina"])
    charset: str = "auto"
    min_interval: float = 1.5
    priority: int = 50
    book_id_regex: str | None = None
    catalog_url_template: str | None = None
    book_info: BookInfoRule = field(default_factory=BookInfoRule)
    toc: TocRule = field(default_factory=TocRule)
    chapter: ChapterRule = field(default_factory=ChapterRule)
    notes: str = ""

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SiteRule":
        if not isinstance(data, dict):
            raise ValueError("SiteRule phải là JSON object")
        rule_id = _check_safe_string(str(data.get("id", "")), "id")
        if not re.fullmatch(r"[a-z0-9_-]{1,64}", rule_id):
            raise ValueError(f"id rule không hợp lệ: {rule_id!r}")
        name = _check_safe_string(str(data.get("name", rule_id)), "name") or rule_id
        domains = [d.lower().lstrip(".") for d in _as_str_list(data.get("domains"), "domains")]
        if not domains:
            raise ValueError(f"Rule '{rule_id}' phải khai báo ít nhất 1 domain")
        fetchers = [f.lower() for f in _as_str_list(data.get("fetcher"), "fetcher", ["http", "playwright", "jina"])]
        invalid_fetchers = [f for f in fetchers if f not in ALLOWED_FETCHERS]
        if invalid_fetchers:
            raise ValueError(f"Fetcher không hợp lệ trong rule '{rule_id}': {invalid_fetchers}")
        charset = _check_safe_string(str(data.get("charset", "auto")), "charset").lower() or "auto"
        min_interval = float(data.get("min_interval", 1.5))
        if min_interval < 0:
            raise ValueError("min_interval không được âm")
        priority = int(data.get("priority", 50))
        cat_tpl = data.get("catalog_url_template")
        if cat_tpl is not None:
            cat_tpl = _check_safe_string(cat_tpl, "catalog_url_template") or None
        return cls(
            id=rule_id,
            name=name,
            domains=domains,
            fetcher=fetchers or ["http", "playwright", "jina"],
            charset=charset,
            min_interval=min_interval,
            priority=priority,
            book_id_regex=_validate_regex(data.get("book_id_regex"), "book_id_regex"),
            catalog_url_template=cat_tpl,
            book_info=BookInfoRule.from_dict(data.get("book_info")),
            toc=TocRule.from_dict(data.get("toc")),
            chapter=ChapterRule.from_dict(data.get("chapter")),
            notes=str(data.get("notes", "") or ""),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "domains": list(self.domains),
            "fetcher": list(self.fetcher),
            "charset": self.charset,
            "min_interval": self.min_interval,
            "priority": self.priority,
            "book_id_regex": self.book_id_regex,
            "catalog_url_template": self.catalog_url_template,
            "book_info": self.book_info.to_dict(),
            "toc": self.toc.to_dict(),
            "chapter": self.chapter.to_dict(),
            "notes": self.notes,
        }

    def matches_url(self, url: str) -> bool:
        netloc = (urlparse(url).netloc or "").lower().split(":")[0]
        if not netloc:
            return False
        for domain in self.domains:
            if domain == "*":
                continue
            if netloc == domain or netloc.endswith("." + domain):
                return True
        return False
