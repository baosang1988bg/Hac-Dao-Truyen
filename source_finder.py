"""
source_finder.py
-----------------
Tìm URL trang truyện thật trên Qidian / novel543 / 69shuba từ tên truyện.

Không đoán URL (khác discover.py cũ) — search DuckDuckGo Lite thật, rồi
verify từng candidate bằng cách scrape thật (source_finder.probe_candidate
dùng NovelScraper.fetch_novel_metadata đã có sẵn trong scraper.py).
"""

import json
import re
import urllib.parse
import urllib.request
from collections.abc import Callable

from crawlers.rule_engine import RuleRegistry
from scraper import NovelScraper

_BASE_SOURCE_DOMAINS = {
    "qidian.com": "qidian",
    "novel543.com": "novel543",
    "69shuba.com": "69shuba",
    "69shuba.tw": "69shuba",
    "69shu.com": "69shuba",
    "ixdzs8.com": "ixdzs8",
    "ixdzs.com": "ixdzs",
    "fanqienovel.com": "fanqie",
    "faloo.com": "faloo",
    "truyendich.ai": "truyendich",
}


def _load_source_domains() -> dict[str, str]:
    merged = dict(_BASE_SOURCE_DOMAINS)
    try:
        reg = RuleRegistry()
        for domain, rule_id in reg.all_domains_map().items():
            merged.setdefault(domain, rule_id)
    except Exception:
        pass
    return merged


SOURCE_DOMAINS = _load_source_domains()

_SOURCE_PRIORITY = {
    "69shuba": 0,
    "novel543": 1,
    "ixdzs8": 2,
    "ixdzs": 3,
    "twkan": 4,
    "piaotia": 5,
    "xbanxia": 6,
    "uukanshu": 7,
    "quanben": 8,
    "shuhaige": 9,
    "dxmwx": 10,
    "shukeba": 11,
    "biquge_common": 12,
    "fanqie": 14,
    "faloo": 15,
    "qidian": 16,
    "truyendich": 17,
}

_UNKNOWN_SKIP_DOMAINS = frozenset({
    "baidu.com", "baike.baidu.com", "zhihu.com", "douban.com", "weibo.com",
    "bilibili.com", "youtube.com", "facebook.com", "wikipedia.org", "reddit.com",
    "amazon.com", "jd.com", "taobao.com", "duckduckgo.com", "google.com",
})

_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

_CHINESE_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_MIRROR_SITE_FILTER = (
    "小说 (site:69shuba.com OR site:novel543.com OR "
    "site:ixdzs8.com OR site:truyendich.ai)"
)


def _normalize_title(title: str) -> str:
    """Bỏ khoảng trắng/dấu câu để so khớp tiêu đề tiếng Trung."""
    return re.sub(r"[\W_]+", "", title, flags=re.UNICODE).lower()


def _generate_chinese_query_text(prompt: str) -> str:
    """Gọi Gemini qua hạ tầng key/model rotation sẵn có của NovelTranslator."""
    from translator import NovelTranslator

    translator = NovelTranslator()
    if translator._gemini is None:
        raise RuntimeError("Gemini không khả dụng để đề xuất tên tiếng Trung")
    return translator._call_gemini(prompt, max_retries=2)


def suggest_chinese_queries(
    query: str,
    author: str = "",
    generator: Callable[[str], str] | None = None,
) -> list[str]:
    """
    Đề xuất tối đa 3 query tiếng Trung để search.

    Gemini chỉ sinh cụm từ tìm kiếm, không sinh URL. Lỗi API hoặc output sai
    định dạng trả về [] để find_source() fallback sang query gốc.
    """
    original = " ".join(part for part in (query.strip(), author.strip()) if part)
    if _CHINESE_RE.search(original):
        return [original]

    prompt = f"""Bạn hỗ trợ tìm tiểu thuyết mạng Trung Quốc từ thông tin tiếng Việt.
Hãy suy luận tối đa 3 cụm từ tìm kiếm tiếng Trung có khả năng cao nhất.
Tên truyện: {query.strip()}
Tác giả: {author.strip() or '(không có)'}

Chỉ trả về một JSON array gồm các chuỗi query. Không trả URL, markdown hay giải thích.
Mỗi query nên chứa tên truyện tiếng Trung và thêm tên tác giả tiếng Trung nếu suy luận được.
"""
    try:
        raw = (generator or _generate_chinese_query_text)(prompt).strip()
        start, end = raw.find("["), raw.rfind("]")
        if start < 0 or end < start:
            return []
        parsed = json.loads(raw[start:end + 1])
    except Exception as e:
        print(f"[!] suggest_chinese_queries: không thể tạo query tiếng Trung: {e}")
        return []

    queries = []
    for item in parsed if isinstance(parsed, list) else []:
        candidate = " ".join(str(item).split())
        if candidate and _CHINESE_RE.search(candidate) and candidate not in queries:
            queries.append(candidate)
        if len(queries) == 3:
            break
    return queries


def detect_source(url: str) -> str | None:
    """Trả về tên nguồn được hỗ trợ hoặc None nếu domain lạ."""
    netloc = urllib.parse.urlparse(url).netloc.lower()
    for domain, source in SOURCE_DOMAINS.items():
        if netloc == domain or netloc.endswith("." + domain):
            return source
    return None


def _extract_book_id(source: str, url: str) -> str | None:
    """Trích book_id để khử trùng lặp — mỗi site 1 định dạng path khác nhau."""
    path = urllib.parse.urlparse(url).path
    if source in ("qidian", "69shuba"):
        m = re.search(r"/book/(\d+)", path) or re.search(r"/txt/(\d+)", path)
        return m.group(1) if m else None
    if source == "novel543":
        parts = [p for p in path.split("/") if p]
        return parts[0] if parts and parts[0].isdigit() else None
    if source == "fanqie":
        m = re.search(r"/page/(\d+)", path)
        return m.group(1) if m else None
    if source == "faloo":
        m = re.search(r"/(\d+)\.html", path)
        return m.group(1) if m else None
    if source in ("ixdzs8", "ixdzs"):
        m = re.search(r"/(?:read/)?([A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)(?:/|\.|$)", path)
        return m.group(1) if m else None
    if source == "truyendich":
        parts = [part for part in path.split("/") if part]
        return parts[1] if len(parts) >= 2 and parts[0] == "doc-truyen" else None
    try:
        rule = RuleRegistry().get_by_id(source)
        if rule and rule.book_id_regex:
            m = re.search(rule.book_id_regex, path)
            if m:
                return m.group(1)
    except Exception:
        pass
    m_generic = re.search(r"/(\d{2,})", path)
    return m_generic.group(1) if m_generic else None


def _normalize_catalog_url(source: str, book_id: str, url: str) -> str:
    """Chuẩn hóa mọi result/chapter URL về trang catalog mà scraper hiểu."""
    if source == "qidian":
        return f"https://www.qidian.com/book/{book_id}/"
    if source == "novel543":
        return f"https://www.novel543.com/{book_id}/dir"
    if source == "ixdzs8":
        return f"https://ixdzs8.com/read/{book_id}/"
    if source == "ixdzs":
        return f"https://ixdzs.com/read/{book_id}/"
    if source == "truyendich":
        return f"https://truyendich.ai/doc-truyen/{book_id}"
    if source == "69shuba":
        parsed = urllib.parse.urlparse(url)
        return f"{parsed.scheme or 'https'}://{parsed.netloc}/book/{book_id}/"
    try:
        rule = RuleRegistry().get_by_id(source)
        if rule and rule.catalog_url_template and "{book_id}" in rule.catalog_url_template:
            return rule.catalog_url_template.replace("{book_id}", book_id)
    except Exception:
        pass
    return url


def _extract_duckduckgo_links(html: str) -> list[str]:
    """Giải mã link thật ('uddg=') từ trang kết quả DuckDuckGo Lite/HTML."""
    links = []
    for href in re.findall(r'href="([^"]+)"', html):
        if "uddg=" not in href:
            continue
        parsed = urllib.parse.urlparse(href if href.startswith("http") else "https:" + href)
        qs = urllib.parse.parse_qs(parsed.query)
        if "uddg" in qs:
            links.append(qs["uddg"][0])
    return links


def search_candidates(query: str, max_results: int = 15, allow_unknown_domains: bool = False) -> list[dict]:
    """
    Search DuckDuckGo Lite cho `query`, trả về candidate thuộc
    các site trong SOURCE_DOMAINS (tự động gồm toàn bộ RuleRegistry), đã khử trùng lặp
    theo book_id và sắp theo độ ưu tiên nguồn dễ scrape trước.
    Khi `allow_unknown_domains=True`, giữ thêm các domain lạ (ưu tiên thấp hơn) để AutoExtractor thử.

    Không raise khi lỗi mạng — trả về [] để find_source() fallback êm.
    """
    url = "https://html.duckduckgo.com/html/?" + urllib.parse.urlencode({"q": query})
    req = urllib.request.Request(url, headers={"User-Agent": _UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            html = resp.read().decode("utf-8", errors="ignore")
    except Exception as e:
        print(f"[!] search_candidates: lỗi search DuckDuckGo: {e}")
        return []

    seen_keys = set()
    candidates = []
    for link in _extract_duckduckgo_links(html):
        source = detect_source(link)
        if not source:
            if not allow_unknown_domains:
                continue
            netloc = (urllib.parse.urlparse(link).netloc or "").lower().split(":")[0]
            if not netloc or any(netloc == bad or netloc.endswith("." + bad) for bad in _UNKNOWN_SKIP_DOMAINS):
                continue
            source = f"auto:{netloc}"
            book_id = urllib.parse.urlparse(link).path.strip("/") or "root"
        else:
            book_id = _extract_book_id(source, link)
            if not book_id:
                continue
        key = f"{source}:{book_id}"
        if key in seen_keys:
            continue
        seen_keys.add(key)
        candidates.append({
            "source": source,
            "book_id": book_id,
            "url": link if source.startswith("auto:") else _normalize_catalog_url(source, book_id, link),
        })

    candidates.sort(key=lambda c: _SOURCE_PRIORITY.get(c["source"], 99))
    return candidates[:max_results]


async def probe_candidate(scraper: "NovelScraper", candidate: dict) -> dict:
    """
    Verify 1 candidate bằng cách scrape thật metadata + mục lục.
    Không bao giờ raise — lỗi bất kỳ (network/Playwright) → valid=False.
    """
    try:
        meta = await scraper.fetch_novel_metadata(candidate["url"])
    except Exception as e:
        print(f"[!] probe_candidate: lỗi probe {candidate['url']}: {e}")
        meta = None

    chapters = (meta or {}).get("chapters") or []
    scraped_count = len(chapters)
    reported_count = (meta or {}).get("reported_chapter_count") or scraped_count
    import_ready = bool(meta) and scraped_count > 0 and scraped_count >= reported_count
    return {
        **candidate,
        "valid": bool(meta) and scraped_count > 0,
        "import_ready": import_ready,
        "chapter_count": reported_count,
        "scraped_chapter_count": scraped_count,
        "title": (meta or {}).get("title", ""),
        "author": (meta or {}).get("author", ""),
    }


async def find_source(query: str, max_results: int = 15, author: str = "") -> dict | None:
    """
    Tìm + verify nguồn thật cho `query`. Trả None nếu không có candidate nào
    (search rỗng) — phân biệt với {"best": None, "all": [...]} khi có
    candidate nhưng không cái nào scrape được.
    """
    original_query = " ".join(part for part in (query.strip(), author.strip()) if part)
    search_queries = suggest_chinese_queries(query, author)
    if original_query and original_query not in search_queries:
        search_queries.append(original_query)

    candidates = []
    seen_keys = set()
    expanded_queries = []
    for search_query in search_queries:
        expanded_queries.extend((search_query, f"{search_query} {_MIRROR_SITE_FILTER}"))

    for search_query in expanded_queries:
        print(f"[*] Đang tìm với query: {search_query}")
        for candidate in search_candidates(search_query, max_results):
            key = (candidate["source"], candidate["book_id"])
            if key in seen_keys:
                continue
            seen_keys.add(key)
            candidates.append(candidate)
            if len(candidates) == max_results:
                break
        if len(candidates) == max_results:
            break

    if not candidates:
        return None

    scraper = NovelScraper()
    await scraper.start()
    probed = []
    expected_title = _normalize_title(query) if _CHINESE_RE.search(query) else ""
    try:
        for candidate in candidates:
            item = await probe_candidate(scraper, candidate)
            item["title_match"] = (
                _normalize_title(item["title"]) == expected_title
                if expected_title and item["title"]
                else None
            )
            probed.append(item)
    finally:
        await scraper.close()

    valid = [
        c for c in probed
        if c["import_ready"] and c["title_match"] is not False
    ]
    valid.sort(
        key=lambda c: (
            -c["chapter_count"],
            _SOURCE_PRIORITY.get(c["source"], 99),
        )
    )

    return {
        "best": valid[0] if valid else None,
        "mirrors": [c["url"] for c in valid[1:4]],
        "all": probed,
    }
