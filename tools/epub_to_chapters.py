#!/usr/bin/env python3
"""
epub_to_chapters.py — Trích xuất synopsis và/hoặc từng chương từ EPUB.

Dùng khi:
  - Muốn hiển thị giới thiệu truyện (synopsis) trên web mà không cần tải EPUB.
  - Muốn có text chương để đọc online qua Reader hiện tại.

Sử dụng:
  python tools/epub_to_chapters.py --slug <slug> [options]

Options:
  --slug           Slug truyện (bắt buộc)
  --epub-path      Đường dẫn EPUB (mặc định: novels/<slug>/book.epub)
  --synopsis-only  Chỉ trích synopsis, không tách chương
  --chapters-only  Chỉ tách chương, không lấy synopsis
  --overwrite      Ghi đè file đã tồn tại
  --out-dir        Thư mục đầu ra (mặc định: novels/<slug>/translated/)
  --dry-run        In kết quả mà không ghi file
"""

import argparse
import os
import posixpath
import re
import statistics
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter
from html import unescape
from html.parser import HTMLParser
from pathlib import Path

if sys.stdout.encoding != 'utf-8':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

# ── Đảm bảo chạy được từ root project ─────────────────────────────────────────
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


# ── HTML → Markdown converter (giữ định dạng đậm/nghiêng/heading/hr) ──────────

_MD_ESCAPE_RE = re.compile(r'([\\`*_])')


def _escape_md(text: str) -> str:
    """Escape các ký tự markdown đặc biệt trong text thô, tránh format lạ ngoài ý muốn."""
    return _MD_ESCAPE_RE.sub(r'\\\1', text)


class _HtmlToText(HTMLParser):
    """Convert HTML sang Markdown, giữ nguyên format gốc (đậm/nghiêng/heading/hr),
    không cần beautifulsoup4."""

    SKIP_TAGS = {'script', 'style', 'img', 'figure', 'svg', 'meta', 'link',
                 'head', 'nav', 'footer', 'aside'}
    HEADING_TAGS = {'h1', 'h2', 'h3', 'h4', 'h5', 'h6'}
    BLOCK_TAGS = {'p', 'div', 'li', 'blockquote', 'dd', 'dt'}
    BOLD_TAGS = {'b', 'strong'}
    ITALIC_TAGS = {'i', 'em', 'cite'}

    def __init__(self):
        super().__init__()
        self.result: list[str] = []
        self._skip_depth = 0
        self._in_heading = False
        self._heading_tag = ''
        self._buf = ''
        self._block_depth = 0  # cho phép block lồng nhau (vd <div><p>...)

    def _in_content_ctx(self) -> bool:
        return self._in_heading or self._block_depth > 0

    def handle_starttag(self, tag, attrs):
        if self._skip_depth > 0:
            self._skip_depth += 1
            return
        if tag in self.SKIP_TAGS:
            self._skip_depth = 1
            return
        if tag in self.HEADING_TAGS:
            self._in_heading = True
            self._heading_tag = tag
            self._buf = ''
        elif tag in self.BLOCK_TAGS:
            if self._block_depth == 0:
                self._buf = ''
            self._block_depth += 1
        elif tag in self.BOLD_TAGS:
            if self._in_content_ctx():
                self._buf += '**'
        elif tag in self.ITALIC_TAGS:
            if self._in_content_ctx():
                self._buf += '*'
        elif tag == 'br':
            if self._in_content_ctx():
                self._buf += '  \n'
            else:
                self.result.append('')
        elif tag == 'hr':
            self.result.append('---')

    def handle_startendtag(self, tag, attrs):
        # Thẻ tự đóng kiểu <br/>, <hr/>, <head/> — PHẢI gọi cả start lẫn end,
        # nếu không skip_depth (vd sau <head/>) sẽ không bao giờ giảm lại,
        # khiến toàn bộ nội dung phía sau bị coi là "đang skip".
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self._skip_depth > 0:
            self._skip_depth -= 1
            return
        if tag in self.HEADING_TAGS and self._in_heading:
            text = self._buf.strip()
            if text:
                prefix = '#' * int(tag[1])
                self.result.append(f'{prefix} {text}')
            self._in_heading = False
            self._buf = ''
        elif tag in self.BLOCK_TAGS and self._block_depth > 0:
            self._block_depth -= 1
            if self._block_depth == 0:
                text = self._buf.strip()
                if text:
                    self.result.append(text)
                self._buf = ''
        elif tag in self.BOLD_TAGS:
            if self._in_content_ctx():
                self._buf += '**'
        elif tag in self.ITALIC_TAGS:
            if self._in_content_ctx():
                self._buf += '*'

    def handle_data(self, data):
        if self._skip_depth > 0:
            return
        cleaned = _escape_md(data.replace('\r', '').replace('\n', ' '))
        if self._in_content_ctx():
            self._buf += cleaned
        else:
            stripped = cleaned.strip()
            if stripped:
                self.result.append(stripped)

    def get_text(self) -> str:
        # Mỗi phần tử trong self.result là 1 heading/đoạn/hr hoàn chỉnh -> nối
        # bằng dòng trống để tạo đúng ranh giới đoạn văn (markdown paragraph).
        paragraphs = [p for p in self.result if p.strip()]
        return '\n\n'.join(paragraphs)


def html_to_text(html_bytes: bytes) -> str:
    """Convert HTML bytes sang Markdown giữ định dạng (đậm/nghiêng/heading/hr)."""
    try:
        html = html_bytes.decode('utf-8', errors='replace')
    except Exception:
        html = str(html_bytes)
    parser = _HtmlToText()
    parser.feed(html)
    return parser.get_text()


# ── EPUB parsing ───────────────────────────────────────────────────────────────

# EPUB thực chất là file ZIP; ebooklib tự mở zipfile mà không kiểm tra giới hạn
# nào, nên trước khi đưa file cho ebooklib phải tự validate để tránh:
#   - Zip bomb: file nén nhỏ nhưng khai báo giải nén khổng lồ, có thể làm cạn
#     RAM/disk khi ebooklib đọc từng entry vào bộ nhớ.
#   - Zip slip / path traversal: entry có path kiểu "../../etc/passwd" hoặc path
#     tuyệt đối, có thể ghi đè file ngoài ý muốn nếu code sau này extract ra đĩa.
#   - Archive quá nhiều entry: DoS bằng cách nhồi hàng triệu entry rỗng.
# Đây là công cụ CLI/import nội bộ (chạy bằng tay bởi người vận hành), không phải
# endpoint upload public, nhưng EPUB có thể đến từ nguồn không tin cậy (tải về từ
# nơi khác), nên vẫn cần chặn các input ác ý cơ bản.

MAX_EPUB_COMPRESSED_BYTES = 200 * 1024 * 1024   # 200 MB — EPUB hợp lệ (kể cả nhiều ảnh) hiếm khi vượt mốc này
MAX_EPUB_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GB — tổng dung lượng giải nén khai báo, chặn zip bomb
MAX_EPUB_ENTRIES = 100_000  # EPUB thật thường vài trăm đến vài nghìn entry; số này đủ dư mà vẫn chặn được DoS


class EpubValidationError(ValueError):
    """Lỗi khi EPUB (file ZIP) vi phạm giới hạn an toàn hoặc chứa entry path nguy hiểm."""


def _validate_entry_path(name: str) -> None:
    """Từ chối entry có đường dẫn tuyệt đối hoặc path traversal (zip slip)."""
    normalized = name.replace('\\', '/')
    if normalized.startswith('/'):
        raise EpubValidationError(f'Entry path tuyệt đối không hợp lệ: {name!r}')
    if re.match(r'^[A-Za-z]:', normalized):
        raise EpubValidationError(f'Entry path tuyệt đối kiểu Windows không hợp lệ: {name!r}')

    norm = posixpath.normpath(normalized)
    if norm == '..' or norm.startswith('../') or posixpath.isabs(norm):
        raise EpubValidationError(f'Entry path chứa path traversal (zip slip): {name!r}')


def _validate_epub_archive(epub_path: str) -> None:
    """Kiểm tra EPUB trước khi cho ebooklib mở, chặn zip bomb / zip slip / quá tải entry.

    Raise EpubValidationError nếu vi phạm bất kỳ giới hạn nào.
    """
    try:
        compressed_size = os.path.getsize(epub_path)
    except OSError as exc:
        raise EpubValidationError(f'Không đọc được EPUB tại {epub_path}: {exc}') from exc

    if compressed_size > MAX_EPUB_COMPRESSED_BYTES:
        raise EpubValidationError(
            f'EPUB quá lớn: {compressed_size} bytes (giới hạn {MAX_EPUB_COMPRESSED_BYTES} bytes / 200MB)'
        )

    try:
        zf = zipfile.ZipFile(epub_path)
    except zipfile.BadZipFile as exc:
        raise EpubValidationError(f'EPUB không phải file ZIP hợp lệ: {exc}') from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_EPUB_ENTRIES:
            raise EpubValidationError(
                f'EPUB có quá nhiều entry: {len(infos)} (giới hạn {MAX_EPUB_ENTRIES})'
            )

        total_uncompressed = 0
        for info in infos:
            _validate_entry_path(info.filename)
            total_uncompressed += info.file_size
            if total_uncompressed > MAX_EPUB_UNCOMPRESSED_BYTES:
                raise EpubValidationError(
                    'EPUB nghi là zip bomb: tổng dung lượng giải nén khai báo vượt '
                    f'{MAX_EPUB_UNCOMPRESSED_BYTES} bytes (1GB)'
                )



# ── Metadata OPF (tên/tác giả/thể loại thật của truyện) ───────────────────────
# Đọc thẳng bằng zipfile + ElementTree (KHÔNG cần ebooklib) để tools quét hàng
# chục nghìn EPUB (tools/fix_epub_metadata.py) chạy nhanh. EPUB audiotruyenfull
# chỉ có dc:title/dc:creator trong OPF; thể loại + giới thiệu nằm ở trang
# info.xhtml dạng <dl class="metadata"><dt>Thể loại</dt><dd>…</dd></dl>.

DC_NS = 'http://purl.org/dc/elements/1.1/'
MAX_OPF_BYTES = 5 * 1024 * 1024

# Hậu tố rác nhà cung cấp gắn vào tên truyện / tên file.
_SOURCE_SUFFIX_RE = re.compile(
    r'(?:\s*[-–—|:_]\s*|\s+)?[\(\[]?\s*(?:www\.)?audiotruyenfull(?:\.org)?\s*[\)\]]?\s*$', re.I)
_TITLE_JUNK_RE = re.compile(r'\s*[\(\[]\s*(?:full|epub)\s*[\)\]]\s*$|\s+[-–—]\s*epub\s*$', re.I)
_JUNK_AUTHORS = {'', 'unknown', 'n/a', 'na', 'none', 'null', 'đang cập nhật', 'dang cap nhat', 'updating'}

# Dòng ghi công nhà cung cấp trong synopsis (vd "Epub tạo bởi: audiotruyenfull.org").
_CREDIT_LINE_RE = re.compile(
    r'^\s*(?:epub\s+(?:tạo|được\s+tạo)\s+bởi\s*:.*|(?:nguồn|source)\s*:\s*\S*audiotruyenfull.*|'
    r'\[?(?:https?://)?(?:www\.)?audiotruyenfull(?:\.org)?\S*\]?)\s*$', re.I)
_INFO_LABELS = {'tác giả': 'author', 'thể loại': 'genres', 'trạng thái': 'status'}
_INTRO_HEADING_RE = re.compile(r'^#*\s*giới\s+thiệu(?:\s+truyện)?\s*:?\s*$', re.I)


def normalize_text(value) -> str:
    """NFC + gộp khoảng trắng + trim; None → ''."""
    if value is None:
        return ''
    text = unicodedata.normalize('NFC', str(value)).replace('\x00', '')
    return re.sub(r'\s+', ' ', text).strip()


def strip_source_suffix(text: str) -> str:
    """Bỏ hậu tố '- audiotruyenfull.org' / '(audiotruyenfull)' ở cuối tên truyện/tên file."""
    prev = None
    while prev != text:
        prev = text
        text = _SOURCE_SUFFIX_RE.sub('', text).strip()
    return text


def clean_book_title(title) -> str:
    """Chuẩn hoá tên truyện lấy từ OPF/meta: NFC, trim, bỏ hậu tố rác nhà cung cấp."""
    title = strip_source_suffix(normalize_text(title))
    title = _TITLE_JUNK_RE.sub('', title).strip()
    return title.strip(' -–—|:')


def clean_author(name) -> str:
    name = strip_source_suffix(normalize_text(name))
    if name.lower() in _JUNK_AUTHORS or 'audiotruyenfull' in name.lower():
        return ''
    return name


def split_genres(value) -> list[str]:
    """'A, B; C' hoặc list → ['A', 'B', 'C'] (NFC, bỏ trùng, giữ thứ tự)."""
    items = value if isinstance(value, (list, tuple)) else re.split(r'\s*[,;/|]\s*', str(value or ''))
    out: list[str] = []
    for item in items:
        if isinstance(item, dict):
            item = item.get('name') or item.get('title') or ''
        name = normalize_text(item)
        if name and name.lower() not in {g.lower() for g in out}:
            out.append(name)
    return out


def clean_synopsis(text) -> str:
    """Lọc dòng ghi công nhà cung cấp + khối 'Tác giả/Thể loại/Trạng thái' đứng
    trước tiêu đề 'Giới thiệu truyện' (do synopsis được trích nguyên trang
    info.xhtml). Giữ nguyên phần giới thiệu thật."""
    if not text:
        return ''
    text = unicodedata.normalize('NFC', str(text)).replace('\r\n', '\n').replace('\x00', '')
    paragraphs = [p.strip() for p in re.split(r'\n\s*\n', text) if p.strip()]
    # Khối metadata đầu synopsis → bỏ tới hết tiêu đề "Giới thiệu truyện".
    for i, para in enumerate(paragraphs[:15]):
        if _INTRO_HEADING_RE.match(para):
            head = paragraphs[:i]
            if any(_CREDIT_LINE_RE.match(h) or h.lower().rstrip(':') in _INFO_LABELS for h in head):
                paragraphs = paragraphs[i + 1:]
            break
    kept = []
    for para in paragraphs:
        lines = [ln for ln in para.split('\n') if not _CREDIT_LINE_RE.match(ln)]
        para = '\n'.join(lines).strip()
        if para:
            kept.append(para)
    return '\n\n'.join(kept).strip()


def _xml_text(elem) -> str:
    return normalize_text(''.join(elem.itertext())) if elem is not None else ''


def _strip_html(fragment: str) -> str:
    return normalize_text(unescape(re.sub(r'<[^>]+>', ' ', fragment or '')))


def _parse_info_page(html: str) -> dict:
    """Trang thông tin truyện: <dt>Tác giả</dt><dd>…</dd> + phần sau 'Giới thiệu truyện'."""
    info: dict = {}
    for dt, dd in re.findall(r'<dt[^>]*>(.*?)</dt>\s*<dd[^>]*>(.*?)</dd>', html, re.S | re.I):
        key = _INFO_LABELS.get(_strip_html(dt).lower().rstrip(':'))
        if key and key not in info:
            info[key] = _strip_html(dd)
    intro = re.search(r'<h[1-6][^>]*>\s*Giới\s+thiệu(?:\s+truyện)?\s*:?\s*</h[1-6]>(.*)', html, re.S | re.I)
    if intro:
        info['description'] = clean_synopsis(html_to_text(intro.group(1).encode('utf-8')))
    return info


def read_epub_metadata(epub_path) -> dict:
    """Đọc metadata thật của truyện từ OPF (+ trang info.xhtml nếu có).

    Trả về dict: title, authors (list), author (chuỗi nối ', '), subjects (list),
    description, status. Thiếu thì để rỗng — không bao giờ bịa giá trị.
    Raise EpubValidationError nếu EPUB không an toàn/không đọc được.
    """
    _validate_epub_archive(str(epub_path))
    meta = {'title': '', 'authors': [], 'author': '', 'subjects': [], 'description': '', 'status': ''}
    with zipfile.ZipFile(epub_path) as zf:
        names = set(zf.namelist())
        opf_path = None
        if 'META-INF/container.xml' in names:
            container = zf.read('META-INF/container.xml').decode('utf-8', errors='replace')
            match = re.search(r'full-path\s*=\s*["\']([^"\']+)["\']', container)
            opf_path = match.group(1) if match and match.group(1) in names else None
        if opf_path is None:
            opf_path = next((n for n in sorted(names) if n.lower().endswith('.opf')), None)
        if opf_path is None:
            raise EpubValidationError(f'EPUB không có file OPF: {epub_path}')
        if zf.getinfo(opf_path).file_size > MAX_OPF_BYTES:
            raise EpubValidationError(f'OPF quá lớn: {opf_path}')
        try:
            root = ET.fromstring(zf.read(opf_path))
        except ET.ParseError as exc:
            raise EpubValidationError(f'OPF không phải XML hợp lệ: {exc}') from exc

        def dc(tag):
            return [_xml_text(e) for e in root.iter(f'{{{DC_NS}}}{tag}')]

        titles = [t for t in (clean_book_title(t) for t in dc('title')) if t]
        meta['title'] = titles[0] if titles else ''
        meta['authors'] = list(dict.fromkeys(a for a in (clean_author(c) for c in dc('creator')) if a))
        subjects: list[str] = []
        for subject in dc('subject'):
            subjects.extend(split_genres(subject))
        meta['subjects'] = split_genres(subjects)
        descriptions = [d for d in dc('description') if d]
        if descriptions:
            meta['description'] = clean_synopsis(_strip_html(descriptions[0]))

        # Trang info (audiotruyenfull): ưu tiên item id/href chứa "info", rồi vài trang đầu.
        base = posixpath.dirname(opf_path)
        hrefs = []
        for item in root.iter('{http://www.idpf.org/2007/opf}item'):
            href, media = item.get('href') or '', item.get('media-type') or ''
            if 'html' in media:
                full = posixpath.normpath(posixpath.join(base, href)) if base else href
                hrefs.append((0 if 'info' in (item.get('id', '') + href).lower() else 1, full))
        for _, href in sorted(hrefs, key=lambda x: x[0])[:4]:
            if href not in names or zf.getinfo(href).file_size > MAX_OPF_BYTES:
                continue
            info = _parse_info_page(zf.read(href).decode('utf-8', errors='replace'))
            if not info:
                continue
            if not meta['authors'] and clean_author(info.get('author')):
                meta['authors'] = [clean_author(info['author'])]
            if not meta['subjects'] and info.get('genres'):
                meta['subjects'] = split_genres(info['genres'])
            if not meta['description'] and info.get('description'):
                meta['description'] = info['description']
            meta['status'] = meta['status'] or info.get('status', '')
            break
    meta['author'] = ', '.join(meta['authors'])
    return meta


def _try_import_ebooklib():
    try:
        import ebooklib
        from ebooklib import epub
        return ebooklib, epub
    except ImportError:
        print('[ERROR] ebooklib chưa cài. Chạy: pip install ebooklib', file=sys.stderr)
        sys.exit(1)


def _clean_chapter_title(title: str) -> str:
    """Loại bỏ các ký tự lạ khỏi tiêu đề chương."""
    # Loại bỏ pagination suffix như (1/2), （2/3）
    title = re.sub(r'\s*[\(\（]\s*\d+\s*/\s*\d+\s*[\)\）]\s*$', '', title)
    return title.strip()


def _is_synopsis_item(text: str, title: str) -> bool:
    """Fallback: phán đoán synopsis/intro khi không xác định được chương nào có số
    thứ tự rõ ràng (dùng khi không thể áp dụng logic vị trí trong _split_front_matter)."""
    lower_title = title.lower()
    intro_keywords = ['introduction', 'intro', 'synopsis', 'summary', 'giới thiệu',
                      'tóm tắt', '简介', 'preface', 'about', 'description', 'cover',
                      'foreword', 'prologue', 'mở đầu']
    for kw in intro_keywords:
        if kw in lower_title:
            return True
    chapter_markers = ['chương', '章', 'chapter', '回 ', '第']
    has_chapter_marker = any(m in text[:200].lower() for m in chapter_markers)
    if not has_chapter_marker and len(text) < 5000:
        return True
    return False


_TOC_MARKERS = {
    'mục lục', 'muc luc', 'table of contents', 'contents', '目录', '目錄', 'toc',
}


def _looks_like_toc_marker(paragraph: str) -> bool:
    """Nhận diện 1 đoạn có phải tiêu đề 'Mục Lục' / TOC hay không."""
    p = paragraph.strip().lstrip('#').strip().lower()
    # Bỏ dấu ':' cuối nếu có, kiểu "Mục lục:"
    p = p.rstrip(':').strip()
    return p in _TOC_MARKERS


def _split_before_toc(text: str) -> str:
    """Cắt bỏ toàn bộ nội dung TỪ mục lục trở đi, chỉ giữ phần trước đó.
    Nếu không tìm thấy mục lục thì giữ nguyên toàn bộ text."""
    paragraphs = text.split('\n\n')
    for i, para in enumerate(paragraphs):
        if _looks_like_toc_marker(para):
            return '\n\n'.join(paragraphs[:i]).strip()
    return text.strip()


def _strip_leading_title(text: str, book_title: str) -> str:
    """Bỏ dòng đầu nếu nó chỉ lặp lại tên truyện, để synopsis bắt đầu ngay SAU tên truyện."""
    if not book_title:
        return text
    normalized_title = book_title.strip().lower()
    paragraphs = text.split('\n\n')
    while paragraphs:
        first = paragraphs[0].strip().lstrip('#').strip().lower()
        if first and first == normalized_title:
            paragraphs.pop(0)
        else:
            break
    return '\n\n'.join(paragraphs).strip()


def _extract_chapter_number_from_title(title: str) -> int | None:
    """Trích số chương từ tiêu đề."""
    if not title:
        return None
    normalized = title.replace('\\_', '_').replace('\\*', '*')
    patterns = [
        r'(?:[Cc]hương|[Hh]ồi)\s*(\d+)',
        r'第\s*(\d+)\s*[章回]',
        r'[Cc]hapter\s*(\d+)',
        r'^(\d+)[.\s:\-–—]',
    ]
    for pat in patterns:
        m = re.search(pat, normalized)
        if m:
            num = int(m.group(1))
            if num > 0:
                return num
    return None


_WATERMARK_PATTERNS = [
    re.compile(r'^Nguồn\s*:.*', re.IGNORECASE),
    re.compile(r'^Epub\s+(?:được\s+)?tạo\s+bởi\s*:.*', re.IGNORECASE),
    re.compile(r'^Tác\s+giả\s*:.*', re.IGNORECASE),
    re.compile(r'^Thể\s+loại\s*:.*', re.IGNORECASE),
    re.compile(r'^Trạng\s+thái\s*:.*', re.IGNORECASE),
    re.compile(r'^Truyện\s+được\s+(?:đăng|cập\s+nhật|sưu\s+tầm)\s+tại.*', re.IGNORECASE),
]

# Watermark chỉ lọc ở 3 đoạn đầu & 3 đoạn cuối mỗi chương (không đụng nội dung giữa chương)
_EDGE_WATERMARK_MAX_LEN = 260
_EDGE_WATERMARK_PATTERNS = [
    re.compile(r'audiotruyenfull(?:\.org)?', re.IGNORECASE),
    re.compile(
        r'^(?:bạn\s+đang\s+đọc|đọc\s+truyện\s+(?:tại|tốt\s+nhất\s+tại)|xem\s+thêm\s+tại|'
        r'theo\s+dõi\s+truyện\s+tại|chúc\s+bạn\s+đọc\s+truyện\s+vui\s+vẻ|'
        r'mời\s+bạn\s+đọc\s+tiếp|cảm\s+ơn\s+bạn\s+đã\s+(?:đọc|ủng\s+hộ)|'
        r'nguồn\s+truyện\s*[:;]|người\s+đăng\s*[:;]|converter\s*[:;]|editor\s*[:;]|trans\s*[:;]|'
        r'convert\s+bởi\s*[:;]|dịch\s+bởi\s*[:;]|biên\s+tập\s+bởi\s*[:;]|'
        r'ebook\s+(?:thực\s+hiện|tạo)\s+bởi\s*[:;]|tạo\s+ebook\s+bởi\s*[:;]|'
        r'https?://\S+|www\.\S+)',
        re.IGNORECASE,
    ),
    re.compile(r'^[\s=\-*~_•★☆◆◇■□●○]{3,}$'),
]

_MERGED_HEADING_RE = re.compile(
    r'^(?:#{1,6}\s*)?'
    r'(?:(?:Quyển|Phần|Tập)\s+(?:\d+|[IVXLCDM]+)\s*[-–—:,]?\s*)?'
    r'(?:Chương|Hồi|Chapter)\s+(\d+)'
    r'(?:\s*[:\-–—.,]\s*[^\n]{0,140})?$',
    re.IGNORECASE,
)

_VOLUME_PREFIX_RE = re.compile(
    r'^(?:Quyển|Phần|Tập|Ngoại\s+truyện|Phiên\s+ngoại|Vĩ\s+thanh|Lời\s+kết)\b',
    re.IGNORECASE,
)


def _unescape_md_for_match(text: str) -> str:
    return re.sub(r'\\([\\`*_])', r'\1', text or '')


def _is_edge_watermark(para: str) -> bool:
    plain = _unescape_md_for_match(para).strip().lstrip('#').strip()
    if not plain or len(plain) > _EDGE_WATERMARK_MAX_LEN:
        return False
    return any(pat.search(plain) for pat in _EDGE_WATERMARK_PATTERNS)


def _strip_edge_lines(para: str, *, from_start: bool) -> tuple[str, bool]:
    """Bỏ các dòng watermark ở biên của 1 đoạn văn (khi <br/> tạo nhiều dòng trong cùng <p>).

    Trả về (đoạn_còn_lại, có_loại_bỏ_gì_không).
    """
    if '\n' not in para:
        if _is_edge_watermark(para):
            return '', True
        return para, False
    lines = para.split('\n')
    removed = False
    if from_start:
        while lines and not lines[0].strip():
            lines.pop(0)
        while lines and _is_edge_watermark(lines[0]):
            lines.pop(0)
            removed = True
    else:
        while lines and not lines[-1].strip():
            lines.pop()
        while lines and _is_edge_watermark(lines[-1]):
            lines.pop()
            removed = True
    if not removed:
        return para, False
    # Dọn khoảng trắng/dòng trống thừa ở đầu/cuối sau khi cắt dòng watermark
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return '\n'.join(lines).strip(), True


def strip_chapter_watermarks(paragraphs: list[str], *, max_edge: int = 3) -> list[str]:
    """Lọc dòng quảng cáo/watermark chỉ ở tối đa max_edge đoạn đầu và max_edge đoạn cuối.

    Nếu đoạn biên chứa nhiều dòng (do <br/> trong cùng thẻ <p>), chỉ xóa dòng watermark
    và giữ nguyên các dòng nội dung truyện phía sau/trước đó.
    """
    if not paragraphs:
        return []
    out = list(paragraphs)
    removed_head = 0
    while out and removed_head < max_edge:
        cleaned, did_remove = _strip_edge_lines(out[0], from_start=True)
        if not did_remove:
            break
        removed_head += 1
        if cleaned:
            out[0] = cleaned
            break
        out.pop(0)

    removed_tail = 0
    while out and removed_tail < max_edge:
        cleaned, did_remove = _strip_edge_lines(out[-1], from_start=False)
        if not did_remove:
            break
        removed_tail += 1
        if cleaned:
            out[-1] = cleaned
            break
        out.pop()
    return out


def split_merged_chapter_text(
    text: str,
    fallback_title: str = '',
    *,
    min_chars: int = 60_000,
    force: bool = False,
) -> list[dict]:
    """Fallback tách chương nếu 1 item XHTML trong EPUB bị gộp nhiều chương.

    Chỉ tách khi phát hiện >= 3 mốc tiêu đề chương độc lập và trung bình mỗi phần
    đạt >= 300 ký tự (tránh tách nhầm trang mục lục liệt kê tên chương).
    """
    if not text or (not force and len(text) < min_chars):
        return [{'title': fallback_title, 'text': text, 'chap_num': _extract_chapter_number_from_title(fallback_title)}]

    paras = [p.strip() for p in re.split(r'\n\s*\n', text) if p.strip()]
    heading_indices: list[tuple[int, str, int]] = []
    for idx, para in enumerate(paras):
        first_line = _unescape_md_for_match(para.split('\n', 1)[0]).strip()
        if len(first_line) > 160:
            continue
        m = _MERGED_HEADING_RE.match(first_line)
        if m:
            clean_h = _clean_chapter_title(first_line.lstrip('#').strip())
            heading_indices.append((idx, clean_h, int(m.group(1))))

    if len(heading_indices) < 3:
        return [{'title': fallback_title, 'text': text, 'chap_num': _extract_chapter_number_from_title(fallback_title)}]

    parts: list[dict] = []
    for pos, (start_idx, heading_title, chap_num) in enumerate(heading_indices):
        end_idx = heading_indices[pos + 1][0] if pos + 1 < len(heading_indices) else len(paras)
        body_paras = paras[start_idx:end_idx]
        part_text = '\n\n'.join(body_paras).strip()
        if part_text:
            parts.append({
                'title': heading_title,
                'text': part_text,
                'chap_num': chap_num,
            })

    if len(parts) < 3:
        return [{'title': fallback_title, 'text': text, 'chap_num': _extract_chapter_number_from_title(fallback_title)}]

    avg_len = sum(len(p['text']) for p in parts) / len(parts)
    if avg_len < 300:
        return [{'title': fallback_title, 'text': text, 'chap_num': _extract_chapter_number_from_title(fallback_title)}]

    return parts


def _retitle_for_sequential_number(seq_num: int, raw_title: str, raw_num: int | None) -> str:
    """Chuẩn hóa tiêu đề khi chuyển sang đánh số liên tục 1..N (truyện nhiều Quyển/trùng số)."""
    clean = _clean_chapter_title(_unescape_md_for_match(raw_title or ''))
    if not clean:
        return f'Chương {seq_num}'
    if raw_num == seq_num:
        return clean
    if _VOLUME_PREFIX_RE.match(clean):
        return f'Chương {seq_num}: {clean}'
    m = re.match(r'^(?:Chương|Hồi|Chapter)\s*\d+\s*[:\-–—.]?\s*(.*)$', clean, re.IGNORECASE)
    if m:
        rest = m.group(1).strip()
        if rest:
            return f'Chương {seq_num}: {rest}'
        if raw_num is not None:
            return f'Chương {seq_num} (Gốc: Chương {raw_num})'
        return f'Chương {seq_num}'
    m_bare = re.match(r'^(?:Chương|Hồi|Chapter)\s+(?!\d)(.+)$', clean, re.IGNORECASE)
    if m_bare:
        return f'Chương {seq_num}: {m_bare.group(1).strip()}'
    return f'Chương {seq_num}: {clean}'


def normalize_chapter_sequence(raw_chapters: list[dict]) -> tuple[list[dict], dict]:
    """Chuẩn hóa số chương theo đúng thứ tự spine của EPUB, chống trùng/đảo thứ tự.

    - Nếu số chương gốc đầy đủ và tăng đơn điệu chặt -> giữ nguyên số gốc.
    - Nếu có trùng số (truyện nhiều Quyển lặp lại Chương 1), tụt lùi, hoặc thiếu số ->
      đánh số liên tục 1..N theo đúng thứ tự spine và giữ ngữ cảnh Quyển trong title.
    """
    if not raw_chapters:
        return [], {
            'numbering_mode': 'original',
            'duplicate_raw_numbers': [],
            'raw_numbered_count': 0,
        }

    raw_nums = [c.get('raw_number') for c in raw_chapters]
    valid_nums = [n for n in raw_nums if isinstance(n, int) and n > 0]
    counts = Counter(valid_nums)
    duplicates = sorted(n for n, cnt in counts.items() if cnt > 1)

    strictly_increasing = (
        len(valid_nums) == len(raw_chapters)
        and all(valid_nums[i] > valid_nums[i - 1] for i in range(1, len(valid_nums)))
    )

    # Trường hợp đặc biệt phổ biến: toàn bộ chương chính có số tăng chặt, chỉ có
    # vài trang Phiên ngoại / Lời kết ở cuối không đánh số → giữ nguyên số gốc,
    # nối tiếp số cho phần cuối thay vì đánh lại cả bộ.
    trailing_none_only = False
    if not strictly_increasing and valid_nums:
        first_none_idx = next(
            (i for i, n in enumerate(raw_nums) if not (isinstance(n, int) and n > 0)),
            len(raw_nums),
        )
        prefix_nums = raw_nums[:first_none_idx]
        suffix_nums = raw_nums[first_none_idx:]
        if (
            prefix_nums
            and all(isinstance(n, int) and n > 0 for n in prefix_nums)
            and all(not (isinstance(n, int) and n > 0) for n in suffix_nums)
            and all(prefix_nums[i] > prefix_nums[i - 1] for i in range(1, len(prefix_nums)))
        ):
            trailing_none_only = True

    out: list[dict] = []
    if strictly_increasing or trailing_none_only:
        numbering_mode = 'original'
        next_num = (int(raw_nums[0]) if raw_nums and isinstance(raw_nums[0], int) else 1) - 1
        for item in raw_chapters:
            raw_num = item.get('raw_number')
            if isinstance(raw_num, int) and raw_num > 0:
                num = raw_num
                title = _clean_chapter_title(item.get('title') or '') or f'Chương {num}'
            else:
                num = next_num + 1
                title = _retitle_for_sequential_number(num, item.get('title') or '', None)
            next_num = num
            chap = {
                'number': num,
                'title': title,
                'content': item['content'],
            }
            chap['filename'] = _make_chapter_filename(chap)
            out.append(chap)
    else:
        numbering_mode = 'sequential_spine'
        for seq_num, item in enumerate(raw_chapters, start=1):
            raw_num = item.get('raw_number')
            title = _retitle_for_sequential_number(seq_num, item.get('title') or '', raw_num)
            chap = {
                'number': seq_num,
                'title': title,
                'content': item['content'],
            }
            chap['filename'] = _make_chapter_filename(chap)
            out.append(chap)

    # Bảo vệ cuối: đảm bảo filename duy nhất 100% (chống va chạm slug tiêu đề)
    seen_filenames: set[str] = set()
    for chap in out:
        fn = chap['filename']
        if fn in seen_filenames:
            chap['filename'] = _make_chapter_filename({'number': chap['number'], 'title': f"Phần {chap['number']}"})
        seen_filenames.add(chap['filename'])

    return out, {
        'numbering_mode': numbering_mode,
        'duplicate_raw_numbers': duplicates,
        'raw_numbered_count': len(valid_nums),
    }


def _cjk_char_ratio(text: str) -> float:
    letters = [ch for ch in (text or '') if ch.isalpha()]
    if not letters:
        return 0.0
    cjk = sum(
        1 for ch in letters
        if '\u4e00' <= ch <= '\u9fff' or '\u3400' <= ch <= '\u4dbf' or '\U00020000' <= ch <= '\U0002ffff'
    )
    return cjk / len(letters)


def qa_extracted_chapters(
    chapters: list[dict],
    *,
    stats: dict | None = None,
    min_chapters: int = 1,
    tiny_threshold: int = 150,
    long_threshold: int = 80_000,
    mega_threshold: int = 250_000,
    max_cjk_ratio: float = 0.02,
) -> dict:
    """Chạy QA Gate tự động cho danh sách chương đã tách từ EPUB.

    Trả về báo cáo chi tiết kèm `ok` (True nếu không có lỗi chặn cứng trong `errors`).
    """
    total = len(chapters)
    lengths = [len(c.get('content') or '') for c in chapters]
    numbers = [c.get('number') for c in chapters]
    filenames = [c.get('filename') or _make_chapter_filename(c) for c in chapters]

    num_counts = Counter(numbers)
    dup_numbers = sorted(n for n, cnt in num_counts.items() if cnt > 1)
    fn_counts = Counter(filenames)
    dup_filenames = sorted(fn for fn, cnt in fn_counts.items() if cnt > 1)
    non_monotonic = any(
        not isinstance(numbers[i], int) or numbers[i] <= 0 or (i > 0 and numbers[i] <= numbers[i - 1])
        for i in range(total)
    )

    tiny_chapters = [c['number'] for c, ln in zip(chapters, lengths) if ln < tiny_threshold]
    long_chapters = [c['number'] for c, ln in zip(chapters, lengths) if ln > long_threshold]
    mega_chapters = [c['number'] for c, ln in zip(chapters, lengths) if ln > mega_threshold]
    unsplit_chapters: list[int] = []
    for c, ln in zip(chapters, lengths):
        if ln > long_threshold:
            body = c.get('content') or ''
            heading_hits = sum(
                1 for para in re.split(r'\n\s*\n', body)
                if para.strip()
                and len(para.split('\n', 1)[0]) <= 160
                and _MERGED_HEADING_RE.match(_unescape_md_for_match(para.split('\n', 1)[0]).strip())
            )
            if heading_hits >= 3:
                unsplit_chapters.append(c['number'])
    mojibake_chapters = [c['number'] for c in chapters if '\ufffd' in (c.get('content') or '')]
    watermark_leftover_chapters = [
        c['number'] for c in chapters if 'audiotruyenfull' in (c.get('content') or '').lower()
    ]

    # Tính CJK ratio trên toàn bộ văn bản (lấy mẫu đều nếu truyện quá lớn > 5M ký tự)
    if total <= 500:
        sample_text = '\n'.join(c.get('content') or '' for c in chapters)
    else:
        step = max(1, total // 500)
        sample_text = '\n'.join(chapters[i].get('content') or '' for i in range(0, total, step))
    cjk_ratio = round(_cjk_char_ratio(sample_text), 5)

    errors: list[str] = []
    warnings: list[str] = []

    if total < min_chapters:
        errors.append(f'Số chương quá ít: {total} < {min_chapters}')
    if dup_numbers:
        errors.append(f'Trùng số chương: {dup_numbers[:10]} (tổng {len(dup_numbers)})')
    if dup_filenames:
        errors.append(f'Trùng tên file chương: {dup_filenames[:5]} (tổng {len(dup_filenames)})')
    if non_monotonic:
        errors.append('Thứ tự số chương không tăng đơn điệu dương (> 0)')
    if total > 0:
        tiny_ratio = len(tiny_chapters) / total
        if (total >= 10 and tiny_ratio > 0.05) or len(tiny_chapters) > 20:
            errors.append(
                f'Quá nhiều chương rỗng/quá ngắn (<{tiny_threshold} ký tự): '
                f'{len(tiny_chapters)}/{total} ({tiny_ratio:.1%})'
            )
        elif tiny_chapters:
            warnings.append(f'Có {len(tiny_chapters)} chương ngắn (<{tiny_threshold} ký tự): {tiny_chapters[:10]}')

        mojibake_ratio = len(mojibake_chapters) / total
        if mojibake_ratio > 0.05:
            errors.append(
                f'Quá nhiều chương lỗi encoding (U+FFFD): {len(mojibake_chapters)}/{total} ({mojibake_ratio:.1%})'
            )
        elif mojibake_chapters:
            warnings.append(f'Có {len(mojibake_chapters)} chương chứa ký tự U+FFFD: {mojibake_chapters[:10]}')

    if unsplit_chapters:
        errors.append(
            f'Có {len(unsplit_chapters)} chương dài (>{long_threshold:,} ký tự) chứa >=3 mốc tiêu đề chương chưa tách: '
            f'{unsplit_chapters[:10]}'
        )
    if mega_chapters:
        errors.append(
            f'Có {len(mega_chapters)} chương quá lớn (>{mega_threshold:,} ký tự, nghi gộp nhiều chương): '
            f'{mega_chapters[:10]}'
        )
    elif long_chapters and not unsplit_chapters:
        warnings.append(f'Có {len(long_chapters)} chương dài (>{long_threshold:,} ký tự): {long_chapters[:10]}')

    if cjk_ratio > max_cjk_ratio:
        errors.append(f'Tỷ lệ chữ Hán sót cao: {cjk_ratio:.2%} > {max_cjk_ratio:.2%}')

    if watermark_leftover_chapters:
        warnings.append(
            f'Còn {len(watermark_leftover_chapters)} chương có chuỗi audiotruyenfull: '
            f'{watermark_leftover_chapters[:10]}'
        )

    if stats and stats.get('numbering_mode') == 'sequential_spine':
        dups = stats.get('duplicate_raw_numbers') or []
        warnings.append(
            f'Đã tự động đánh số liên tục 1..{total} theo thứ tự spine '
            f'(số chương gốc trùng: {len(dups)})'
        )

    return {
        'ok': len(errors) == 0,
        'total_chapters': total,
        'min_chars': min(lengths) if lengths else 0,
        'median_chars': int(statistics.median(lengths)) if lengths else 0,
        'max_chars': max(lengths) if lengths else 0,
        'total_chars': sum(lengths),
        'tiny_chapters': tiny_chapters,
        'long_chapters': long_chapters,
        'mega_chapters': mega_chapters,
        'unsplit_chapters': unsplit_chapters,
        'duplicate_numbers': dup_numbers,
        'duplicate_filenames': dup_filenames,
        'non_monotonic': non_monotonic,
        'cjk_ratio': cjk_ratio,
        'mojibake_chapters': mojibake_chapters,
        'watermark_leftover_chapters': watermark_leftover_chapters,
        'errors': errors,
        'warnings': warnings,
    }


def _normalize_title_key(title: str) -> str:
    """Loại bỏ dấu câu và ký tự đặc biệt để so sánh 2 tiêu đề."""
    t = title.lstrip('#').strip().lower()
    t = re.sub(r'[^\w\s]', '', t)
    return re.sub(r'\s+', ' ', t).strip()


def _clean_chapter_text(text: str, title: str) -> str:
    """Loại bỏ watermark rác, khử lặp tiêu đề, và gom các câu tự sự lẻ thành đoạn văn chuẩn."""
    if not text:
        return ''

    paragraphs = [p.strip() for p in text.split('\n\n') if p.strip()]
    if not paragraphs:
        return ''

    # Step 1: Lọc watermark & tiêu đề lặp
    title_key = _normalize_title_key(title)
    cleaned_paras = []
    seen_paras = set()

    for i, p in enumerate(paragraphs):
        # Lọc watermark/quảng cáo
        plain_p = _unescape_md_for_match(p).strip()
        is_watermark = False
        for pat in _WATERMARK_PATTERNS:
            if pat.match(plain_p):
                is_watermark = True
                break
        if is_watermark:
            continue

        # Bỏ dòng lặp tiêu đề ở đầu (vd: # Chương 1. ... và Chương 1; ...)
        p_key = _normalize_title_key(plain_p)
        if i < 2 and title_key and (p_key == title_key or (len(title_key) > 5 and (title_key in p_key or p_key in title_key))):
            continue

        # Khử trùng lặp dòng/đoạn văn lặp lại hoàn toàn
        if p != '---' and len(p) > 15:
            if p_key in seen_paras:
                continue
            seen_paras.add(p_key)

        cleaned_paras.append(p)

    # Lọc watermark đầu/cuối chương (audiotruyenfull, mời đọc, URL...)
    cleaned_paras = strip_chapter_watermarks(cleaned_paras, max_edge=3)

    if not cleaned_paras:
        cleaned_paras = strip_chapter_watermarks(paragraphs, max_edge=3) or paragraphs

    # Step 2: Merge broken narrative lines into paragraphs
    merged_paras = []
    current_block = []

    def is_standalone_line(p_str: str) -> bool:
        if p_str.startswith('#'):
            return True
        if p_str in ('---', '. . .', '...', '***'):
            return True
        first_char = p_str[0]
        if first_char in ('"', '«', '“', "'", '‘', '「', '【', '（', '('):
            return True
        if p_str.startswith('- ') or p_str.startswith('* ') or re.match(r'^\d+[\.\)]\s', p_str):
            return True
        if p_str.startswith('«') or p_str.startswith('»'):
            return True
        return False

    for p in cleaned_paras:
        if is_standalone_line(p):
            if current_block:
                merged_paras.append(' '.join(current_block))
                current_block = []
            merged_paras.append(p)
        else:
            curr_len = sum(len(x) for x in current_block)
            if curr_len > 450:
                merged_paras.append(' '.join(current_block))
                current_block = [p]
            else:
                current_block.append(p)

    if current_block:
        merged_paras.append(' '.join(current_block))

    return '\n\n'.join(merged_paras).strip()


def parse_epub(epub_path: str) -> dict:
    """
    Parse EPUB và trả về dict gồm:
    - synopsis: str (toàn bộ nội dung từ SAU tên truyện đến TRƯỚC mục lục)
    - chapters: list[dict] với keys: number, title, content (giữ format markdown)
    - title / author / subjects: metadata thật từ OPF (xem read_epub_metadata);
      rỗng nếu EPUB không khai báo.
    """
    ebooklib, epub = _try_import_ebooklib()

    _validate_epub_archive(epub_path)
    book = epub.read_epub(epub_path)

    # Tên truyện từ metadata — dùng để cắt dòng lặp lại tiêu đề trong synopsis
    book_title = ''
    try:
        title_meta = book.get_metadata('DC', 'title')
        if title_meta:
            book_title = title_meta[0][0]
    except Exception:
        pass

    # Lấy TOC để map href -> title
    toc_map: dict[str, str] = {}  # href -> title

    def _walk_toc(items):
        for item in items:
            if isinstance(item, tuple):
                section, children = item
                if hasattr(section, 'href') and hasattr(section, 'title'):
                    toc_map[section.href.split('#')[0]] = section.title
                _walk_toc(children)
            elif hasattr(item, 'href') and hasattr(item, 'title'):
                toc_map[item.href.split('#')[0]] = item.title

    _walk_toc(book.toc)

    # Duyệt spine, giữ đúng thứ tự, gom (title, text) cho từng item có nội dung
    docs: list[dict] = []  # {'title': str, 'text': str, 'chap_num': int|None}

    for item_id, _ in book.spine:
        item = book.get_item_with_id(item_id)
        if item is None:
            continue
        if item.get_type() != ebooklib.ITEM_DOCUMENT:
            continue

        content_bytes = item.get_content()
        text = html_to_text(content_bytes)

        if not text.strip():
            continue

        # Tìm tiêu đề từ TOC map
        item_name = item.get_name().split('#')[0]
        toc_title = toc_map.get(item_name, '') or toc_map.get(os.path.basename(item_name), '')

        # Thử lấy tiêu đề từ dòng đầu nội dung
        first_line = text.split('\n')[0].lstrip('#').strip()
        raw_title = toc_title or first_line
        clean_title = _clean_chapter_title(raw_title)

        # Bỏ qua các item chỉ là trang Mục Lục thuần túy trong spine
        if _looks_like_toc_marker(clean_title):
            continue

        docs.append({
            'title': clean_title,
            'text': text,
            'chap_num': _extract_chapter_number_from_title(clean_title),
        })

    # Xác định chương THẬT đầu tiên (có số thứ tự rõ ràng qua tiêu đề/TOC).
    # Mọi item ĐỨNG TRƯỚC nó trong spine được coi là "front matter" (bìa, lời tựa,
    # giới thiệu, mục lục...) — gộp lại rồi cắt lấy đúng phần giới thiệu.
    first_chapter_idx = next(
        (i for i, d in enumerate(docs) if d['chap_num'] is not None), None
    )

    synopsis = ''
    if first_chapter_idx is not None and first_chapter_idx > 0:
        front_matter_text = '\n\n'.join(d['text'] for d in docs[:first_chapter_idx])
        synopsis_text = _split_before_toc(front_matter_text)
        synopsis_text = _strip_leading_title(synopsis_text, book_title)
        synopsis = synopsis_text.strip()
        chapter_docs = docs[first_chapter_idx:]
    elif first_chapter_idx is None and docs:
        # Không xác định được chương nào có số thứ tự -> dùng fallback heuristic
        # cũ cho đúng 1 item đầu tiên, phần còn lại coi là chương theo thứ tự spine.
        first_doc = docs[0]
        if _is_synopsis_item(first_doc['text'], first_doc['title']):
            synopsis_text = _split_before_toc(first_doc['text'])
            synopsis = _strip_leading_title(synopsis_text, book_title).strip()
            chapter_docs = docs[1:]
        else:
            chapter_docs = docs
    else:
        chapter_docs = docs

    # Fallback tách chương nội bộ nếu EPUB gộp nhiều chương vào 1 file XHTML lớn
    total_raw_chars = sum(len(d['text']) for d in chapter_docs)
    force_split_merged = len(chapter_docs) <= 5 and total_raw_chars >= 300_000
    expanded_docs: list[dict] = []
    split_merged_count = 0
    for d in chapter_docs:
        if _looks_like_toc_marker(d['title']):
            continue
        if len(d['text']) >= 60_000 or (force_split_merged and len(d['text']) >= 15_000):
            parts = split_merged_chapter_text(
                d['text'],
                d['title'],
                min_chars=15_000 if force_split_merged else 60_000,
                force=force_split_merged,
            )
            if len(parts) > 1:
                split_merged_count += 1
                expanded_docs.extend(parts)
                continue
        expanded_docs.append(d)

    raw_chapters: list[dict] = []
    for d in expanded_docs:
        if _looks_like_toc_marker(d['title']):
            continue

        clean_text = _clean_chapter_text(d['text'], d['title'])
        if not clean_text:
            continue

        raw_chapters.append({
            'raw_number': d.get('chap_num'),
            'title': d['title'],
            'content': clean_text,
        })

    chapters, seq_stats = normalize_chapter_sequence(raw_chapters)
    seq_stats['split_merged_count'] = split_merged_count
    seq_stats['raw_spine_docs'] = len(docs)

    # Metadata thật từ OPF (tên có dấu, tác giả, thể loại) — để import KHÔNG phải
    # dùng tên file/'Unknown'. Lỗi đọc metadata không được làm hỏng việc tách chương.
    try:
        opf = read_epub_metadata(epub_path)
    except Exception:
        opf = {'title': '', 'author': '', 'subjects': [], 'description': ''}
    title = opf['title'] or clean_book_title(book_title)
    if not synopsis and opf.get('description'):
        synopsis = opf['description']

    return {
        'synopsis': clean_synopsis(synopsis),
        'chapters': chapters,
        'title': title,
        'author': opf['author'],
        'subjects': opf['subjects'],
        'stats': seq_stats,
    }


# ── File output ────────────────────────────────────────────────────────────────

def _make_chapter_filename(chap: dict) -> str:
    """Tạo tên file chuẩn HacDaoTruyen: 'Chương N - <tiêu đề>_VI.md'.

    Luôn có dấu cách sau số để khớp ranh giới từ `\\b` của publish_range._NUM_RE
    và an toàn giới hạn <= 240 ký tự của Worker syncNovelBatch.
    """
    num = int(chap['number'])
    raw_title = _unescape_md_for_match(chap.get('title') or '')
    sub = re.sub(rf'^chương\s+{num}\s*[:\-–—.]?\s*', '', raw_title, flags=re.I).strip()
    sub = re.sub(r'[\\/:*?"<>|\r\n\t\x00-\x1f]+', ' ', sub)
    sub = re.sub(r'\s+', ' ', sub).strip(' .-_')
    if len(sub) > 64:
        sub = sub[:64].rsplit(' ', 1)[0].strip(' .-_') or sub[:64].strip(' .-_')
    if not sub:
        sub = f'Phần {num}'
    return f'Chương {num} - {sub}_VI.md'


def _write_synopsis(slug: str, synopsis: str, overwrite: bool, dry_run: bool) -> str | None:
    """Ghi synopsis.md vào novels/<slug>/synopsis.md."""
    out_path = ROOT / 'novels' / slug / 'synopsis.md'
    if out_path.exists() and not overwrite:
        print(f'[SKIP] synopsis đã tồn tại: {out_path}')
        return str(out_path)

    content = f"# Giới Thiệu\n\n{synopsis}\n"
    if dry_run:
        print(f'[DRY-RUN] Sẽ ghi synopsis ({len(synopsis)} ký tự) → {out_path}')
        return None

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(content, encoding='utf-8')
    print(f'[OK] synopsis → {out_path} ({len(synopsis)} ký tự)')
    return str(out_path)


def _write_chapter(slug: str, chap: dict, out_dir: Path, overwrite: bool, dry_run: bool) -> str | None:
    """Ghi 1 chương ra file .md."""
    filename = _make_chapter_filename(chap)
    out_path = out_dir / filename

    if out_path.exists() and not overwrite:
        return None  # Bỏ qua silently

    # Đảm bảo nội dung có heading tiêu đề
    content = chap['content']
    if not content.startswith('#'):
        content = f"# {chap['title']}\n\n{content}"

    if dry_run:
        print(f'[DRY-RUN] Chương {chap["number"]}: {chap["title"][:50]} → {filename}')
        return None

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(content, encoding='utf-8')
    return str(out_path)


# ── Main ───────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description='Trích xuất synopsis và chương từ EPUB.')
    parser.add_argument('--slug', required=True, help='Slug truyện')
    parser.add_argument('--epub-path', help='Đường dẫn EPUB (mặc định: novels/<slug>/book.epub)')
    parser.add_argument('--synopsis-only', action='store_true', help='Chỉ trích synopsis')
    parser.add_argument('--chapters-only', action='store_true', help='Chỉ tách chương')
    parser.add_argument('--overwrite', action='store_true', help='Ghi đè file đã tồn tại')
    parser.add_argument('--out-dir', help='Thư mục đầu ra cho chapters (mặc định: novels/<slug>/translated/)')
    parser.add_argument('--dry-run', action='store_true', help='In kết quả mà không ghi file')
    args = parser.parse_args()

    slug = args.slug

    # Tìm file EPUB
    epub_path = args.epub_path
    if not epub_path:
        default_path = ROOT / 'novels' / slug / 'book.epub'
        if default_path.exists():
            epub_path = str(default_path)
        else:
            print(f'[ERROR] Không tìm thấy EPUB tại {default_path}', file=sys.stderr)
            print('Truyền --epub-path để chỉ định đường dẫn EPUB.', file=sys.stderr)
            sys.exit(1)

    print(f'[INFO] Đang parse EPUB: {epub_path}')
    try:
        result = parse_epub(epub_path)
    except EpubValidationError as exc:
        print(f'[ERROR] EPUB bị từ chối vì lý do an toàn: {exc}', file=sys.stderr)
        sys.exit(1)

    synopsis = result['synopsis']
    chapters = result['chapters']

    print(f'[INFO] Tìm thấy: synopsis={bool(synopsis)}, chapters={len(chapters)}')

    # Ghi synopsis
    if not args.chapters_only and synopsis:
        _write_synopsis(slug, synopsis, args.overwrite, args.dry_run)
    elif not args.chapters_only and not synopsis:
        print('[WARN] Không tìm thấy synopsis trong EPUB.')

    # Ghi chapters
    if not args.synopsis_only and chapters:
        out_dir = Path(args.out_dir) if args.out_dir else ROOT / 'novels' / slug / 'translated'
        written = 0
        skipped = 0
        for chap in chapters:
            result_path = _write_chapter(slug, chap, out_dir, args.overwrite, args.dry_run)
            if result_path:
                written += 1
            else:
                skipped += 1
        if args.dry_run:
            print(f'[DRY-RUN] Sẽ ghi {len(chapters)} chương vào {out_dir}')
        else:
            print(f'[OK] Chapters: {written} ghi mới, {skipped} bỏ qua (đã tồn tại).')
    elif not args.synopsis_only and not chapters:
        print('[WARN] Không tìm thấy chương nào trong EPUB.')

    print('[DONE]')


if __name__ == '__main__':
    main()
