#!/usr/bin/env python3
"""
tools/discover_wikisource_categories.py — Khám phá & sàng lọc tác phẩm Phạm vi Công cộng
tiếng Việt theo Thể loại (Category:) trên https://vi.wikisource.org/w/api.php.

Tính năng:
  - Quét danh sách thể loại văn học / tiểu thuyết / lịch sử / văn hóa / triết học.
  - Tự động loại văn bản pháp luật (Luật, Nghị định, Thông tư...), trang con có '/',
    trang chọn phiên bản (disambiguation), và trang thiếu nội dung.
  - Tự động rút tên tác giả từ category "Thể loại:Tác phẩm của <Tác giả>" và đếm số
    trang con (chương) để ưu tiên các tác phẩm hoàn chỉnh.
  - Hỗ trợ --dry-run, --out candidates.json, và --merge-into tools/pd_sources.json (idempotent).

Ví dụ:
  python tools/discover_wikisource_categories.py --dry-run
  python tools/discover_wikisource_categories.py --categories "Thể loại:Tiểu thuyết" --out /tmp/ws_candidates.json
"""
import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.crawl_wikisource import WikisourceClient

DEFAULT_SOURCES = ROOT / 'tools' / 'pd_sources.json'

DEFAULT_CATEGORIES = [
    ('Thể loại:Tiểu thuyết', 'Văn Học'),
    ('Thể loại:Tiểu thuyết Việt Nam', 'Văn Học'),
    ('Thể loại:Truyện dài Việt Nam', 'Văn Học'),
    ('Thể loại:Hồi ký', 'Văn Học, Lịch Sử'),
    ('Thể loại:Tùy bút', 'Văn Học, Văn Hóa'),
    ('Thể loại:Sử học', 'Lịch Sử'),
    ('Thể loại:Phong hóa', 'Văn Hóa'),
]

LAW_OR_NOISE_RE = re.compile(
    r'^(?:Luật|Nghị định|Thông tư|Quyết định|Hiến pháp|Pháp lệnh|Nghị quyết|Chỉ thị|'
    r'Sắc lệnh|Tuyên ngôn|Hiệp định|Hiệp ước|Công báo|Mục lục:|Tác giả:|Biên dịch:)\b',
    re.I,
)

AUTHOR_CAT_RE = re.compile(r'^Thể loại:(?:Tác phẩm|Sách|Tiểu thuyết|Truyện)\s+của\s+(.+)$', re.I)


def slugify_vi(title: str) -> str:
    """Chuyển tiêu đề tiếng Việt thành slug ASCII chuẩn lowercase-hyphen."""
    s = unicodedata.normalize('NFD', str(title or '').lower())
    s = ''.join(ch for ch in s if unicodedata.category(ch) != 'Mn')
    s = s.replace('đ', 'd')
    s = re.sub(r'[^a-z0-9]+', '-', s).strip('-')
    return re.sub(r'-{2,}', '-', s)


def is_noise_page(title: str) -> bool:
    t = str(title or '').strip()
    if not t or '/' in t or ':' in t:
        return True
    if LAW_OR_NOISE_RE.match(t):
        return True
    return False


def extract_author_from_categories(categories: list[str]) -> str:
    for cat in categories or []:
        m = AUTHOR_CAT_RE.match(str(cat or '').strip())
        if m:
            return m.group(1).strip()
    return ''


def inspect_candidates(
    client: WikisourceClient,
    category_specs: list[tuple[str, str]],
    *,
    min_subpages: int = 2,
    existing_pages: set[str] | None = None,
    existing_slugs: set[str] | None = None,
    max_per_category: int = 100,
) -> list[dict]:
    """Quét danh sách category trên Wikisource và trả về ứng viên đã lọc sạch."""
    seen_pages = set(existing_pages or set())
    seen_slugs = set(existing_slugs or set())
    candidates: list[dict] = []

    for cat_title, default_genre in category_specs:
        pages = client.list_category_pages(cat_title, limit=max_per_category)
        clean_pages = [p for p in pages if not is_noise_page(p) and p not in seen_pages]
        if not clean_pages:
            continue

        # Lấy categories của từng trang theo lô 30 trang để rút tên tác giả & phát hiện trang định hướng
        meta_by_title: dict[str, dict] = {}
        for i in range(0, len(clean_pages), 30):
            batch = clean_pages[i:i + 30]
            data = client._get({
                'action': 'query',
                'prop': 'categories',
                'cllimit': 'max',
                'titles': '|'.join(batch),
            })
            for pg in data.get('query', {}).get('pages', {}).values():
                t = pg.get('title', '')
                cats = [c.get('title', '') for c in pg.get('categories', [])]
                meta_by_title[t] = {'categories': cats}

        for title in clean_pages:
            cats = meta_by_title.get(title, {}).get('categories', [])
            if any('định hướng' in c.lower() or 'nhiều phiên bản' in c.lower() for c in cats):
                continue
            subpages = client.list_subpages(title, limit=50)
            if len(subpages) < min_subpages:
                continue

            slug = slugify_vi(title)
            if not slug or slug in seen_slugs:
                continue

            author = extract_author_from_categories(cats) or 'Khuyết danh'
            seen_pages.add(title)
            seen_slugs.add(slug)
            candidates.append({
                'slug': slug,
                'title': title,
                'author': author,
                'genre': default_genre,
                'tags': 'Kinh Điển, Phạm Vi Công Cộng',
                'wikisource_page': title,
                'mode': 'toc',
                'subpages_detected': len(subpages),
                'discovered_from': cat_title,
                'rights': f'Phạm vi công cộng / CC BY-SA — tác giả {author}. Nguồn văn bản: Wikisource tiếng Việt.',
            })

    candidates.sort(key=lambda x: (-x['subpages_detected'], x['slug']))
    return candidates


def merge_candidates_into_sources(sources_path: Path, candidates: list[dict]) -> tuple[int, int]:
    """Gộp idempotent ứng viên mới vào pd_sources.json (không ghi đè mục cũ)."""
    data = json.loads(sources_path.read_text(encoding='utf-8'))
    ws_list = list(data.get('wikisource') or [])
    existing_slugs = {item['slug'] for bucket in ('epub_extract_priority', 'wikisource', 'gutenberg') for item in (data.get(bucket) or [])}
    existing_pages = {item.get('wikisource_page') for item in ws_list}

    added = 0
    for c in candidates:
        if c['slug'] in existing_slugs or c['wikisource_page'] in existing_pages:
            continue
        clean = {k: v for k, v in c.items() if k not in ('subpages_detected', 'discovered_from')}
        ws_list.append(clean)
        existing_slugs.add(c['slug'])
        existing_pages.add(c['wikisource_page'])
        added += 1

    data['wikisource'] = ws_list
    sources_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return added, len(ws_list)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Khám phá & lọc tác phẩm Phạm vi Công cộng theo Thể loại Wikisource')
    parser.add_argument('--sources', default=str(DEFAULT_SOURCES), help='File pd_sources.json hiện có để tránh trùng')
    parser.add_argument('--categories', nargs='*', default=None, help='Danh sách thể loại cần quét (mặc định: 7 thể loại chọn lọc)')
    parser.add_argument('--min-subpages', type=int, default=3, help='Số chương/trang con tối thiểu (mặc định 3)')
    parser.add_argument('--delay', type=float, default=0.35, help='Độ trễ giữa các request API (giây)')
    parser.add_argument('--limit', type=int, default=45, help='Số ứng viên tối đa xuất ra')
    parser.add_argument('--dry-run', action='store_true', help='Chỉ in danh sách ứng viên, không ghi file')
    parser.add_argument('--out', default=None, help='Xuất JSON ứng viên ra file riêng')
    parser.add_argument('--merge-into', default=None, help='Gộp trực tiếp ứng viên mới vào file pd_sources.json')
    args = parser.parse_args(argv)

    sources_path = Path(args.sources)
    existing_pages: set[str] = set()
    existing_slugs: set[str] = set()
    if sources_path.is_file():
        cur = json.loads(sources_path.read_text(encoding='utf-8'))
        for bucket in ('epub_extract_priority', 'wikisource', 'gutenberg'):
            for item in cur.get(bucket) or []:
                existing_slugs.add(item['slug'])
                if item.get('wikisource_page'):
                    existing_pages.add(item['wikisource_page'])

    cat_specs = [(c, 'Văn Học') for c in args.categories] if args.categories else DEFAULT_CATEGORIES
    client = WikisourceClient(delay=args.delay)
    candidates = inspect_candidates(
        client,
        cat_specs,
        min_subpages=args.min_subpages,
        existing_pages=existing_pages,
        existing_slugs=existing_slugs,
    )
    if args.limit > 0:
        candidates = candidates[:args.limit]

    print(f'Tìm thấy {len(candidates)} ứng viên Wikisource chất lượng cao (chưa có trong pd_sources.json):')
    for i, c in enumerate(candidates, 1):
        print(f"  {i:2d}. {c['slug']:34s} | {c['subpages_detected']:2d}+ ch | {c['title']} — {c['author']} [{c['genre']}]")

    if args.out and not args.dry_run:
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps(candidates, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(f'Đã ghi {len(candidates)} ứng viên vào {out_p}')

    if args.merge_into and not args.dry_run:
        added, total = merge_candidates_into_sources(Path(args.merge_into), candidates)
        print(f'Đã gộp thêm {added} tác phẩm vào {args.merge_into} (tổng wikisource: {total}).')
    return 0


if __name__ == '__main__':
    sys.exit(main())
