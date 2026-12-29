"""
chapter_utils.py
----------------
Các hàm tiện ích thuần (không side-effect ngoài filesystem đọc) dùng chung
cho main.py, pipeline.py, các router API và tools/:

  - chinese_to_arabic / extract_chapter_number_from_text : parse số chương
  - split_chapter_content / _split_at_sentence           : chia nhỏ chương dài
  - safe_filename                                        : làm sạch tên file
  - is_already_translated / is_failed_translation        : kiểm tra trạng thái file dịch
  - is_split_original / get_split_part_count             : nhận diện chương đã split
"""

import os
import re


# ── Parse số chương ───────────────────────────────────────────────────────────

def chinese_to_arabic(cn_str: str) -> int:
    """Chuyển số Trung Quốc (一, 二十四, 三百...) sang số Ả Rập."""
    cn_num = {
        '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
        '十': 10, '百': 100, '千': 1000, '廿': 20, '卅': 30
    }
    clean_str = ""
    for char in cn_str:
        if char in cn_num:
            clean_str += char
    if not clean_str:
        return 0
    val = 0
    temp = 0
    for char in clean_str:
        num = cn_num[char]
        if num == 10:
            if temp == 0:
                temp = 1
            val += temp * 10
            temp = 0
        elif num == 100:
            if temp == 0:
                temp = 1
            val += temp * 100
            temp = 0
        elif num == 1000:
            if temp == 0:
                temp = 1
            val += temp * 1000
            temp = 0
        else:
            temp = num
    val += temp
    return val


def extract_chapter_number_from_text(text: str) -> int:
    """Trích số chương từ tiêu đề/tên file (hỗ trợ cả số Trung Quốc: 第二十四章)."""
    m = re.search(r'\d+', text)
    if m:
        return int(m.group())
    m_cn = re.search(r'第([一二三四五六七八九十百千廿卅]+)章', text)
    if m_cn:
        return chinese_to_arabic(m_cn.group(1))
    m_cn_loose = re.search(r'([一二三四五六七八九十百千廿卅]+)章', text)
    if m_cn_loose:
        return chinese_to_arabic(m_cn_loose.group(1))
    return 999999


# ── Chapter split ─────────────────────────────────────────────────────────────

# Ngưỡng ký tự tối đa mỗi phần khi split chương lớn.
# 4500 chars ≈ 6750 tokens (1 Chinese char ≈ 1.5 token) → an toàn cho mọi model.
CHAPTER_SPLIT_THRESHOLD = int(os.getenv("CHAPTER_SPLIT_THRESHOLD", "4500"))


def split_chapter_content(content: str, threshold: int = CHAPTER_SPLIT_THRESHOLD) -> list[str]:
    """
    Chia nội dung chương dài thành các phần <= threshold ký tự.
    Tách tại ranh giới đoạn văn (dòng trống) để không cắt giữa câu.
    Nếu 1 đoạn đơn > threshold thì tách tại dấu câu cuối câu (。！？\n).

    Returns: list[str] — mỗi phần là 1 đoạn nội dung hoàn chỉnh.
    """
    if len(content) <= threshold:
        return [content]

    # Tách thành các đoạn tự nhiên (theo dòng trống)
    paragraphs = [p.strip() for p in content.split('\n\n') if p.strip()]
    if not paragraphs:
        paragraphs = [p.strip() for p in content.split('\n') if p.strip()]

    parts: list[str] = []
    current: list[str] = []
    current_len = 0

    for para in paragraphs:
        para_len = len(para) + 2  # +2 cho \n\n

        # Nếu 1 đoạn đơn vượt threshold → tách thêm tại dấu câu
        if para_len > threshold:
            # Flush current trước
            if current:
                parts.append('\n\n'.join(current))
                current = []
                current_len = 0
            # Tách đoạn lớn tại dấu câu
            sub = _split_at_sentence(para, threshold)
            parts.extend(sub)
            continue

        if current_len + para_len > threshold and current:
            parts.append('\n\n'.join(current))
            current = []
            current_len = 0

        current.append(para)
        current_len += para_len

    if current:
        parts.append('\n\n'.join(current))

    return [p for p in parts if p.strip()]


def _split_at_sentence(text: str, threshold: int) -> list[str]:
    """Tách text tại dấu câu Chinese/Vietnamese khi đoạn quá dài."""
    # Dấu câu kết thúc câu
    sentence_ends = re.compile(r'(?<=[。！？\?\!])\s*')
    sentences = sentence_ends.split(text)
    parts = []
    current = ""
    for sent in sentences:
        if len(current) + len(sent) > threshold and current:
            parts.append(current.strip())
            current = sent
        else:
            current += sent
    if current.strip():
        parts.append(current.strip())
    return parts if parts else [text]


# ── File helpers ──────────────────────────────────────────────────────────────

def safe_filename(name: str) -> str:
    """Loại ký tự đặc biệt khỏi tên file (giữ chữ/số/khoảng trắng/-/_)."""
    return "".join(c for c in name if c.isalnum() or c in (" ", "-", "_")).strip()


_PAGINATION_SUFFIX_RE = re.compile(r"\s*[\(\（]\s*\d+\s*/\s*\d+\s*[\)\）]\s*$")

_SOURCE_ERROR_TITLE_ZH_RE = re.compile(
    r"(?:章節錯誤|章节错误|^\s*缺\s*\d+\s*$)",
    re.IGNORECASE,
)
_SOURCE_ERROR_BODY_ZH_RE = re.compile(
    r"(?:章節錯誤|章节错误)[^\n]{0,30}(?:暫時看不了|暂时看不了|暫時無法查看|暂时无法查看)"
    r"|可以先看下一章",
    re.IGNORECASE,
)
_SOURCE_ERROR_TITLE_VI_RE = re.compile(
    r"^(?:#\s*)?(?:Chương\s+\d+\s*[:\-]\s*)?(?:Lỗi\s*chương(?:\s*\d+)?|Sót\s*\d+)\s*$",
    re.IGNORECASE,
)
_SOURCE_ERROR_BODY_VI_RE = re.compile(
    r"(?:chương\s+bị\s+lỗi|lỗi\s+chương)[^\n]{0,40}tạm\s+thời\s+không\s+(?:thể\s+)?xem"
    r"|(?:bạn\s+)?có\s+thể\s+(?:xem|đọc)\s+chương\s+tiếp\s+theo\s+trước",
    re.IGNORECASE,
)

# Ngưỡng tối đa để coi 1 trang ngắn là placeholder báo lỗi nguồn (tránh false positive
# nếu 1 chương truyện dài bình thường vô tình có câu thoại nhắc tới "lỗi chương").
_SOURCE_ERROR_MAX_LEN = 1800


def strip_pagination_suffix(title: str) -> str:
    """Bỏ hậu tố phân trang cuối tiêu đề, ví dụ '(1/2)', '（2/2）'."""
    if not title:
        return ""
    return _PAGINATION_SUFFIX_RE.sub("", title).strip()


def is_source_error_page(title: str, content: str) -> bool:
    """Nhận diện trang báo lỗi placeholder từ nguồn (vd novel543 '章節錯誤1932' /
    '暫時看不了') ở cả bản thô tiếng Trung lẫn bản đã lỡ dịch sang tiếng Việt."""
    clean_title = (title or "").strip().lstrip("#").strip()
    clean_body = (content or "").strip()
    body_len = len(clean_body)

    if _SOURCE_ERROR_TITLE_ZH_RE.search(clean_title):
        return True
    if _SOURCE_ERROR_TITLE_VI_RE.match(clean_title) and body_len < _SOURCE_ERROR_MAX_LEN:
        return True
    if body_len < _SOURCE_ERROR_MAX_LEN:
        if _SOURCE_ERROR_BODY_ZH_RE.search(clean_body):
            return True
        if _SOURCE_ERROR_BODY_VI_RE.search(clean_body):
            return True
    return False


_JINA_HEADER_PREFIXES = (
    "Title:",
    "URL Source:",
    "Published Time:",
    "Markdown Content:",
    "Warning:",
)
_JINA_NOISE_LINE_RE = re.compile(
    r"^(?:"
    r"!\s*\[[^\]]*\]\([^\)]+\)"
    r"|\*\s*(?:\[首页\]|\[首頁\]|/|\[[^\]]*\]\(https?://[^\)]+\)|目錄|設置|收藏|書頁|顶部|頂部|分享|報錯|上頁|下頁)$"
    r"|\[上一章\]\([^\)]+\)\s*\|"
    r"|\[聯絡我們\]\([^\)]+\)"
    r"|溫馨提示\s*[:：]|温馨提示\s*[:：]"
    r"|閱讀進度\s*[:：]|阅读进度\s*[:：]"
    r"|主題模式\s*[:：]|主题模式\s*[:：]"
    r"|字體選擇\s*[:：]|字体选择\s*[:：]"
    r"|默認\s+思源黑體|默认\s+思源黑体"
    r"|確定\s+恢復默認|确定\s+恢复默认"
    r"|設置\s*$|设置\s*$"
    r")",
    re.IGNORECASE,
)
_JINA_AD_DOMAIN_RE = re.compile(
    r"(?:ad2iction\.com|genieesspv\.jp|gssprt\.jp|doubleclick\.net|googlesyndication\.com)",
    re.IGNORECASE,
)


def clean_jina_chapter_markdown(jina_md: str) -> str:
    """Làm sạch rác header/footer/quảng cáo do Jina Reader trả về trên trang chương
    (đặc biệt novel543.com: Title/URL Source, breadcrumb, ảnh quảng cáo, 溫馨提示,
    menu cài đặt đọc) để AI không dịch nhầm vào nội dung chương."""
    if not jina_md:
        return ""
    lines = jina_md.splitlines()
    # Nếu có dòng 'Markdown Content:', bỏ toàn bộ block metadata phía trên nó
    start_idx = 0
    for idx, line in enumerate(lines[:15]):
        if line.strip().startswith("Markdown Content:"):
            start_idx = idx + 1
            break

    cleaned: list[str] = []
    for line in lines[start_idx:]:
        stripped = line.strip()
        if not stripped:
            if cleaned and cleaned[-1] != "":
                cleaned.append("")
            continue
        if any(stripped.startswith(p) for p in _JINA_HEADER_PREFIXES):
            continue
        if _JINA_AD_DOMAIN_RE.search(stripped):
            continue
        if _JINA_NOISE_LINE_RE.search(stripped):
            continue
        cleaned.append(stripped)

    while cleaned and cleaned[-1] == "":
        cleaned.pop()
    return "\n".join(cleaned)


def is_already_translated(path: str) -> bool:
    """File dịch đã tồn tại và không rỗng."""
    return os.path.exists(path) and os.path.getsize(path) > 0


def is_failed_translation(path: str) -> bool:
    """Kiểm tra xem file đã dịch có phải là bản lỗi không (translation failed
    hoặc trang báo lỗi placeholder từ nguồn đã lỡ bị dịch)."""
    if not os.path.exists(path):
        return False
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read(2000)
        if "[Translation failed" in content[:400]:
            return True
        first_line = content.splitlines()[0] if content else ""
        if os.path.getsize(path) < 2500 and is_source_error_page(first_line, content):
            return True
        return False
    except Exception:
        return False


def is_split_original(raw_dir: str, stem: str) -> bool:
    """
    Kiểm tra xem file này có phải là file gốc đã được split không.
    Dấu hiệu: tồn tại file stem-1.txt trong cùng thư mục.
    """
    return os.path.exists(os.path.join(raw_dir, f"{stem}-1.txt"))


def get_split_part_count(raw_dir: str, stem: str) -> int:
    """Đếm số phần split của file gốc (stem-1.txt, stem-2.txt, ...)."""
    count = 0
    for i in range(1, 20):
        if os.path.exists(os.path.join(raw_dir, f"{stem}-{i}.txt")):
            count = i
        else:
            break
    return count
