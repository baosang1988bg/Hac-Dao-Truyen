#!/usr/bin/env python3
"""
tools/crawl_gutenberg.py — Tải tác phẩm Phạm vi Công cộng tiếng Anh từ Project Gutenberg
(https://www.gutenberg.org/cache/epub/{id}/pg{id}.txt), lọc sạch phần mở/kết bản quyền
Project Gutenberg và tách chương sang định dạng chuẩn HacDaoTruyen (novels/<slug>/raw_en/)
để phục vụ dịch sang Tiếng Việt hoặc tạo bản song ngữ Anh–Việt (?ban=).

Ví dụ:
  python tools/crawl_gutenberg.py --list
  python tools/crawl_gutenberg.py --slug sherlock-holmes-adventures --limit 3 --dry-run
  python tools/crawl_gutenberg.py --slug sherlock-holmes-adventures --out-root /tmp/test_novels
"""
import argparse
import datetime
import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SOURCES = ROOT / 'tools' / 'pd_sources.json'
USER_AGENT = 'HacDaoTruyen-GutenbergImporter/1.0 (+https://hacdaotruyen.com)'

START_RE = re.compile(r'^\*{3}\s*START OF (?:THIS|THE) PROJECT GUTENBERG EBOOK[^\n]*\*{3}\s*$', re.I | re.M)
END_RE = re.compile(r'^\*{3}\s*END OF (?:THIS|THE) PROJECT GUTENBERG EBOOK[^\n]*\*{3}\s*$', re.I | re.M)

# Nhận diện tiêu đề chương phổ biến trong sách Gutenberg:
# - CHAPTER I / Chapter 1. / ADVENTURE I / PART II / BOOK I / STORY 1 (có thể có phụ đề 1–4 dòng kế)
# - I. A SCANDAL IN BOHEMIA / I. The Arrest of Arsène Lupin (dùng [ \t]+, tuyệt đối không khớp xuyên dòng)
# - Số La Mã đứng riêng 1 dòng (vd The Time Machine: I. / II. / III. / EPILOGUE)
CHAPTER_HEADING_RE = re.compile(
    r'^[ \t]*(?:'
    r'(?:CHAPTER|ADVENTURE|PART|BOOK|STORY)[ \t]+(?:[IVXLCDM]+|\d+)\.?(?:[ \t]+[^\n]{1,90})?'
    r'|[IVXLCDM]{1,6}\.[ \t]+[A-Z][^\n]{2,90}'
    r')[:.]?[ \t]*$',
    re.M | re.I,
)

ROMAN_ONLY_HEADING_RE = re.compile(
    r'^[ \t]*(?:[IVXLCDM]{1,6}\.?|EPILOGUE|PROLOGUE)[ \t]*$',
    re.M,
)

# Fallback cho tuyển tập truyện ngắn không đánh số (vd: Grimms' Fairy Tales — THE GOLDEN BIRD)
ALLCAPS_HEADING_RE = re.compile(
    r'^[ \t]*([A-Z][A-Z0-9,\'’\-—\[\] ]{3,75}[A-Z0-9\]])[ \t]*$',
    re.M,
)

NON_CHAPTER_TITLES = {
    'CONTENTS',
    'TABLE OF CONTENTS',
    'PREPARER’S NOTE',
    "PREPARER'S NOTE",
    'PREFACE',
    'INTRODUCTION',
    'THE END',
    'END',
    'FINIS',
}


def strip_gutenberg_boilerplate(text: str) -> str:
    """Loại bỏ phần đầu & phần giấy phép cuối của Project Gutenberg."""
    s = str(text or '').replace('\r\n', '\n').replace('\r', '\n')
    m_start = START_RE.search(s)
    if m_start:
        s = s[m_start.end():]
    m_end = END_RE.search(s)
    if m_end:
        s = s[:m_end.start()]
    return s.strip()


def _is_isolated_heading(body: str, match: re.Match) -> bool:
    """Kiểm tra tiêu đề chương nằm tách biệt khỏi đoạn văn xuôi (trước là đầu file hoặc dòng trống).
    Cho phép tối đa 4 dòng phụ đề ngắn (≤ 90 ký tự, ví dụ tiêu đề dài ngắt dòng 72 cột của Gutenberg)
    trước khi tới dòng trống ngăn cách thân chương.
    """
    start = match.start()
    before = body[:start]
    if before.strip() and not re.search(r'\n[ \t]*\n[ \t]*$', before):
        return False

    after = body[match.end():]
    if not after.strip():
        return False
    m_next = re.match(r'^[ \t]*\n(?:[ \t]*\n|(?:[^\n]{1,95}\n){1,4}[ \t]*\n)', after)
    return bool(m_next)


def _extract_heading_and_body_start(body: str, match: re.Match) -> tuple[str, int]:
    """Lấy tiêu đề chương, gộp phụ đề 1–4 dòng kế nếu có (vd: 'CHAPTER XV.\\nCONCERNING...\\nPRAISED OR BLAMED')."""
    heading = re.sub(r'\s+', ' ', match.group(0)).strip()
    body_start = match.end()

    # Nếu dòng tiêu đề là 'Chapter 1.' / 'CHAPTER I' / số La Mã đứng riêng và 1–4 dòng kế là phụ đề trước dòng trống
    if re.fullmatch(
        r'(?:(?:CHAPTER|ADVENTURE|PART|BOOK|STORY)\s+(?:[IVXLCDM]+|\d+)|[IVXLCDM]{1,6})\.?[:.]?',
        heading,
        re.I,
    ):
        after = body[match.end():]
        m_sub = re.match(r'^[ \t]*\n((?:[ \t]*[^\n]{2,95}[ \t]*\n){1,4})(?=[ \t]*\n)', after)
        if m_sub:
            sub = re.sub(r'\s+', ' ', m_sub.group(1)).strip()
            heading = f'{heading} {sub}'
            body_start = match.end() + m_sub.end()

    return heading, body_start


def _filter_real_matches(body: str, matches: list[re.Match], min_gap: int = 350) -> list[re.Match]:
    """Lọc các mục thuộc Mục lục đầu sách hoặc tiêu đề không phải chương."""
    candidates = []
    for m in matches:
        raw_head = re.sub(r'\s+', ' ', m.group(0)).strip()
        if raw_head.rstrip(':').upper() in NON_CHAPTER_TITLES:
            continue
        if not _is_isolated_heading(body, m):
            continue
        candidates.append(m)

    # Phát hiện cụm Mục lục (TOC) ở đầu sách: nhiều heading xếp san sát (gap < min_gap).
    # Lưu ý: mục CUỐI của cụm TOC thường cách phần thân > min_gap — trước đây nó bị
    # nhận nhầm làm Chương 1 (vd PART VI ở Crime and Punishment)! Do đó nếu có một cụm
    # >= 3 heading sát nhau ở đầu sách, ta bỏ cả mục cuối của cụm TOC đó khi tiêu đề
    # đầu tiên sau nó xuất hiện lại ở thân sách.
    def _head_key(match: re.Match) -> str:
        return re.sub(r'\s+', ' ', match.group(0)).strip().rstrip('.:').upper()

    last_index_by_key: dict[str, int] = {}
    for idx, m in enumerate(candidates):
        last_index_by_key[_head_key(m)] = idx

    real_starts: list[re.Match] = []
    in_toc_cluster = False
    toc_cluster_len = 0
    for i, m in enumerate(candidates):
        next_pos = candidates[i + 1].start() if i + 1 < len(candidates) else len(body)
        gap = next_pos - m.end()
        if gap < min_gap:
            in_toc_cluster = True
            toc_cluster_len += 1
            continue
        is_duplicate_of_later = last_index_by_key.get(_head_key(m), i) > i
        if in_toc_cluster and toc_cluster_len >= 2 and m.start() < len(body) * 0.15 and is_duplicate_of_later:
            # Dòng kết thúc của cụm Mục lục đầu sách (xuất hiện lại ở thân sách) → bỏ qua
            in_toc_cluster = False
            toc_cluster_len = 0
            continue
        in_toc_cluster = False
        toc_cluster_len = 0
        real_starts.append(m)
    return real_starts


def split_gutenberg_chapters(body: str) -> list[dict[str, str]]:
    """Tách văn bản thuần thành các chương dựa trên tiêu đề chương; bỏ mục lục trùng đầu sách."""
    primary_matches = list(CHAPTER_HEADING_RE.finditer(body))
    # Giữ nguyên phân biệt hoa/thường cho chữ số La Mã (tránh khớp 'i. something' viết thường)
    primary_matches = [
        m for m in primary_matches
        if re.match(r'^[ \t]*(?:CHAPTER|ADVENTURE|PART|BOOK|STORY)\b', m.group(0), re.I)
        or re.match(r'^[ \t]*[IVXLCDM]{1,6}\.[ \t]+[A-Z]', m.group(0))
    ]
    real_starts = _filter_real_matches(body, primary_matches, min_gap=350)

    # Fallback 1: Số La Mã đứng riêng dòng (vd The Time Machine: I. / II. / III. ... EPILOGUE)
    if len(real_starts) < 2:
        roman_matches = list(ROMAN_ONLY_HEADING_RE.finditer(body))
        roman_starts = _filter_real_matches(body, roman_matches, min_gap=500)
        if len(roman_starts) >= 3:
            real_starts = roman_starts

    # Fallback 2: Tuyển tập truyện ngắn có tiêu đề IN HOA (vd: Grimms' Fairy Tales)
    if len(real_starts) < 2:
        allcaps_matches = [
            m for m in ALLCAPS_HEADING_RE.finditer(body)
            if len(m.group(1).strip()) >= 4
        ]
        fallback_starts = _filter_real_matches(body, allcaps_matches, min_gap=600)
        if len(fallback_starts) >= 2:
            real_starts = fallback_starts

    if not real_starts:
        return [{'title': 'Chapter 1', 'content': body.strip()}]

    chapters = []
    for i, m in enumerate(real_starts):
        heading, start = _extract_heading_and_body_start(body, m)
        end = real_starts[i + 1].start() if i + 1 < len(real_starts) else len(body)
        raw_chunk = body[start:end].strip()
        # Gom các dòng bị ngắt cứng 72 ký tự của Gutenberg thành đoạn văn hoàn chỉnh
        paras = []
        for block in re.split(r'\n{2,}', raw_chunk):
            joined = re.sub(r'\s*\n\s*', ' ', block).strip()
            if joined:
                paras.append(joined)
        if paras:
            chapters.append({'title': heading, 'content': '\n\n'.join(paras)})

    return chapters or [{'title': 'Chapter 1', 'content': body.strip()}]


def download_gutenberg_text(gutenberg_id: int, timeout: int = 30) -> tuple[str, str]:
    urls = [
        f'https://www.gutenberg.org/cache/epub/{gutenberg_id}/pg{gutenberg_id}.txt',
        f'https://www.gutenberg.org/files/{gutenberg_id}/{gutenberg_id}-0.txt',
    ]
    last_err = None
    for url in urls:
        req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode('utf-8-sig', errors='replace')
                return raw, url
        except (urllib.error.URLError, TimeoutError) as err:
            last_err = err
    raise RuntimeError(f'Không tải được Gutenberg #{gutenberg_id}: {last_err}')


def crawl_gutenberg_work(
    spec: dict,
    out_root: Path,
    *,
    limit: int | None = None,
    dry_run: bool = False,
) -> dict:
    slug = spec['slug']
    gid = int(spec['gutenberg_id'])
    raw_text, source_url = download_gutenberg_text(gid)
    clean_body = strip_gutenberg_boilerplate(raw_text)
    chapters = split_gutenberg_chapters(clean_body)
    if limit is not None and limit > 0:
        chapters = chapters[:limit]

    print(f"[{slug}] '{spec['title']}' (Gutenberg #{gid}) — tách được {len(chapters)} chương")
    if dry_run:
        for i, ch in enumerate(chapters[:10], 1):
            print(f"  [dry-run] {i:04d}: {ch['title']} ({len(ch['content']):,} chars)")
        return {'slug': slug, 'chapters': len(chapters), 'written': 0, 'dry_run': True}

    novel_dir = out_root / slug
    raw_dir = novel_dir / 'raw_en'
    raw_dir.mkdir(parents=True, exist_ok=True)
    # Xoá các file *_EN.md cũ khi tách lại chương để tránh sót file thừa từ lần crawl trước
    for old_fp in raw_dir.glob('*_EN.md'):
        old_fp.unlink(missing_ok=True)

    catalog_entries = []
    for idx, ch in enumerate(chapters, 1):
        filename = f'{idx:04d}_EN.md'
        out_file = raw_dir / filename
        out_file.write_text(f"# {ch['title']}\n\n{ch['content']}\n", encoding='utf-8')
        catalog_entries.append({
            'number': idx,
            'title': f'Chương {idx}: {ch["title"]}',
            'original_title': ch['title'],
            'filename': filename,
            'url': source_url,
            'original_chapter_number': idx,
        })

    existing_meta = {}
    novel_json_path = novel_dir / 'novel.json'
    if novel_json_path.exists():
        try:
            existing_meta = json.loads(novel_json_path.read_text(encoding='utf-8'))
        except Exception:
            existing_meta = {}

    now_str = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    novel_meta = {
        'slug': slug,
        'title': spec['title'],
        'original_title': spec.get('original_title', ''),
        'author': spec.get('author', ''),
        'genre': spec.get('genre', existing_meta.get('genre', 'Cổ Điển')),
        'tags': spec.get('tags', existing_meta.get('tags', '')),
        'synopsis': existing_meta.get('synopsis', ''),
        'status': 'completed',
        'notes': spec.get('rights', f'Phạm vi công cộng — Project Gutenberg #{gid}.'),
        'source_url': source_url,
        'total_chapters': len(catalog_entries),
        'last_chapter_number': int(existing_meta.get('last_chapter_number') or 0),
        'last_updated_at': now_str,
        'glossary': existing_meta.get('glossary') or {},
    }
    novel_json_path.write_text(json.dumps(novel_meta, ensure_ascii=False, indent=2), encoding='utf-8')
    (novel_dir / 'catalog.json').write_text(json.dumps(catalog_entries, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f"  [OK] Đã ghi {len(catalog_entries)} chương tiếng Anh vào {raw_dir}")
    return {'slug': slug, 'chapters': len(catalog_entries), 'written': len(catalog_entries)}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Tải tác phẩm Phạm vi Công cộng từ Project Gutenberg')
    parser.add_argument('--sources', default=str(DEFAULT_SOURCES), help='File pd_sources.json')
    parser.add_argument('--list', action='store_true', help='Liệt kê danh sách tác phẩm Gutenberg')
    parser.add_argument('--slug', default=None, help='Tải 1 tác phẩm theo slug')
    parser.add_argument('--all', action='store_true', help='Tải toàn bộ danh sách Gutenberg')
    parser.add_argument('--limit', type=int, default=None, help='Giới hạn N chương đầu')
    parser.add_argument('--dry-run', action='store_true', help='Chỉ kiểm tra tách chương, không ghi file')
    parser.add_argument('--out-root', default=str(ROOT / 'novels'), help='Thư mục gốc lưu novels/<slug>/')
    args = parser.parse_args(argv)

    registry = list(json.loads(Path(args.sources).read_text(encoding='utf-8')).get('gutenberg') or [])
    if args.list or (not args.slug and not args.all):
        print(f'Danh sách {len(registry)} tác phẩm Phạm vi Công cộng trên Project Gutenberg:')
        for i, item in enumerate(registry, 1):
            print(f"  {i:2d}. {item['slug']:32s} | #{item['gutenberg_id']} — {item['title']} ({item.get('author', '')})")
        return 0

    selected = registry if args.all else [g for g in registry if g['slug'] == args.slug]
    if not selected:
        print(f"Không tìm thấy slug '{args.slug}' trong {args.sources}", file=sys.stderr)
        return 2

    out_root = Path(args.out_root)
    for spec in selected:
        crawl_gutenberg_work(spec, out_root, limit=args.limit, dry_run=args.dry_run)
    return 0


if __name__ == '__main__':
    sys.exit(main())
