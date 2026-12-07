"""
crawlers/auto_extractor.py
--------------------------
Bộ trích xuất tự động (heuristic) cho MỌI trang truyện Trung Quốc lạ chưa có rule JSON:
  - `extract_chapter_auto`: chấm điểm mật độ chữ Hán (CJK density scoring) để tìm thân chương,
    tự dò nút `上一章`/`下一章`/`下一页` và dọn watermark/quảng cáo.
  - `extract_toc_auto`: gom cụm link theo URL path template + regex tên chương `第...章`,
    tự loại bỏ khối "Chương mới nhất" bị lặp ở đầu trang mục lục, hỗ trợ phân trang mục lục.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup, Tag

from chapter_utils import extract_chapter_number_from_text

CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
CHAPTER_TITLE_RE = re.compile(
    r"(?:第\s*[一二三四五六七八九十百千万零两兩\d]+\s*[章节回卷節话話]"
    r"|序章|楔子|番外|尾声|终章|感言|Chapter\s*\d+|Chương\s*\d+)",
    re.IGNORECASE,
)
TITLE_PAGINATION_RE = re.compile(r"\s*[\(\（]\s*\d+\s*/\s*\d+\s*[\)\）]\s*$")
SITE_SUFFIX_RE = re.compile(r"\s*[-–—_|｜]\s*[^-–—_|｜]{1,28}$")
CATALOG_TITLE_NOISE_RE = re.compile(r"(?:最新章节|最新章節|章节列表|章節列表|章节目录|章節目錄|全文阅读|全文閱讀|无弹窗|無彈窗)+$")

DEFAULT_NOISE_PATTERNS = (
    r"(?i)请收藏|请记住|最新章节|手机版|返回书架|加入书架|推荐票|月票|打赏|求收藏|求推荐",
    r"(?i)笔趣阁|顶点小说|起点中文|晋江文学|八八读书|飘天文学|半夏小说|全本小说",
    r"(?i)本章未完.*(?:点击下一页|继续阅读)|未完待续.*(?:点击|下一页)",
    r"(?i)(?:https?://)?www\.[a-z0-9\-]+\.[a-z]{2,}",
    r"(?i)天才一秒记住|一秒记住.*为您提供|无弹窗.*阅读",
)

_BAD_CLASS_TOKENS = (
    "comment", "sidebar", "recommend", "hot", "rank", "footer", "header",
    "menu", "nav", "ad", "banner", "share", "tool", "btn", "copyright",
    "catalog", "chapter-list", "listmain", "booklist", "related", "tui",
)
_GOOD_CLASS_TOKENS = (
    "content", "chapter", "txtnav", "txtcontent", "read", "article",
    "booktext", "showtxt", "nr_nr", "chaptercontent", "novel-content",
)
_SKIP_HREF_TOKENS = (
    "javascript:", "mailto:", "#", "/login", "/register", "/search",
    "/rank", "/top", "/sort", "/class", "/author", "/bookshelf", "/user",
    "/privacy", "/about", "/contact",
)


def make_soup(html: str) -> BeautifulSoup:
    try:
        return BeautifulSoup(html, "lxml")
    except Exception:
        return BeautifulSoup(html, "html.parser")


def count_cjk(text: str) -> int:
    return len(CJK_RE.findall(text or ""))


def strip_title_pagination(title: str) -> str:
    return TITLE_PAGINATION_RE.sub("", (title or "").strip()).strip()


def resolve_url(href: str | None, base_url: str) -> str | None:
    if not href:
        return None
    href = href.strip()
    if not href or href.startswith(("javascript:", "mailto:", "#")):
        return None
    if not base_url:
        return href if href.startswith("http") else None
    return urljoin(base_url, href)


def clean_chapter_noise(text: str, extra_regexes: list[str] | None = None) -> str:
    """Làm sạch các dòng quảng cáo, watermark, khoảng trắng thừa trong nội dung chương."""
    patterns = list(DEFAULT_NOISE_PATTERNS) + list(extra_regexes or [])
    compiled = [re.compile(p) for p in patterns]
    cleaned: list[str] = []
    for raw_line in (text or "").splitlines():
        line = raw_line.replace("\u3000", " ").replace("\xa0", " ").strip()
        if not line:
            continue
        if any(rx.search(line) for rx in compiled):
            continue
        cleaned.append(line)
    return "\n".join(cleaned)


def _is_hidden_tag(tag: Tag) -> bool:
    style = (tag.get("style") or "").replace(" ", "").lower()
    if "display:none" in style or "visibility:hidden" in style or "font-size:0" in style:
        return True
    cls_tokens = {c.lower() for c in (tag.get("class") or [])}
    return bool(cls_tokens & {"hidden", "hide720", "sr-only", "dn"})


def _same_chapter_next_page(current_url: str, candidate_url: str) -> bool:
    """Nhận diện link trang tiếp theo của CÙNG chương (vd `1234.html` -> `1234_2.html`)."""
    if not current_url or not candidate_url:
        return False
    p_cur = urlparse(current_url)
    p_cand = urlparse(candidate_url)
    if p_cur.netloc.lower() != p_cand.netloc.lower():
        return False
    cur_base = re.sub(r"(?:_\d+)?\.html?$", "", p_cur.path)
    cand_match = re.fullmatch(rf"{re.escape(cur_base)}_(\d+)\.html?", p_cand.path)
    return bool(cand_match)


def extract_navigation_links(
    soup: BeautifulSoup,
    url: str,
    prev_keywords: list[str] | None = None,
    next_keywords: list[str] | None = None,
    next_page_keywords: list[str] | None = None,
) -> tuple[str | None, str | None, str | None]:
    """Trích `(prev_url, next_url, next_page_url)` từ toàn bộ thẻ `<a>` trên trang."""
    prev_kw = prev_keywords or ["上一章", "上一頁", "前一章", "上一", "Prev", "Previous"]
    next_kw = next_keywords or ["下一章", "后一章", "下一", "Next"]
    next_page_kw = next_page_keywords or ["下一页", "下一頁"]

    prev_url: str | None = None
    next_url: str | None = None
    next_page_url: str | None = None

    anchors = soup.find_all("a", href=True)
    for kw in next_page_kw:
        for a in anchors:
            txt = a.get_text(" ", strip=True)
            if kw in txt:
                cand = resolve_url(a.get("href"), url)
                if cand and cand != url:
                    next_page_url = cand
                    break
        if next_page_url:
            break

    for kw in prev_kw:
        for a in anchors:
            txt = a.get_text(" ", strip=True)
            if kw in txt:
                cand = resolve_url(a.get("href"), url)
                if cand and cand != url:
                    prev_url = cand
                    break
        if prev_url:
            break

    for kw in next_kw:
        for a in anchors:
            txt = a.get_text(" ", strip=True)
            if kw in txt:
                cand = resolve_url(a.get("href"), url)
                if not cand or cand == url:
                    continue
                if next_page_url is None and _same_chapter_next_page(url, cand):
                    next_page_url = cand
                    continue
                if cand == next_page_url:
                    continue
                next_url = cand
                break
        if next_url:
            break

    # Nếu nút "下一頁" là link sang chương kế (không cùng gốc URL) và không có "下一章" riêng
    if next_url is None and next_page_url is not None and not _same_chapter_next_page(url, next_page_url):
        # Giữ next_page_url nếu text rõ ràng là "下一页" khi tiêu đề có (1/N)
        pass

    return prev_url, next_url, next_page_url


def extract_chapter_auto(html: str, url: str = "") -> dict[str, Any]:
    """Tự động trích tiêu đề, nội dung chương và link điều hướng từ HTML bất kỳ."""
    if not html:
        return {
            "title": "",
            "content": "",
            "prev_url": None,
            "next_url": None,
            "next_page_url": None,
            "score": 0.0,
            "cjk_chars": 0,
        }

    soup = make_soup(html)
    prev_url, next_url, next_page_url = extract_navigation_links(soup, url)

    # 1. Tiêu đề chương
    title = ""
    for sel in ("h1", ".bookname h1", ".chapter-title", ".read-title", ".title", "h2"):
        el = soup.select_one(sel)
        if el:
            cand = el.get_text(" ", strip=True)
            if cand and len(cand) <= 160:
                title = cand
                break
    if not title and soup.title:
        title = SITE_SUFFIX_RE.sub("", soup.title.get_text(" ", strip=True)).strip()
    title = strip_title_pagination(title) or "Untitled Chapter"

    # 2. Dọn thẻ nhiễu và các widget bình luận/đề cử nhúng bên trong trước khi chấm điểm mật độ
    for tag in soup(["script", "style", "noscript", "iframe", "ins", "svg", "header", "footer", "nav", "aside", "form"]):
        tag.decompose()
    for bad_sel in (
        "#comment", ".comments-area", ".recommend-wrap", ".bh-rec-embed",
        ".recommend-list", ".related", ".sidebar", ".toplink", ".bottomlink",
        ".txtad", ".bottom-ad", ".contentadv",
    ):
        for bad in soup.select(bad_sel):
            bad.decompose()
    for tag in list(soup.find_all(True)):
        if getattr(tag, "attrs", None) and _is_hidden_tag(tag):
            tag.decompose()

    # 3. Chấm điểm từng ứng viên block
    candidates: list[tuple[float, int, Tag]] = []
    for tag in soup.find_all(["div", "article", "section", "main", "td", "dd"]):
        text = tag.get_text("\n", strip=True)
        total_len = len(text)
        if total_len < 80:
            continue
        cjk_n = count_cjk(text)
        if cjk_n < 40 and total_len < 200:
            continue

        link_chars = sum(len(a.get_text("", strip=True)) for a in tag.find_all("a"))
        link_density = link_chars / max(total_len, 1)
        if link_density > 0.45:
            continue

        p_br_count = len(tag.find_all(["p", "br"]))
        cls_id = (" ".join(tag.get("class") or []) + " " + str(tag.get("id") or "")).lower()
        bad_hits = sum(1 for tok in _BAD_CLASS_TOKENS if tok in cls_id)
        good_hits = sum(1 for tok in _GOOD_CLASS_TOKENS if tok in cls_id)

        # Công thức mật độ chữ Hán kết hợp mật độ đoạn và tín hiệu class/id
        effective_chars = cjk_n if cjk_n >= 40 else total_len * 0.5
        score = (
            effective_chars * (1.0 - link_density * 1.4)
            + min(p_br_count, 80) * 15.0
            + good_hits * 180.0
            - bad_hits * 220.0
        )
        candidates.append((score, cjk_n, tag))

    # Fallback cho site cổ điển viết thẳng thân chương vào <body> (vd piaotia.com)
    best_child_cjk = max((c[1] for c in candidates), default=0)
    if soup.body is not None and best_child_cjk < 200:
        body_clone = make_soup(str(soup.body)).body
        if body_clone is not None:
            for sub in list(body_clone.find_all(["table", "div", "h1", "h2", "a"])):
                sub_cjk = count_cjk(sub.get_text("", strip=True))
                if sub.name in ("table", "h1", "h2", "a") or sub_cjk < 200:
                    sub.decompose()
            body_text = clean_chapter_noise(body_clone.get_text("\n", strip=True))
            body_cjk = count_cjk(body_text)
            if body_cjk >= max(150, best_child_cjk * 2):
                return {
                    "title": title,
                    "content": body_text,
                    "prev_url": prev_url,
                    "next_url": next_url,
                    "next_page_url": next_page_url,
                    "score": float(body_cjk),
                    "cjk_chars": body_cjk,
                }

    if not candidates:
        return {
            "title": title,
            "content": "",
            "prev_url": prev_url,
            "next_url": next_url,
            "next_page_url": next_page_url,
            "score": 0.0,
            "cjk_chars": 0,
        }

    candidates.sort(key=lambda item: item[0], reverse=True)
    best_score, best_cjk, best_tag = candidates[0]

    # Ưu tiên container con cụ thể hơn nếu giữ được ≥ 85% chữ Hán của cha (tránh chọn wrapper ngoài)
    for cand_score, cand_cjk, cand_tag in candidates[1:12]:
        if best_tag in cand_tag.parents and cand_cjk >= int(best_cjk * 0.85):
            if cand_score >= best_score * 0.78:
                best_score, best_cjk, best_tag = cand_score, cand_cjk, cand_tag

    # Dọn các div quảng cáo nhỏ còn sót bên trong block đã chọn
    for inner in list(best_tag.find_all(["div", "p", "span", "a"])):
        if inner is best_tag or getattr(inner, "attrs", None) is None:
            continue
        cls_id = (" ".join(inner.get("class") or []) + " " + str(inner.get("id") or "")).lower()
        if any(tok in cls_id for tok in ("ad", "btn", "nav", "share", "tip", "tool", "copyright")):
            inner.decompose()

    raw_text = best_tag.get_text(separator="\n", strip=True)
    content = clean_chapter_noise(raw_text)
    return {
        "title": title,
        "content": content,
        "prev_url": prev_url,
        "next_url": next_url,
        "next_page_url": next_page_url,
        "score": round(best_score, 2),
        "cjk_chars": count_cjk(content),
    }


def _url_path_template(url: str) -> str:
    parsed = urlparse(url)
    path = parsed.path or "/"
    # Thay từng chuỗi số thành {N} để gom nhóm các link chương cùng mẫu
    tpl = re.sub(r"\d+", "{N}", path)
    return f"{parsed.netloc.lower()}{tpl}"


def _dedupe_latest_chapters_prefix(chapters: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Loại bỏ khối 'Chương mới nhất' (6–15 link ở đầu mục lục) thường lặp lại các chương cuối
    theo thứ tự đảo ngược trước khi bắt đầu từ Chương 1.
    """
    if len(chapters) < 8:
        return chapters

    # 1. Nếu URL trong 20 mục đầu xuất hiện lại ở phía sau → cắt bỏ mục lặp ở đầu
    later_urls = {c["url"] for c in chapters[20:]} if len(chapters) > 20 else set()
    if later_urls:
        prefix_dups = 0
        for c in chapters[:20]:
            if c["url"] in later_urls:
                prefix_dups += 1
            else:
                break
        if prefix_dups >= 3:
            chapters = chapters[prefix_dups:]

    # 2. Phát hiện nhảy lùi lớn trong 20 mục đầu (vd 1500, 1499, ..., 1490 rồi tụt về 1, 2, 3)
    if len(chapters) >= 10:
        nums = [c.get("parsed_num") for c in chapters[:20]]
        for idx in range(1, min(18, len(nums))):
            prev_n = nums[idx - 1]
            cur_n = nums[idx]
            if (
                prev_n is not None
                and cur_n is not None
                and prev_n >= 30
                and cur_n <= 5
                and prev_n - cur_n >= 25
            ):
                # Kiểm tra phần sau tăng dần từ cur_n
                tail_ok = idx + 1 < len(nums) and nums[idx + 1] is not None and nums[idx + 1] >= cur_n
                if tail_ok:
                    chapters = chapters[idx:]
                    break

    # 3. Khử trùng lặp theo URL, giữ nguyên thứ tự
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for c in chapters:
        if c["url"] in seen:
            continue
        seen.add(c["url"])
        unique.append(c)
    return unique


def extract_toc_auto(html: str, url: str = "") -> dict[str, Any]:
    """Tự động trích metadata truyện + danh sách chương mục lục từ HTML trang bất kỳ."""
    meta: dict[str, Any] = {
        "title": "",
        "original_title": "",
        "author": "",
        "cover_url": "",
        "genre": "",
        "synopsis": "",
        "chapters": [],
        "reported_chapter_count": 0,
        "scraped_chapter_count": 0,
        "next_toc_url": None,
    }
    if not html:
        return meta

    soup = make_soup(html)
    page_text = soup.get_text(" ", strip=True)
    reported_counts = [int(v) for v in re.findall(r"(?<!\d)(\d{1,6})\s*[章节]", page_text)]

    def _pick(selectors: tuple[str, ...]) -> str:
        for sel in selectors:
            el = soup.select_one(sel)
            if not el:
                continue
            val = el.get("content") if el.name == "meta" else (
                el.get("src") or el.get("data-src") if el.name == "img" else el.get_text(" ", strip=True)
            )
            if val and val.strip():
                return val.strip()
        return ""

    # 1. Metadata
    title = _pick((
        "meta[property='og:novel:book_name']",
        "h1",
        ".book-name",
        ".bookinfo h1",
        ".booknav2 h1",
        "meta[property='og:title']",
    ))
    title = SITE_SUFFIX_RE.sub("", title).strip()
    title = CATALOG_TITLE_NOISE_RE.sub("", title).strip()
    meta["title"] = title
    meta["original_title"] = title

    author = _pick((
        "meta[property='og:novel:author']",
        ".author",
        ".writer",
        "a[href*='author']",
    ))
    if not author:
        m_auth = re.search(r"作\s*者\s*[：:/／]\s*([^\s\|,/，。]{1,30})", page_text)
        if m_auth:
            author = m_auth.group(1).strip()
    meta["author"] = re.sub(r"^作\s*者\s*[：:]\s*", "", author).strip()

    cover = _pick((
        "meta[property='og:image']",
        "img[src*='cover']",
        "img[src*='qdbimg']",
        ".bookimg img",
        ".bookimg2 img",
        "#fmimg img",
    ))
    meta["cover_url"] = resolve_url(cover, url) or ""

    meta["genre"] = _pick((
        "meta[property='og:novel:category']",
        ".tag",
        ".sort",
        ".category",
    ))
    meta["synopsis"] = _pick((
        "meta[property='og:description']",
        "#intro",
        ".intro",
        ".book-intro",
        ".navtxt",
        ".synopsis",
    ))

    # 2. Tìm link trang mục lục kế tiếp (nếu mục lục phân trang)
    for a in soup.find_all("a", href=True):
        t = a.get_text(" ", strip=True)
        if t in ("下一页", "下一頁", "Next", "下页", "下一页»"):
            cand = resolve_url(a.get("href"), url)
            if cand and cand != url:
                meta["next_toc_url"] = cand
                break

    # 3. Gom cụm link chương theo URL path template
    source_host = (urlparse(url).netloc or "").lower()
    clusters: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for a in soup.find_all("a", href=True):
        href_raw = a.get("href") or ""
        if any(tok in href_raw.lower() for tok in _SKIP_HREF_TOKENS):
            continue
        full_url = resolve_url(href_raw, url)
        if not full_url or full_url == url:
            continue
        if source_host and (urlparse(full_url).netloc or "").lower() != source_host:
            continue
        text = a.get_text(" ", strip=True)
        if not text or len(text) > 140:
            continue
        tpl = _url_path_template(full_url)
        # Bỏ qua trang root hoặc path quá ngắn không có phần tử ID
        if "{N}" not in tpl and not CHAPTER_TITLE_RE.search(text):
            continue
        parsed_num = extract_chapter_number_from_text(text)
        clusters[tpl].append({
            "title": strip_title_pagination(text),
            "url": full_url,
            "parsed_num": None if parsed_num == 999999 else parsed_num,
            "matches_chapter": bool(CHAPTER_TITLE_RE.search(text)),
        })

    # Chọn cụm tốt nhất dựa trên số URL duy nhất + tỷ lệ khớp mẫu chương
    best_cluster: list[dict[str, Any]] = []
    best_score = 0.0
    for items in clusters.values():
        uniq_urls = len({i["url"] for i in items})
        if uniq_urls < 3:
            continue
        ch_matches = sum(1 for i in items if i["matches_chapter"])
        ratio = ch_matches / max(len(items), 1)
        # Yêu cầu ít nhất có dấu hiệu chương hoặc cụm link lớn cùng mẫu (≥ 10 chương)
        if ch_matches == 0 and uniq_urls < 10:
            continue
        score = uniq_urls * (1.0 + ratio * 3.0)
        if score > best_score:
            best_score = score
            best_cluster = items

    cleaned = _dedupe_latest_chapters_prefix(best_cluster)
    chapters: list[dict[str, Any]] = []
    for idx, item in enumerate(cleaned, start=1):
        num = item["parsed_num"] if item["parsed_num"] is not None else idx
        chapters.append({
            "number": num,
            "title": item["title"],
            "url": item["url"],
        })

    meta["chapters"] = chapters
    meta["scraped_chapter_count"] = len(chapters)
    meta["reported_chapter_count"] = max(reported_counts + [len(chapters)], default=len(chapters))
    return meta
