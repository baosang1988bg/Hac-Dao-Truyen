#!/usr/bin/env python3
"""
tools/catalog_gap.py — Đối chiếu danh mục mục tiêu với Catalog Snapshot R2 của HacDaoTruyen
(đọc công khai, 0 lượt đọc D1) để phân loại chính xác:
  - already_online: đã có chương đọc online (chapter_count > 0)
  - epub_only     : đã có EPUB trên web nhưng chưa tách chương online (chỉ cần epub_to_chapters.py)
  - missing       : chưa có trên HacDaoTruyen (cần crawl từ nguồn mở hoặc dịch nguyên tác)

Ví dụ:
  python tools/catalog_gap.py --targets tools/pd_sources.json
  python tools/catalog_gap.py --targets my_list.json --out gap_report.json
  python tools/catalog_gap.py --targets tools/pd_sources.json --catalog-file local_index.json
"""
import argparse
import csv
import json
import re
import sys
import unicodedata
import urllib.request
from pathlib import Path

DEFAULT_SITE = 'https://hacdaotruyen.com'
USER_AGENT = 'HacDaoTruyen-CatalogGap/1.0 (+https://hacdaotruyen.com)'


def fold_text(value: str) -> str:
    """Chữ thường, bỏ dấu tiếng Việt (đ → d), chỉ giữ chữ số/chữ cái."""
    s = unicodedata.normalize('NFD', str(value or '').lower())
    s = ''.join(ch for ch in s if unicodedata.category(ch) != 'Mn')
    s = s.replace('đ', 'd')
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()


def fetch_json(url: str, timeout: int = 25):
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def load_hacdao_catalog(site_origin: str = DEFAULT_SITE, catalog_file: str | None = None) -> list[dict]:
    """Tải danh sách truyện từ Catalog Snapshot R2 công khai (hoặc file cục bộ)."""
    if catalog_file:
        data = json.loads(Path(catalog_file).read_text(encoding='utf-8'))
    else:
        origin = site_origin.rstrip('/')
        manifest = fetch_json(f'{origin}/api/catalog/manifest')
        index_url = manifest.get('index_url') or ''
        if not index_url:
            raise RuntimeError('Catalog manifest thiếu index_url')
        full_url = index_url if index_url.startswith('http') else f'{origin}{index_url}'
        data = fetch_json(full_url)

    fields = data.get('fields') or []
    rows = data.get('rows') or []
    col = {name: fields.index(name) for name in fields}

    def get(row, name, default=''):
        idx = col.get(name)
        if idx is None or idx >= len(row) or row[idx] is None:
            return default
        return row[idx]

    novels = []
    for row in rows:
        if not isinstance(row, list):
            continue
        slug = str(get(row, 'slug', '')).strip()
        if not slug:
            continue
        title = str(get(row, 'title', '')).strip()
        novels.append({
            'slug': slug,
            'title': title,
            'original_title': str(get(row, 'original_title', '')).strip(),
            'author': str(get(row, 'author', '')).strip(),
            'chapter_count': int(get(row, 'chapter_count', 0) or 0),
            'has_epub': 1 if int(get(row, 'has_epub', 0) or 0) else 0,
            'views': int(get(row, 'views', 0) or 0),
            '_folded': fold_text(title),
        })
    return novels


def load_targets(path: str) -> list[dict]:
    """Đọc danh sách mục tiêu từ JSON (pd_sources.json, {books:[...]}, hoặc [...]) hoặc CSV."""
    p = Path(path)
    if p.suffix.lower() == '.csv':
        with p.open(encoding='utf-8', newline='') as f:
            return [dict(row) for row in csv.DictReader(f)]
    raw = json.loads(p.read_text(encoding='utf-8'))
    if isinstance(raw, list):
        return raw
    if isinstance(raw, dict):
        if isinstance(raw.get('books'), list):
            return raw['books']
        out = []
        for bucket in ('epub_extract_priority', 'wikisource', 'gutenberg'):
            for item in raw.get(bucket) or []:
                if isinstance(item, dict):
                    out.append({**item, '_bucket': bucket})
        if out:
            return out
    raise ValueError(f'Không nhận diện được định dạng danh mục mục tiêu: {path}')


def analyze_gap(targets: list[dict], hd_novels: list[dict]) -> dict:
    """So khớp danh mục mục tiêu với HacDaoTruyen → phân nhóm already_online / epub_only / missing."""
    by_slug = {n['slug']: n for n in hd_novels}
    by_title: dict[str, dict] = {}
    for n in hd_novels:
        ft = n.get('_folded') or fold_text(n.get('title', ''))
        if not ft:
            continue
        prev = by_title.get(ft)
        if not prev or n['chapter_count'] > prev['chapter_count']:
            by_title[ft] = n

    already_online = []
    epub_only = []
    missing = []
    seen = set()

    for item in targets:
        slug = str(item.get('slug') or item.get('id') or '').strip()
        title = str(item.get('title') or '').strip()
        dedup_key = slug or fold_text(title)
        if not dedup_key or dedup_key in seen:
            continue
        seen.add(dedup_key)

        ft = fold_text(title)
        hit = by_slug.get(slug) or (by_title.get(ft) if ft else None)
        entry = {
            'slug': slug,
            'title': title,
            'author': str(item.get('author') or '').strip(),
            'bucket': item.get('_bucket') or '',
            'source': item.get('wikisource_page') or item.get('gutenberg_id') or '',
        }
        if hit:
            entry['hd_slug'] = hit['slug']
            entry['hd_title'] = hit['title']
            entry['hd_chapter_count'] = hit['chapter_count']
            entry['hd_has_epub'] = hit['has_epub']
            if hit['chapter_count'] > 0:
                already_online.append(entry)
            else:
                epub_only.append(entry)
        else:
            missing.append(entry)

    return {
        'hd_total': len(hd_novels),
        'target_total': len(already_online) + len(epub_only) + len(missing),
        'already_online': already_online,
        'epub_only': epub_only,
        'missing': missing,
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Đối chiếu lỗ hổng danh mục truyện với Catalog Snapshot R2 của HacDaoTruyen')
    parser.add_argument('--targets', default='tools/pd_sources.json', help='Đường dẫn file JSON/CSV danh mục mục tiêu')
    parser.add_argument('--site', default=DEFAULT_SITE, help='Domain HacDaoTruyen để đọc /api/catalog/manifest')
    parser.add_argument('--catalog-file', default=None, help='Dùng file catalog snapshot JSON cục bộ thay vì tải mạng')
    parser.add_argument('--out', default=None, help='Xuất kết quả JSON ra file')
    args = parser.parse_args(argv)

    targets = load_targets(args.targets)
    hd_novels = load_hacdao_catalog(site_origin=args.site, catalog_file=args.catalog_file)
    report = analyze_gap(targets, hd_novels)

    print(f"HacDaoTruyen catalog: {report['hd_total']:,} truyện")
    print(f"Tổng mục tiêu đối chiếu: {report['target_total']}")
    print(f"  - Đã có chương online : {len(report['already_online'])}")
    print(f"  - Chỉ có EPUB (0 ch)  : {len(report['epub_only'])}  → chạy tools/epub_to_chapters.py")
    print(f"  - Chưa có trên web    : {len(report['missing'])}  → chạy crawl_wikisource.py / crawl_gutenberg.py / translate_range.yml")

    if report['epub_only']:
        print('\n[EPUB ONLY — Tách chương từ kho sẵn có]:')
        for e in report['epub_only']:
            print(f"  • {e['title']} (slug={e['hd_slug']}, epub={e['hd_has_epub']})")

    if report['missing']:
        print('\n[MISSING — Cần bổ sung]:')
        for m in report['missing']:
            src = f" [{m['bucket']}: {m['source']}]" if m['source'] else ''
            print(f"  • {m['title']} — {m['author']} (slug={m['slug']}){src}")

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(f'\nĐã ghi báo cáo JSON vào: {out_path}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
