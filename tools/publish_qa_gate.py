#!/usr/bin/env python3
"""
Cổng kiểm duyệt tiếng Việt & chuẩn hoá tiêu đề chương trước khi publish lên D1/R2.

Dùng chung cho:
- migrate_to_cloudflare.py (chặn chương còn sót tiếng Trung, tiếng Anh, hoặc rỗng)
- tools/site_healthcheck.py (kiểm tra mẫu chương mới nhất trên production)
- tools/fix_chapter_titles_from_r2.py (chuẩn hoá tiêu đề mục lục không dấu)
"""
from __future__ import annotations

import re

FAILED_MARKER = "[Translation failed"
HAN_RE = re.compile(r"[\u4e00-\u9fff]")
LETTER_RE = re.compile(r"[A-Za-zÀ-ỹ]")
VI_ACCENT_RE = re.compile(
    r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ"
    r"ÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ]"
)
PAGINATION_RE = re.compile(r"\s*[\(\（]\s*\d+\s*/\s*\d+\s*[\)\）]\s*$")
UGLY_SLUG_TITLE_RE = re.compile(r"^(?:\d{1,5}[_\-\s]+)?chuong[\s_\-]+(\d+)(?:[\s:_\-]+(.*))?$", re.I)

MAX_HAN_CHARS = 20
MAX_HAN_RATIO = 0.05
MIN_VI_DIACRITIC_RATIO = 0.03
MIN_BODY_CHARS = 150


def has_vi_diacritics(text: str) -> bool:
    return bool(VI_ACCENT_RE.search(text or ""))


def is_ugly_chapter_title(title: str) -> bool:
    """Phát hiện tiêu đề chương dạng tên file không dấu: '0001_chuong 1 xuyen viet...'."""
    t = (title or "").strip()
    if not t:
        return True
    if UGLY_SLUG_TITLE_RE.match(t):
        return True
    # Dài > 20 ký tự, không có dấu tiếng Việt, chứa gạch dưới kiểu tên file
    if len(t) > 20 and "_" in t and not has_vi_diacritics(t):
        return True
    return False


def extract_clean_chapter_title(
    text: str,
    fallback_title: str = "",
    chapter_num: int | None = None,
) -> str:
    """
    Rút tiêu đề chương tiếng Việt sạch từ nội dung markdown (ưu tiên dòng H1 `# ...`
    hoặc dòng đầu `Chương N...`). Gỡ hậu tố phân trang `(1/2)` và làm đẹp fallback
    dạng `0001_chuong 1 ...`.
    """
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()][:10]
    for ln in lines:
        if ln.startswith("#"):
            candidate = PAGINATION_RE.sub("", ln.lstrip("#").strip()).strip()
            if candidate and not is_ugly_chapter_title(candidate):
                return candidate
        if re.match(r"^chương\s+\d+", ln, re.I):
            candidate = PAGINATION_RE.sub("", ln).strip()
            if candidate and not is_ugly_chapter_title(candidate):
                return candidate

    fb = PAGINATION_RE.sub("", (fallback_title or "").replace("_VI", "")).strip()
    m = UGLY_SLUG_TITLE_RE.match(fb)
    if m:
        num = m.group(1)
        rest = (m.group(2) or "").replace("_", " ").replace("-", " ").strip()
        rest = re.sub(r"\s+", " ", rest)
        if rest:
            rest = rest[0].upper() + rest[1:]
            return f"Chương {num}: {rest}"
        return f"Chương {num}"

    if fb:
        return fb
    return f"Chương {chapter_num}" if chapter_num is not None else "Chương"


def check_chapter_vi(
    text: str,
    title: str = "",
    chapter_number: int = 1,
    min_chars: int = MIN_BODY_CHARS,
) -> dict:
    """
    Kiểm duyệt chất lượng tiếng Việt của 1 chương trước khi publish hoặc trong healthcheck.
    Trả về dict: {ok, issues, han_chars, han_ratio, vi_diacritic_ratio, length}.
    """
    body = (text or "").strip()
    issues: list[str] = []
    length = len(body)

    if FAILED_MARKER in body:
        issues.append("failed_marker: chứa '[Translation failed'")

    if length == 0:
        issues.append("empty: nội dung chương rỗng")
    elif chapter_number > 0 and length < min_chars:
        issues.append(f"too_short: chỉ có {length} ký tự (< {min_chars})")

    han_chars = len(HAN_RE.findall(body))
    non_space = max(1, len(re.sub(r"\s+", "", body)))
    han_ratio = round(han_chars / non_space, 4)

    letters = len(LETTER_RE.findall(body))
    vi_accents = len(VI_ACCENT_RE.findall(body))
    vi_ratio = round(vi_accents / max(1, letters), 4)

    # Sách sử liệu / văn học cổ Việt Nam (Việt Nam Sử Lược, Đại Việt Sử Ký Toàn Thư,
    # Truyền Kỳ Mạn Lục...) có trích chú hoặc thơ Hán văn song hành hợp lệ (≤ 8%
    # tổng ký tự trên văn bản tiếng Việt dài có mật độ dấu >= 10%). Văn bản dịch sót
    # tiếng Trung hoặc mật độ dấu thấp vẫn bị chặn cứng.
    classical_vi_citations = length >= 1000 and vi_ratio >= 0.10 and han_ratio <= 0.08
    if (length >= 50 and han_ratio > MAX_HAN_RATIO and not classical_vi_citations) or (han_chars > MAX_HAN_CHARS and not classical_vi_citations):
        issues.append(f"han_chars={han_chars} ({han_ratio * 100:.1f}% ký tự Hán còn sót)")

    if length >= 200 and letters >= 100 and vi_ratio < MIN_VI_DIACRITIC_RATIO:
        issues.append(
            f"not_vietnamese: tỉ lệ chữ có dấu tiếng Việt quá thấp ({vi_ratio * 100:.1f}% < {MIN_VI_DIACRITIC_RATIO * 100:.0f}%)"
        )

    if title and len(HAN_RE.findall(title)) > 5:
        issues.append("title_has_han: tiêu đề chương còn nhiều chữ Hán")

    return {
        "ok": len(issues) == 0,
        "issues": issues,
        "han_chars": han_chars,
        "han_ratio": han_ratio,
        "vi_diacritic_ratio": vi_ratio,
        "length": length,
    }
