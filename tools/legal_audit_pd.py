#!/usr/bin/env python3
"""
tools/legal_audit_pd.py — Cổng kiểm toán Pháp lý & Bản quyền tự động cho kho sách
Phạm vi Công cộng (Public Domain) của HacDaoTruyen trước khi công bố lên production.

Kiểm tra cứng (fail-fast nếu vi phạm bất kỳ quy tắc nào):
  1. Luật SHTT Việt Nam (Điều 27 Khoản 2 điểm b — 50 năm sau năm tác giả/dịch giả mất):
     mọi mục trong tools/pd_sources.json phải có `author_death_year <= MAX_SAFE_DEATH_YEAR`
     (1975 cho năm 2026) và nếu có `translator_death_year` cũng phải <= 1975.
  2. Quyền nhân thân (Điều 19 Luật SHTT) & Ghi nguồn CC BY-SA 4.0:
     - `novels/<slug>/novel.json` phải khớp chính xác `title` (không có chữ Hán) và `author`
       với `tools/pd_sources.json`.
     - Trường `notes` phải có thông tin bản quyền/nguồn (`Phạm vi công cộng` hoặc `CC BY-SA`).
  3. Giấy phép Nhãn hiệu Project Gutenberg:
     - `publish_en_edition.EDITION_NAME` không được gắn chuỗi thương hiệu "Project Gutenberg".
     - Các file `raw_en/*.md` không được sót marker boilerplate của Project Gutenberg.

Ví dụ:
  python tools/legal_audit_pd.py
  python tools/legal_audit_pd.py --sources tools/pd_sources.json --novels-dir novels
"""
import argparse
import datetime
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_SOURCES = ROOT / 'tools' / 'pd_sources.json'
DEFAULT_NOVELS = ROOT / 'novels'
# Mốc an toàn theo Luật SHTT VN: năm hiện tại - 51 (trọn 50 năm sau năm mất)
MAX_SAFE_DEATH_YEAR = datetime.date.today().year - 51


def has_cjk(text: str) -> bool:
    return any('\u4e00' <= ch <= '\u9fff' for ch in str(text or ''))


def audit_pd_sources(
    sources_path: Path = DEFAULT_SOURCES,
    novels_dir: Path = DEFAULT_NOVELS,
    *,
    max_death_year: int = MAX_SAFE_DEATH_YEAR,
    check_files: bool = True,
) -> list[str]:
    """Trả về danh sách lỗi pháp lý (rỗng = đạt 100%)."""
    errors: list[str] = []
    data = json.loads(sources_path.read_text(encoding='utf-8'))

    # 1. Kiểm tra nhãn hiệu Project Gutenberg trong publish_en_edition.py
    from tools import publish_en_edition
    if 'gutenberg' in publish_en_edition.EDITION_NAME.lower():
        errors.append(f"publish_en_edition.EDITION_NAME chứa nhãn hiệu Gutenberg: {publish_en_edition.EDITION_NAME!r}")

    for bucket in ('wikisource', 'gutenberg'):
        for item in data.get(bucket) or []:
            slug = item.get('slug', '<unknown>')
            title = item.get('title', '')
            author = item.get('author', '')
            rights = item.get('rights', '')

            if not title.strip() or has_cjk(title):
                errors.append(f"[{slug}] Tiêu đề không hợp lệ hoặc chứa chữ Hán: {title!r}")
            if not author.strip():
                errors.append(f"[{slug}] Thiếu tên tác giả (Điều 19 Quyền nhân thân)")

            ady = item.get('author_death_year')
            if not isinstance(ady, int):
                errors.append(f"[{slug}] Thiếu trường số nguyên author_death_year")
            elif ady > max_death_year:
                errors.append(f"[{slug}] author_death_year={ady} > mốc an toàn {max_death_year} (chưa đủ 50 năm theo Luật SHTT VN)")

            if 'translator_death_year' in item:
                tdy = item['translator_death_year']
                if not isinstance(tdy, int) or tdy > max_death_year:
                    errors.append(f"[{slug}] translator_death_year={tdy!r} > mốc an toàn {max_death_year}")

            if 'phạm vi công cộng' not in rights.lower():
                errors.append(f"[{slug}] Thiếu tuyên bố 'Phạm vi công cộng' trong rights")
            if bucket == 'wikisource' and 'cc by-sa' not in rights.lower():
                errors.append(f"[{slug}] Nguồn Wikisource thiếu ghi nhận giấy phép CC BY-SA 4.0 trong rights")

            if not check_files:
                continue

            ndir = novels_dir / slug
            mp = ndir / 'novel.json'
            if mp.is_file():
                meta = json.loads(mp.read_text(encoding='utf-8'))
                if meta.get('title') != title:
                    errors.append(f"[{slug}] novel.json title lệch pd_sources ({meta.get('title')!r} != {title!r})")
                if meta.get('author') != author:
                    errors.append(f"[{slug}] novel.json author lệch pd_sources ({meta.get('author')!r} != {author!r})")
                notes = str(meta.get('notes') or '')
                if 'phạm vi công cộng' not in notes.lower():
                    errors.append(f"[{slug}] novel.json thiếu thông tin bản quyền trong notes")

            if bucket == 'gutenberg':
                rdir = ndir / 'raw_en'
                if rdir.is_dir():
                    for fp in rdir.glob('*.md'):
                        head = fp.read_text(encoding='utf-8')[:400]
                        if 'START OF THE PROJECT GUTENBERG' in head.upper() or 'END OF THE PROJECT GUTENBERG' in head.upper():
                            errors.append(f"[{slug}/{fp.name}] Còn sót boilerplate Project Gutenberg")

    return errors


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Kiểm toán pháp lý & bản quyền kho sách Phạm vi Công cộng')
    ap.add_argument('--sources', default=str(DEFAULT_SOURCES), help='Đường dẫn tools/pd_sources.json')
    ap.add_argument('--novels-dir', default=str(DEFAULT_NOVELS), help='Thư mục novels/')
    ap.add_argument('--max-death-year', type=int, default=MAX_SAFE_DEATH_YEAR, help='Mốc năm mất tối đa an toàn (mặc định năm nay - 51)')
    args = ap.parse_args(argv)

    data = json.loads(Path(args.sources).read_text(encoding='utf-8'))
    ws_n = len(data.get('wikisource') or [])
    gb_n = len(data.get('gutenberg') or [])
    errors = audit_pd_sources(
        Path(args.sources),
        Path(args.novels_dir),
        max_death_year=args.max_death_year,
    )
    if errors:
        print(f'❌ KIỂM TOÁN PHÁP LÝ THẤT BẠI ({len(errors)} lỗi):', file=sys.stderr)
        for e in errors:
            print(f'  • {e}', file=sys.stderr)
        return 1

    print(f'✅ KIỂM TOÁN PHÁP LÝ ĐẠT 100%: {ws_n} bộ Wikisource + {gb_n} bộ Gutenberg (mốc năm mất ≤ {args.max_death_year}, đúng tác giả/dịch giả, chuẩn CC BY-SA 4.0 & nhãn hiệu).')
    return 0


if __name__ == '__main__':
    sys.exit(main())
