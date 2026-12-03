#!/usr/bin/env python3
"""
tools/split_genre_tags.py
-------------------------
Tách `novels.genre` thành thể loại chính + `novels.tags` (migration 020) theo
bảng trong tools/genre_taxonomy.py. Mặc định DRY-RUN: chỉ sinh SQL + báo cáo.

  # 1) Lấy trạng thái hiện tại (CHỈ ĐỌC, ~28,5k rows_read):
  npx wrangler d1 execute hacdao-db --remote --json \
      --command "SELECT slug,genre,status FROM novels" > out/genre_now.json
  # 2) Sinh SQL (không ghi gì):
  python tools/split_genre_tags.py --current-json out/genre_now.json --out-sql out/split_genre
  # 3) Ghi D1 (sau khi đã chạy migrations/020_novels_tags.sql --remote):
  set HACDAO_ALLOW_CLOUD_WRITES=true
  python tools/split_genre_tags.py --out-sql out/split_genre --apply --max-rows-per-run 60000

Mỗi UPDATE kèm `AND genre IS <giá trị cũ>` nên chạy lại an toàn; rollback_*.sql
trả genre về như cũ và xoá tags. KHÔNG đổi updated_at (không đẩy truyện lên
"Mới cập nhật"). Chuỗi lỗi cũ "Tiên Hiệp, Huyền Huyễn, Đô Thị" được giữ nguyên.
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.genre_taxonomy import classify, is_known_bad  # noqa: E402


def sql_str(value) -> str:
    """Giống tools/fix_epub_metadata.sql_str: nháy đơn nhân đôi, ';' → char(59)."""
    if value is None:
        return 'NULL'
    text = str(value).replace('\x00', '')
    parts = ["'" + p.replace("'", "''") + "'" for p in text.split(';')]
    return parts[0] if len(parts) == 1 else '(' + " || char(59) || ".join(parts) + ')'


def load_rows(path: Path) -> list[dict]:
    data = json.loads(path.read_text(encoding='utf-8-sig'))
    if isinstance(data, list) and data and isinstance(data[0], dict) and 'results' in data[0]:
        return data[0]['results']
    if isinstance(data, list):
        return data
    raise ValueError('Không đọc được JSON (cần output `wrangler d1 execute --json`)')


def decide(rows: list[dict]) -> list[dict]:
    out = []
    for r in rows:
        slug = str(r.get('slug') or '')
        old_genre = r.get('genre') or ''
        old_tags = r.get('tags') or ''
        if not slug or is_known_bad(old_genre):
            continue
        c = classify(old_genre, old_tags)
        to_completed = c['completed'] and (r.get('status') or '') != 'completed'
        if c['genre'] == old_genre and c['tags'] == old_tags and not to_completed:
            continue
        out.append({'slug': slug, 'old_genre': old_genre, 'old_tags': old_tags,
                    'old_status': r.get('status') or '', 'genre': c['genre'], 'tags': c['tags'],
                    'completed': to_completed})
    return out


def build_update(d: dict) -> str:
    sets = [f"genre = {sql_str(d['genre'])}", f"tags = {sql_str(d['tags'])}"]
    if d['completed']:
        sets.append("status = 'completed'")
    return (f"UPDATE novels SET {', '.join(sets)} WHERE slug = {sql_str(d['slug'])} "
            f"AND genre IS {sql_str(d['old_genre'])};")


def build_rollback(d: dict) -> str:
    sets = [f"genre = {sql_str(d['old_genre'])}", f"tags = {sql_str(d['old_tags'])}"]
    if d['completed']:
        sets.append(f"status = {sql_str(d['old_status'])}")
    return (f"UPDATE novels SET {', '.join(sets)} WHERE slug = {sql_str(d['slug'])} "
            f"AND genre IS {sql_str(d['genre'])};")


def write_batches(decisions: list[dict], out_dir: Path, batch_size: int) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in list(out_dir.glob('update_*.sql')) + list(out_dir.glob('rollback_*.sql')):
        old.unlink()
    n = 0
    for i in range(0, len(decisions), batch_size):
        n += 1
        part = decisions[i:i + batch_size]
        head = f'-- split_genre_tags lô {n}: {len(part)} câu UPDATE\n'
        (out_dir / f'update_{n:04d}.sql').write_text(
            head + '\n'.join(build_update(d) for d in part) + '\n', encoding='utf-8')
        (out_dir / f'rollback_{n:04d}.sql').write_text(
            head + '\n'.join(build_rollback(d) for d in part) + '\n', encoding='utf-8')
    with (out_dir / 'report.csv').open('w', encoding='utf-8-sig', newline='') as f:
        w = csv.writer(f)
        w.writerow(['slug', 'old_genre', 'genre', 'tags', 'completed'])
        for d in decisions:
            w.writerow([d['slug'], d['old_genre'], d['genre'], d['tags'], int(d['completed'])])
    return n


def summarize(rows: list[dict], decisions: list[dict]) -> str:
    g, t = Counter(), Counter()
    for d in decisions:
        g.update(x for x in d['genre'].split(', ') if x)
        t.update(x for x in d['tags'].split(', ') if x)
    lines = [
        f'📚 {len(rows):,} truyện; cần UPDATE {len(decisions):,}; '
        f'không còn thể loại chính {sum(1 for d in decisions if not d["genre"]):,}; '
        f'nâng status completed {sum(1 for d in decisions if d["completed"]):,}',
        '🏷️  Thể loại chính: ' + ', '.join(f'{k} {v:,}' for k, v in g.most_common()),
        f'🔖 {len(t)} tag, phổ biến: ' + ', '.join(f'{k} {v:,}' for k, v in t.most_common(20)),
    ]
    return '\n'.join(lines)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description='Tách genre → thể loại chính + tags (mặc định dry-run).')
    p.add_argument('--current-json', type=Path, help='Output wrangler SELECT slug,genre,status[,tags] FROM novels')
    p.add_argument('--out-sql', type=Path, required=True)
    p.add_argument('--batch-size', type=int, default=500)
    p.add_argument('--apply', action='store_true', help='Chạy update_*.sql trong --out-sql lên D1')
    p.add_argument('--rollback', action='store_true', help='Cùng --apply: chạy rollback_*.sql')
    p.add_argument('--max-rows-per-run', type=int, default=2500)
    p.add_argument('--state-file', type=Path)
    a = p.parse_args(argv)

    if a.apply:
        from tools.fix_epub_metadata import apply_batches
        state = a.state_file or (a.out_sql / 'state.json')
        res = apply_batches(a.out_sql, state, a.max_rows_per_run, rollback=a.rollback)
        print(f"✅ Đã chạy {len(res['applied'])} file (~{res['rows']:,} dòng ghi ước tính); "
              f"còn {len(res['remaining'])} file")
        for w in res.get('warnings') or []:
            print('⚠️ ', w)
        if res.get('stopped'):
            print('⏸️  Dừng:', res['stopped'])
            return 1
        return 0

    if not a.current_json:
        p.error('cần --current-json khi sinh SQL')
    rows = load_rows(a.current_json)
    decisions = decide(rows)
    n = write_batches(decisions, a.out_sql, a.batch_size)
    print(summarize(rows, decisions))
    print(f'💾 {n} file update_*.sql (+ rollback) tại {a.out_sql}')
    print('ℹ️  DRY-RUN: chưa ghi D1. Chạy migrations/020_novels_tags.sql --remote rồi --apply.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
