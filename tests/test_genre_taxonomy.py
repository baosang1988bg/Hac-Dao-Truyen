"""Test tools/genre_taxonomy.py + tools/split_genre_tags.py (thuần, không mạng)."""
import json

from tools.genre_taxonomy import ALL_MAIN_GENRES, BOOK_GENRES, MAIN_GENRES, classify, fold, is_known_bad
from tools import split_genre_tags as sgt


def test_fold():
    assert fold('  Đô  Thị ') == 'do thi'


def test_main_genres_and_tags_are_split():
    c = classify('Cao Võ Thế Giới, Cơ Trí, Góc Nhìn Nam, Hệ Thống, Đô Thị')
    assert c['genre'] == 'Huyền Huyễn, Đô Thị'
    assert c['tags'] == 'Cơ Trí, Góc Nhìn Nam, Hệ Thống'
    assert c['completed'] is False


def test_status_and_junk_removed():
    c = classify('Hoàn thành, Truyện convert, Đô Thị')
    assert c == {'genre': 'Đô Thị', 'tags': '', 'completed': True}
    assert classify('Không rõ') == {'genre': '', 'tags': '', 'completed': False}


def test_aliases_dedupe_and_order():
    c = classify('Đông Phương Huyền Huyễn, Huyền Huyễn, Xuyên Không, Xuyên Qua, Trùng Sinh, Trọng Sinh')
    assert c['genre'] == 'Huyền Huyễn'
    assert c['tags'] == 'Xuyên Qua, Trọng Sinh'


def test_max_three_genres():
    c = classify('Tiên Hiệp, Đô Thị, Võng Du, Lịch Sử, Khoa Huyễn')
    assert c['genre'] == 'Tiên Hiệp, Đô Thị, Võng Du'


def test_idempotent():
    first = classify('Cao Võ Thế Giới, Cơ Trí, Đô Thị, cultivation')
    again = classify(first['genre'], first['tags'])
    assert again == first


def test_every_main_genre_maps_to_itself():
    for g in ALL_MAIN_GENRES:
        assert classify(g)['genre'] == g


def test_book_genres_and_detective_separated_from_linh_di():
    assert 'Trinh Thám' in BOOK_GENRES
    assert classify('Trinh Thám, Văn Học')['genre'] == 'Trinh Thám, Văn Học'
    assert classify('detective, philosophy, self-help')['genre'] == 'Trinh Thám, Triết Học, Kỹ Năng'
    assert classify('Kinh Doanh, Tâm Lý, Khoa Học')['genre'] == 'Kinh Doanh, Tâm Lý, Khoa Học'
    assert classify('Cổ Tích, Văn Hóa')['genre'] == 'Cổ Tích, Văn Hóa'


def test_known_bad_untouched():
    assert is_known_bad('Tiên Hiệp, Huyền Huyễn, Đô Thị')
    rows = [{'slug': 'a', 'genre': 'Tiên Hiệp, Huyền Huyễn, Đô Thị', 'status': 'ongoing'}]
    assert sgt.decide(rows) == []


def test_decide_and_sql(tmp_path):
    rows = [
        {'slug': 'x', 'genre': "Hoàn thành, Đô Thị, Vô Sỉ", 'status': 'ongoing'},
        {'slug': 'y', 'genre': 'Đô Thị', 'status': 'ongoing'},  # đã sạch → bỏ qua
        {'slug': "o'k", 'genre': 'Huyền Ảo; Hệ Thống', 'status': 'completed'},
    ]
    ds = sgt.decide(rows)
    assert [d['slug'] for d in ds] == ['x', "o'k"]
    up = sgt.build_update(ds[0])
    assert "genre = 'Đô Thị'" in up and "tags = 'Vô Sỉ'" in up and "status = 'completed'" in up
    assert "AND genre IS 'Hoàn thành, Đô Thị, Vô Sỉ'" in up
    rb = sgt.build_rollback(ds[0])
    assert "status = 'ongoing'" in rb and "AND genre IS 'Đô Thị'" in rb
    assert "slug = 'o''k'" in sgt.build_update(ds[1])
    assert 'char(59)' in sgt.build_rollback(ds[1])
    n = sgt.write_batches(ds, tmp_path, 1)
    assert n == 2 and (tmp_path / 'update_0002.sql').exists() and (tmp_path / 'report.csv').exists()


def test_cli_dry_run(tmp_path, capsys):
    src = tmp_path / 'now.json'
    src.write_text(json.dumps([{'results': [{'slug': 'x', 'genre': 'Đô Thị, Hệ Thống', 'status': 'ongoing'}]}]),
                   encoding='utf-8')
    assert sgt.main(['--current-json', str(src), '--out-sql', str(tmp_path / 'o')]) == 0
    assert 'cần UPDATE 1' in capsys.readouterr().out
