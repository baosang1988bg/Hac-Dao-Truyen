#!/usr/bin/env python3
"""
tools/publish_en_edition.py — Đẩy nguyên tác Tiếng Anh (novels/<slug>/raw_en/*.md)
lên endpoint sẵn có POST /api/sync/edition của HacDaoTruyen dưới mã bản phụ `?ban=en`
để độc giả có thể chuyển đổi qua lại giữa bản dịch Tiếng Việt và bản gốc Tiếng Anh
ngay trong Reader.

- Tái sử dụng hoàn toàn tools/sync_transport.send_chunk(..., path='/api/sync/edition')
  và tools/sync_budget.budget_from_env() (tự tôn trọng cầu chì ngân sách & 0-write nếu hash không đổi).
- Bắt buộc đính kèm `license_note` (Phạm vi Công cộng — Project Gutenberg).

Ví dụ:
  python tools/publish_en_edition.py --slug sherlock-holmes-adventures --dry-run
  HACDAO_SYNC_KEY=... python tools/publish_en_edition.py --slug sherlock-holmes-adventures
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_HOST = 'hac-dao-truyen.nguyenbaosang1998.workers.dev'
EDITION_CODE = 'en'
EDITION_NAME = 'Nguyên bản Tiếng Anh (Project Gutenberg)'
CHUNK_SIZE = 25
EN_NUM_RE = re.compile(r'^(\d+)_EN\.md$', re.I)


def load_en_chapters(novel_dir: Path, first: int | None = None, last: int | None = None) -> list[dict]:
    """Đọc các file raw_en/0001_EN.md → danh sách chapter payload chuẩn POST /api/sync/edition."""
    raw_dir = novel_dir / 'raw_en'
    if not raw_dir.is_dir():
        return []

    chapters: list[dict] = []
    for fp in sorted(raw_dir.glob('*.md')):
        m = EN_NUM_RE.match(fp.name)
        if not m:
            continue
        num = int(m.group(1))
        if first is not None and num < first:
            continue
        if last is not None and num > last:
            continue
        content = fp.read_text(encoding='utf-8').strip()
        if not content:
            continue
        first_line = content.splitlines()[0].lstrip('# ').strip()
        title = first_line or f'Chapter {num}'
        chapters.append({
            'filename': fp.name,
            'title': title,
            'number': num,
            'content': content,
        })
    chapters.sort(key=lambda c: c['number'])
    return chapters


def build_edition_payloads(
    slug: str,
    novel_meta: dict,
    chapters: list[dict],
    *,
    code: str = EDITION_CODE,
    name: str = EDITION_NAME,
    chunk_size: int = CHUNK_SIZE,
) -> list[dict]:
    """Chia danh sách chương thành các payload <= 25 chương chuẩn POST /api/sync/edition."""
    license_note = str(novel_meta.get('notes') or '').strip()
    if not license_note:
        raise ValueError(f'novel.json của {slug} thiếu trường notes (license_note bắt buộc cho /api/sync/edition)')

    edition = {
        'code': code,
        'name': name,
        'translator': str(novel_meta.get('author') or 'Project Gutenberg')[:120],
        'kind': 'human',
        'license_note': license_note[:500],
        'published': True,
    }
    size = max(1, min(25, int(chunk_size)))
    return [
        {
            'slug': slug,
            'edition': edition,
            'chapters': chapters[i:i + size],
        }
        for i in range(0, len(chapters), size)
    ]


def publish_en_edition(
    slug: str,
    *,
    novels_dir: Path | None = None,
    first: int | None = None,
    last: int | None = None,
    dry_run: bool = False,
) -> bool:
    base = novels_dir or (ROOT / 'novels')
    novel_dir = base / slug
    meta_path = novel_dir / 'novel.json'
    if not meta_path.is_file():
        print(f'❌ [{slug}] Không tìm thấy {meta_path}', file=sys.stderr)
        return False

    novel_meta = json.loads(meta_path.read_text(encoding='utf-8'))
    chapters = load_en_chapters(novel_dir, first=first, last=last)
    if not chapters:
        print(f'ℹ️ [{slug}] Không có chương raw_en nào trong khoảng yêu cầu.')
        return True

    payloads = build_edition_payloads(slug, novel_meta, chapters)
    print(f"📘 [{slug}] Chuẩn bị {len(chapters)} chương bản gốc Tiếng Anh (?ban={EDITION_CODE}) trong {len(payloads)} lô")
    if dry_run:
        sample = payloads[0]
        print(f"  [dry-run] edition={sample['edition']}")
        print(f"  [dry-run] lô 1: {len(sample['chapters'])} chương ({sample['chapters'][0]['filename']} → {sample['chapters'][-1]['filename']})")
        return True

    sync_key = os.getenv('HACDAO_SYNC_KEY', '').strip()
    if not sync_key:
        print(f'❌ [{slug}] Thiếu biến môi trường HACDAO_SYNC_KEY.', file=sys.stderr)
        return False

    host = os.getenv('HACDAO_SYNC_HOST', DEFAULT_HOST)
    from tools.sync_budget import budget_from_env
    from tools.sync_transport import send_chunk

    budget = budget_from_env()
    conn = None
    try:
        for idx, payload in enumerate(payloads, 1):
            res, conn = send_chunk(
                conn,
                payload,
                host=host,
                sync_key=sync_key,
                budget=budget,
                path='/api/sync/edition',
            )
            if not res.get('success'):
                print(f"❌ [{slug}] Lô {idx}/{len(payloads)} thất bại: {res.get('error')}", file=sys.stderr)
                return False
            print(f"  [OK] Lô {idx}/{len(payloads)} ({len(payload['chapters'])} chương)")
        return True
    finally:
        if conn:
            conn.close()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Đẩy nguyên tác Tiếng Anh Project Gutenberg lên bản phụ ?ban=en')
    ap.add_argument('--slug', required=True, help='Slug truyện trong novels/')
    ap.add_argument('--from', dest='first', type=int, default=None, help='Chương bắt đầu')
    ap.add_argument('--to', dest='last', type=int, default=None, help='Chương kết thúc')
    ap.add_argument('--novels-dir', default=str(ROOT / 'novels'), help='Thư mục chứa novels/')
    ap.add_argument('--dry-run', action='store_true', help='Kiểm tra payload, không gọi mạng')
    args = ap.parse_args(argv)

    ok = publish_en_edition(
        args.slug,
        novels_dir=Path(args.novels_dir),
        first=args.first,
        last=args.last,
        dry_run=args.dry_run,
    )
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
