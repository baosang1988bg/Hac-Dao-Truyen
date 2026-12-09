"""Unit test cho các nâng cấp của tools/epub_to_chapters.py:
- Filename chuẩn HacDaoTruyen ('Chương N - <tiêu đề>_VI.md') khớp publish_range._NUM_RE
- Chống trùng số chương & giữ thứ tự spine cho truyện nhiều Quyển
- Tách chương nội bộ khi 1 XHTML bị gộp nhiều chương
- Lọc watermark audiotruyenfull / mời đọc ở 3 đoạn đầu & cuối chương (không xóa nội dung giữa)
- QA Gate tự động (qa_extracted_chapters)
- Parse EPUB end-to-end với file EPUB chuẩn (zipfile)
"""
from __future__ import annotations

import re
import zipfile
from pathlib import Path

from tools import epub_to_chapters as etc
from tools import publish_range


def _build_minimal_epub(path: Path, *, title: str, author: str, docs: list[tuple[str, str, str]]) -> Path:
    """Tạo file EPUB tối giản hợp lệ gồm OPF, NCX và các file XHTML theo đúng thứ tự spine.

    docs: [(href, toc_title, body_html), ...]
    """
    manifest_items = [
        '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    ]
    spine_items = []
    nav_points = []
    for idx, (href, toc_title, _) in enumerate(docs, start=1):
        item_id = f'doc{idx}'
        manifest_items.append(f'<item id="{item_id}" href="{href}" media-type="application/xhtml+xml"/>')
        spine_items.append(f'<itemref idref="{item_id}"/>')
        nav_points.append(
            f'<navPoint id="np{idx}" playOrder="{idx}">'
            f'<navLabel><text>{toc_title}</text></navLabel>'
            f'<content src="{href}"/>'
            f'</navPoint>'
        )

    opf = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        f'<dc:title>{title}</dc:title>'
        f'<dc:creator>{author}</dc:creator>'
        '<dc:language>vi</dc:language>'
        '<dc:identifier id="uid">test-id-001</dc:identifier>'
        '</metadata>'
        f'<manifest>{"".join(manifest_items)}</manifest>'
        f'<spine toc="ncx">{"".join(spine_items)}</spine>'
        '</package>'
    )
    ncx = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
        f'<docTitle><text>{title}</text></docTitle>'
        f'<navMap>{"".join(nav_points)}</navMap>'
        '</ncx>'
    )
    container = (
        '<?xml version="1.0"?>'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>'
        '</container>'
    )

    with zipfile.ZipFile(path, 'w') as zf:
        zf.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
        zf.writestr('META-INF/container.xml', container)
        zf.writestr('OEBPS/content.opf', opf)
        zf.writestr('OEBPS/toc.ncx', ncx)
        for href, _, body_html in docs:
            xhtml = (
                '<?xml version="1.0" encoding="utf-8"?>'
                '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head>'
                f'<body>{body_html}</body></html>'
            )
            zf.writestr(f'OEBPS/{href}', xhtml)
    return path


def test_filename_matches_publish_range_regex():
    fn = etc._make_chapter_filename({'number': 12, 'title': 'Chương 12: Kiếm Khí Ngút Trời / Phá Đạo'})
    assert fn == 'Chương 12 - Kiếm Khí Ngút Trời Phá Đạo_VI.md'
    m = publish_range._NUM_RE.match(fn)
    assert m and int(m.group(1)) == 12
    assert len(fn) <= 240
    assert '/' not in fn and '\\' not in fn


def test_strip_chapter_watermarks_only_edges():
    paras = [
        'Nguồn: audiotruyenfull.org',
        'Người đăng; ღ ๖ۣۜSói ღ',
        'Bạn đang đọc truyện tại web truyện hay nhất.',
        'Đoạn mở đầu câu chuyện kể về kiếm khách bước ra từ núi sâu.',
        'Ở giữa chương có nhắc tới câu thoại "Bạn đang đọc sách gì thế?" của nhân vật.',
        'Đoạn kết chương đầy kịch tính giữa màn đêm.',
        'Chúc bạn đọc truyện vui vẻ!',
        'https://audiotruyenfull.org/kiem-lai',
    ]
    cleaned = etc.strip_chapter_watermarks(paras, max_edge=3)
    assert len(cleaned) == 3
    assert 'kiếm khách' in cleaned[0]
    assert 'Bạn đang đọc sách gì thế?' in cleaned[1]
    assert 'màn đêm' in cleaned[2]


def test_strip_chapter_watermarks_preserves_story_line_after_br():
    paras = [
        'Người đăng; ღ ๖ۣۜSói ღ  \nHạng Thiếu Long trở lại Biệt Quán, Đào Phương sớm đang đợi.',
        'Đoạn thân chương bình thường.\nChúc bạn đọc truyện vui vẻ!',
    ]
    cleaned = etc.strip_chapter_watermarks(paras, max_edge=3)
    assert cleaned == [
        'Hạng Thiếu Long trở lại Biệt Quán, Đào Phương sớm đang đợi.',
        'Đoạn thân chương bình thường.',
    ]


def test_retitle_does_not_duplicate_chuong_prefix():
    title = etc._retitle_for_sequential_number(1844, 'Chương « Di La phiên ngoại 6 » ý nghĩa', None)
    assert title == 'Chương 1844: « Di La phiên ngoại 6 » ý nghĩa'


def test_normalize_chapter_sequence_multi_volume_duplicate_numbers():
    raw = [
        {'raw_number': 1, 'title': 'Quyển 1 - Chương 1: Thanh Vân Môn', 'content': 'Nội dung quyển 1 chương 1 ' * 20},
        {'raw_number': 2, 'title': 'Quyển 1 - Chương 2: Luyện Khí', 'content': 'Nội dung quyển 1 chương 2 ' * 20},
        {'raw_number': 1, 'title': 'Quyển 2 - Chương 1: Hạ Sơn', 'content': 'Nội dung quyển 2 chương 1 ' * 20},
        {'raw_number': 2, 'title': 'Quyển 2 - Chương 2: Quỷ Vương Tông', 'content': 'Nội dung quyển 2 chương 2 ' * 20},
    ]
    chapters, stats = etc.normalize_chapter_sequence(raw)
    assert stats['numbering_mode'] == 'sequential_spine'
    assert stats['duplicate_raw_numbers'] == [1, 2]
    assert [c['number'] for c in chapters] == [1, 2, 3, 4]
    assert 'Quyển 2 - Chương 1: Hạ Sơn' in chapters[2]['title']
    assert chapters[2]['title'].startswith('Chương 3:')
    assert len({c['filename'] for c in chapters}) == 4
    for c in chapters:
        assert re.match(r'^Chương \d+\b', c['filename'])


def test_normalize_chapter_sequence_keeps_clean_original_numbers():
    raw = [
        {'raw_number': 1, 'title': 'Chương 1: Khởi Đầu', 'content': 'A ' * 120},
        {'raw_number': 2, 'title': 'Chương 2: Lên Đường', 'content': 'B ' * 120},
        {'raw_number': 3, 'title': 'Chương 3: Kiếm Ý', 'content': 'C ' * 120},
    ]
    chapters, stats = etc.normalize_chapter_sequence(raw)
    assert stats['numbering_mode'] == 'original'
    assert stats['duplicate_raw_numbers'] == []
    assert [c['number'] for c in chapters] == [1, 2, 3]


def test_normalize_chapter_sequence_keeps_original_with_trailing_extras():
    raw = [
        {'raw_number': 1, 'title': 'Chương 1: Khởi Đầu', 'content': 'A ' * 120},
        {'raw_number': 2, 'title': 'Chương 2: Kết Thúc', 'content': 'B ' * 120},
        {'raw_number': None, 'title': 'Phiên ngoại: Hậu Ký', 'content': 'C ' * 120},
        {'raw_number': None, 'title': 'Lời kết tác giả', 'content': 'D ' * 120},
    ]
    chapters, stats = etc.normalize_chapter_sequence(raw)
    assert stats['numbering_mode'] == 'original'
    assert [c['number'] for c in chapters] == [1, 2, 3, 4]
    assert chapters[2]['title'] == 'Chương 3: Phiên ngoại: Hậu Ký'


def test_qa_catches_unsplit_long_chapter_with_embedded_headings():
    chunk = 'Nội dung dài cho mỗi chương bị gộp trong cùng một file XHTML. ' * 450
    merged = '\n\n'.join([
        f'Chương 1: Mở đầu\n\n{chunk}',
        f'Chương 2: Tiếp theo\n\n{chunk}',
        f'Chương 3: Cao trào\n\n{chunk}',
    ])
    assert len(merged) > 80_000 and len(merged) < 250_000
    qa = etc.qa_extracted_chapters([
        {'number': 1, 'title': 'Chương 1', 'filename': 'Chương 1 - A_VI.md', 'content': merged},
    ])
    assert qa['ok'] is False
    assert qa['unsplit_chapters'] == [1]
    assert any('mốc tiêu đề chương chưa tách' in e for e in qa['errors'])


def test_split_merged_chapter_text_splits_large_xhtml():
    body = ('Đoạn văn miêu tả cảnh vật rất dài để vượt qua ngưỡng trung bình 300 ký tự. ' * 10).strip()
    merged = '\n\n'.join([
        f'# Chương 1: Mở Màn\n\n{body}',
        f'# Chương 2: Sóng Gió\n\n{body}',
        f'# Chương 3: Cao Trào\n\n{body}',
        f'# Chương 4: Hạ Màn\n\n{body}',
    ])
    parts = etc.split_merged_chapter_text(merged, 'Quyển 1', min_chars=500)
    assert len(parts) == 4
    assert [p['chap_num'] for p in parts] == [1, 2, 3, 4]
    assert 'Mở Màn' in parts[0]['title']


def test_split_merged_chapter_text_ignores_toc_list():
    toc_like = '\n\n'.join(f'Chương {i}: Tên chương ngắn' for i in range(1, 20))
    parts = etc.split_merged_chapter_text(toc_like, 'Mục lục', min_chars=10, force=True)
    assert len(parts) == 1


def test_qa_extracted_chapters_catches_errors_and_passes_clean():
    clean = [
        {'number': i, 'title': f'Chương {i}: Kiếm Đạo', 'filename': f'Chương {i} - Kiếm Đạo_VI.md',
         'content': 'Trần Bình An bước từng bước chậm rãi trên con đường đá xanh dẫn vào ngõ nhỏ. ' * 8}
        for i in range(1, 15)
    ]
    qa_ok = etc.qa_extracted_chapters(clean)
    assert qa_ok['ok'] is True
    assert qa_ok['errors'] == []
    assert qa_ok['total_chapters'] == 14

    # Lỗi trùng số chương + chương quá lớn (>250k)
    broken = [
        {'number': 1, 'title': 'Chương 1', 'filename': 'Chương 1 - A_VI.md', 'content': 'Nội dung tiếng Việt đủ dài ' * 20},
        {'number': 1, 'title': 'Chương 1', 'filename': 'Chương 1 - A_VI.md', 'content': 'x' * 260_000},
    ]
    qa_bad = etc.qa_extracted_chapters(broken)
    assert qa_bad['ok'] is False
    assert any('Trùng số chương' in e for e in qa_bad['errors'])
    assert any('quá lớn' in e for e in qa_bad['errors'])

    # Đại chương thật kiểu Phong Hỏa Hí Chư Hầu (130k ký tự) chỉ cảnh báo dài, không fail cứng
    big_real = [
        {'number': 1, 'title': 'Chương 1: Đại Chương', 'filename': 'Chương 1 - Đại Chương_VI.md',
         'content': 'Trần Bình An bước đi trên con đường dài. ' * 3500},
    ]
    qa_big = etc.qa_extracted_chapters(big_real)
    assert qa_big['ok'] is True
    assert qa_big['long_chapters'] == [1]
    assert qa_big['mega_chapters'] == []

    # Lỗi tỷ lệ chữ Hán sót cao (> 2%)
    cjk_heavy = [
        {'number': 1, 'title': 'Chương 1', 'filename': 'Chương 1 - A_VI.md', 'content': '天地玄黄宇宙洪荒' * 50},
    ]
    qa_cjk = etc.qa_extracted_chapters(cjk_heavy)
    assert qa_cjk['ok'] is False
    assert any('chữ Hán' in e for e in qa_cjk['errors'])


def test_parse_epub_end_to_end_multi_volume_and_watermarks(tmp_path: Path):
    para_a = 'Trương Tiểu Phàm đứng dưới mái hiên nhìn mưa rơi lất phất trên đỉnh Đại Trúc Phong. ' * 6
    para_b = 'Ánh kiếm xanh biếc lóe sáng giữa màn sương mù dày đặc trên đỉnh Thông Thiên Phong. ' * 6
    epub_path = _build_minimal_epub(
        tmp_path / 'tru-tien.epub',
        title='Tru Tiên - audiotruyenfull.org',
        author='Tiêu Đỉnh',
        docs=[
            ('info.xhtml', 'Giới thiệu', '<h1>Tru Tiên</h1><p>Giới thiệu truyện</p><p>Hành trình của Trương Tiểu Phàm.</p><p>Epub tạo bởi: audiotruyenfull.org</p>'),
            ('v1c1.xhtml', 'Quyển 1 - Chương 1: Thanh Vân', f'<h1>Quyển 1 - Chương 1: Thanh Vân</h1><p>Nguồn: audiotruyenfull.org</p><p>{para_a}</p><p>Chúc bạn đọc truyện vui vẻ!</p>'),
            ('v1c2.xhtml', 'Quyển 1 - Chương 2: Sư Huynh', f'<h1>Quyển 1 - Chương 2: Sư Huynh</h1><p>{para_b}</p>'),
            ('v2c1.xhtml', 'Quyển 2 - Chương 1: Thất Mạch Hội Võ', f'<h1>Quyển 2 - Chương 1: Thất Mạch Hội Võ</h1><p>{para_a}</p>'),
        ],
    )
    res = etc.parse_epub(str(epub_path))
    assert res['title'] == 'Tru Tiên'
    assert res['author'] == 'Tiêu Đỉnh'
    assert 'audiotruyenfull' not in res['synopsis'].lower()
    assert len(res['chapters']) == 3
    assert [c['number'] for c in res['chapters']] == [1, 2, 3]
    assert res['stats']['numbering_mode'] == 'sequential_spine'
    assert 'audiotruyenfull' not in res['chapters'][0]['content'].lower()
    assert 'chúc bạn đọc truyện vui vẻ' not in res['chapters'][0]['content'].lower()
    qa = etc.qa_extracted_chapters(res['chapters'], stats=res['stats'])
    assert qa['ok'] is True
