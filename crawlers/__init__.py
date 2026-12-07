"""
crawlers — Universal Chinese Novel Crawler Engine cho HacDaoTruyen.

Gồm:
- `UniversalFetcher`: tải HTTP async (httpx) + auto-charset + SSRF guard + escalation
- `RuleRegistry` / `RuleEngine`: đọc và thực thi cấu hình nguồn JSON (`crawlers/sources/*.json`)
- `AutoExtractor`: trích xuất tự động (CJK density + URL-cluster TOC) cho trang lạ
- `import_legado_source`: chuyển đổi an toàn BookSource JSON kiểu Legado (阅读)
"""

from crawlers.auto_extractor import (
    clean_chapter_noise,
    extract_chapter_auto,
    extract_toc_auto,
    strip_title_pagination,
)
from crawlers.fetcher import FetchResult, UniversalFetcher, decode_html_bytes, detect_block_signal
from crawlers.rule_engine import RuleEngine, RuleRegistry, import_legado_source
from crawlers.rule_generator import extract_dom_skeleton, generate_site_rule, verify_generated_rule
from crawlers.rule_schema import BookInfoRule, ChapterRule, SiteRule, TocRule

__all__ = [
    "BookInfoRule",
    "ChapterRule",
    "FetchResult",
    "RuleEngine",
    "RuleRegistry",
    "SiteRule",
    "TocRule",
    "UniversalFetcher",
    "clean_chapter_noise",
    "decode_html_bytes",
    "detect_block_signal",
    "extract_chapter_auto",
    "extract_dom_skeleton",
    "extract_toc_auto",
    "generate_site_rule",
    "import_legado_source",
    "strip_title_pagination",
    "verify_generated_rule",
]
