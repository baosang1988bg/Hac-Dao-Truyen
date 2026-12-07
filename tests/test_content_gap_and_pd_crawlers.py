"""Unit tests for tools/catalog_gap.py, tools/crawl_wikisource.py,
tools/crawl_gutenberg.py, and tools/pd_sources.json schema integrity."""
import json
from pathlib import Path
from unittest.mock import patch

import pytest

from tools import catalog_gap, crawl_gutenberg, crawl_wikisource

ROOT = Path(__file__).resolve().parent.parent
PD_SOURCES = ROOT / 'tools' / 'pd_sources.json'


# ── pd_sources.json schema integrity ──────────────────────────────────────────

def test_pd_sources_schema_and_vietnamese_titles():
    data = json.loads(PD_SOURCES.read_text(encoding='utf-8'))
    assert data.get('version') == 1
    seen_slugs = set()

    for bucket in ('epub_extract_priority', 'wikisource', 'gutenberg'):
        items = data.get(bucket)
        assert isinstance(items, list) and len(items) > 0, f'{bucket} must be non-empty'
        for item in items:
            slug = item.get('slug', '')
            title = item.get('title', '')
            assert slug and slug == slug.lower() and ' ' not in slug
            assert slug not in seen_slugs, f'Duplicate slug: {slug}'
            seen_slugs.add(slug)
            assert title.strip(), f'Missing title for {slug}'
            # Quy tắc AGENTS.md: title không bao giờ là chữ Hán
            assert not any('\u4e00' <= ch <= '\u9fff' for ch in title), f'CJK in title: {title}'

    for item in data['wikisource']:
        assert item.get('wikisource_page')
        assert item.get('rights')

    for item in data['gutenberg']:
        assert isinstance(item.get('gutenberg_id'), int) and item['gutenberg_id'] > 0
        assert item.get('rights')


# ── catalog_gap.py ────────────────────────────────────────────────────────────

def test_fold_text_vietnamese():
    assert catalog_gap.fold_text('Đông Chu Liệt Quốc') == 'dong chu liet quoc'
    assert catalog_gap.fold_text('Tắt Đèn — Ngô Tất Tố!') == 'tat den ngo tat to'
    assert catalog_gap.fold_text('  Việt Nam Sử Lược  ') == 'viet nam su luoc'


def test_analyze_gap_classifies_and_deduplicates():
    hd_novels = [
        {'slug': 'dau-pha', 'title': 'Đấu Phá Thương Khung', 'chapter_count': 1648, 'has_epub': 1},
        {'slug': 'kiem-lai', 'title': 'Kiếm Lai', 'chapter_count': 0, 'has_epub': 1},
        {'slug': 'muc-than-ky', 'title': 'Mục Thần Ký', 'chapter_count': 0, 'has_epub': 1},
    ]
    targets = [
        {'slug': 'dau-pha', 'title': 'Đấu Phá Thương Khung', '_bucket': 'x'},
        {'slug': 'dau-pha', 'title': 'Đấu Phá Thương Khung', '_bucket': 'x'},  # duplicate
        {'slug': 'alt-slug', 'title': 'Kiếm Lai', '_bucket': 'epub_extract_priority'},  # match by folded title
        {'slug': 'muc-than-ky', 'title': 'Mục Thần Ký', '_bucket': 'epub_extract_priority'},
        {'slug': 'tat-den', 'title': 'Tắt Đèn', 'author': 'Ngô Tất Tố', '_bucket': 'wikisource', 'wikisource_page': 'Tắt đèn'},
    ]
    report = catalog_gap.analyze_gap(targets, hd_novels)
    assert report['hd_total'] == 3
    assert report['target_total'] == 4
    assert [x['hd_slug'] for x in report['already_online']] == ['dau-pha']
    assert sorted(x['hd_slug'] for x in report['epub_only']) == ['kiem-lai', 'muc-than-ky']
    assert [x['slug'] for x in report['missing']] == ['tat-den']


def test_load_targets_supports_pd_sources_and_csv(tmp_path):
    pd_targets = catalog_gap.load_targets(str(PD_SOURCES))
    assert len(pd_targets) >= 25
    assert any(t['_bucket'] == 'wikisource' for t in pd_targets)
    assert any(t['_bucket'] == 'gutenberg' for t in pd_targets)

    csv_file = tmp_path / 'targets.csv'
    csv_file.write_text('slug,title,author\ntat-den,Tắt Đèn,Ngô Tất Tố\n', encoding='utf-8')
    csv_targets = catalog_gap.load_targets(str(csv_file))
    assert csv_targets == [{'slug': 'tat-den', 'title': 'Tắt Đèn', 'author': 'Ngô Tất Tố'}]


def test_load_hacdao_catalog_from_local_snapshot(tmp_path):
    snap = tmp_path / 'index.json'
    snap.write_text(json.dumps({
        'fields': ['slug', 'title', 'original_title', 'author', 'chapter_count', 'has_epub', 'views'],
        'rows': [
            ['kiem-lai', 'Kiếm Lai', '剑来', 'Phong Hỏa', 0, 1, 1200],
            ['', 'Skip Empty Slug', '', '', 0, 0, 0],
        ],
    }), encoding='utf-8')
    novels = catalog_gap.load_hacdao_catalog(catalog_file=str(snap))
    assert len(novels) == 1
    assert novels[0]['slug'] == 'kiem-lai'
    assert novels[0]['has_epub'] == 1
    assert novels[0]['_folded'] == 'kiem lai'


# ── crawl_wikisource.py ───────────────────────────────────────────────────────

def test_natural_chapter_sort_key_handles_roman_and_arabic():
    pages = [
        'Tắt đèn/Chương X',
        'Tắt đèn/Chương II',
        'Tắt đèn/Chương IX',
        'Tắt đèn/Chương I',
        'Tắt đèn/Chương IV',
        'Tắt đèn/Chương 12',
        'Tắt đèn/Chương 3',
    ]
    ordered = sorted(pages, key=crawl_wikisource.natural_chapter_sort_key)
    assert ordered == [
        'Tắt đèn/Chương I',
        'Tắt đèn/Chương II',
        'Tắt đèn/Chương 3',
        'Tắt đèn/Chương IV',
        'Tắt đèn/Chương IX',
        'Tắt đèn/Chương X',
        'Tắt đèn/Chương 12',
    ]


def test_extract_toc_links_preserves_order_and_skips_chrome():
    html = """
    <div class="headertemplate"><a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/SkipMe">Header</a></div>
    <ul>
      <li><a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/Ch%C6%B0%C6%A1ng_I">Chương I</a></li>
      <li><a class="new" href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/Ch%C6%B0%C6%A1ng_Redlink">Missing</a></li>
      <li><a href="/wiki/Th%E1%BB%83_lo%E1%BA%A1i:V%C4%83n_h%E1%BB%8Dc">Category</a></li>
      <li><a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/Ch%C6%B0%C6%A1ng_II#top">Chương II</a></li>
      <li><a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/Ch%C6%B0%C6%A1ng_I">Duplicate</a></li>
    </ul>
    <div class="navbox"><a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/NavSkip">Nav</a></div>
    """
    links = crawl_wikisource.extract_toc_links(html, 'Tắt đèn')
    assert links == [
        {'page': 'Tắt đèn/Chương I', 'label': 'Chương I'},
        {'page': 'Tắt đèn/Chương II', 'label': 'Chương II'},
    ]


def test_wikisource_html_to_markdown_cleans_chrome_and_keeps_poem_and_tables():
    html = """
    <div class="ws-noexport">Bỏ qua phần này</div>
    <div class="headertemplate">Header rác</div>
    <span class="mw-editsection">[sửa]</span>
    <table><tr><td>Yến vườn đào, anh hùng kết nghĩa</td><td>Chém khăn vàng, hào kiệt lập công</td></tr></table>
    <p>Đoạn mở đầu có <b>in đậm</b> và <i>in nghiêng</i><sup class="reference">[1]</sup>.</p>
    <div class="poem">Trăm năm trong cõi người ta,<br/>Chữ tài chữ mệnh khéo là ghét nhau.</div>
    <div class="catlinks">Thể loại: Test</div>
    """
    md = crawl_wikisource.wikisource_html_to_markdown(html)
    assert 'Bỏ qua phần này' not in md
    assert 'Header rác' not in md
    assert '[sửa]' not in md
    assert '[1]' not in md
    assert 'Thể loại' not in md
    assert 'Yến vườn đào, anh hùng kết nghĩa\nChém khăn vàng, hào kiệt lập công' in md
    assert 'Đoạn mở đầu có **in đậm** và *in nghiêng*.' in md
    assert 'Trăm năm trong cõi người ta,\nChữ tài chữ mệnh khéo là ghét nhau.' in md


def test_crawl_wikisource_one_work_and_resume(tmp_path):
    class FakeClient:
        def __init__(self):
            self.parsed = []

        def parse_html(self, page_title):
            self.parsed.append(page_title)
            if page_title == 'Tắt đèn':
                return (
                    '<a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/I">I</a>'
                    '<a href="/wiki/T%E1%BA%AFt_%C4%91%C3%A8n/II">II</a>'
                )
            return f'<p>Nội dung sạch của trang {page_title} đủ dài để làm mô tả tóm tắt tác phẩm.</p>'

        def list_subpages(self, root_page):
            return []

    spec = {
        'slug': 'tat-den',
        'title': 'Tắt Đèn',
        'author': 'Ngô Tất Tố',
        'genre': 'Văn Học',
        'wikisource_page': 'Tắt đèn',
        'mode': 'toc',
        'rights': 'Phạm vi công cộng — Ngô Tất Tố.',
    }
    client = FakeClient()
    res1 = crawl_wikisource.crawl_one_work(spec, client, tmp_path, resume=True, build_epub=False)
    assert res1['chapters'] == 2
    assert res1['written'] == 2
    assert res1['skipped'] == 0

    novel_meta = json.loads((tmp_path / 'tat-den' / 'novel.json').read_text(encoding='utf-8'))
    assert novel_meta['title'] == 'Tắt Đèn'
    assert novel_meta['total_chapters'] == 2
    assert novel_meta['last_chapter_number'] == 2
    assert 'Phạm vi công cộng' in novel_meta['notes']

    catalog = json.loads((tmp_path / 'tat-den' / 'catalog.json').read_text(encoding='utf-8'))
    assert [c['number'] for c in catalog] == [1, 2]
    assert [c['filename'] for c in catalog] == ['Chương 1 - Phần 1_VI.md', 'Chương 2 - Phần 2_VI.md']
    ch1 = (tmp_path / 'tat-den' / 'translated' / 'Chương 1 - Phần 1_VI.md').read_text(encoding='utf-8')
    assert ch1.startswith('# Chương 1\n')

    # Xác minh tương thích 100% với publish_range.py và migrate_to_cloudflare.py
    from migrate_to_cloudflare import get_chapter_number, get_title
    from tools import publish_range
    for c in catalog:
        fp = tmp_path / 'tat-den' / 'translated' / c['filename']
        m = publish_range._NUM_RE.match(fp.name)
        assert m and int(m.group(1)) == c['number']
        assert get_chapter_number(get_title(fp), fp.name) == c['number']

    # Chạy lại với resume=True: không gọi parse_html lại cho các chương đã tồn tại
    client2 = FakeClient()
    res2 = crawl_wikisource.crawl_one_work(spec, client2, tmp_path, resume=True, build_epub=False)
    assert res2['written'] == 0
    assert res2['skipped'] == 2
    assert client2.parsed == ['Tắt đèn']


def test_discover_chapters_toc_recursive_flattens_and_caches():
    pages = {
        'Sách/Quyển I': '<a href="/wiki/S%C3%A1ch/Quy%E1%BB%83n_I/Ch%C6%B0%C6%A1ng_1">Mở đầu</a>',
        'Sách/Quyển I/Chương 1': '<p>Nội dung chương 1</p>',
        'Sách/Quyển II': '<a href="/wiki/S%C3%A1ch/Quy%E1%BB%83n_II/Ch%C6%B0%C6%A1ng_2">Tiếp theo</a>',
        'Sách/Quyển II/Chương 2': '<p>Nội dung chương 2</p>',
    }
    calls = []

    class FakeClient:
        def parse_html(self, title):
            calls.append(title)
            return pages[title]

        def list_subpages(self, root_page):
            return []

    cache = {}
    items = crawl_wikisource.discover_chapters(
        FakeClient(),
        'Sách',
        mode='toc_recursive',
        toc_roots=['Sách/Quyển I', 'Sách/Quyển II'],
        html_cache=cache,
    )
    assert [i['page'] for i in items] == ['Sách/Quyển I/Chương 1', 'Sách/Quyển II/Chương 2']
    assert 'Sách/Quyển I/Chương 1' in cache
    assert len(calls) == 4


def test_clean_chapter_title_and_filename_always_parseable():
    from migrate_to_cloudflare import get_chapter_number
    from tools import publish_range
    for num, raw in [(1, 'HỒI THỨ NHẤT'), (2, 'II'), (3, 'Chương 3: Lão Hạc'), (4, 'A/B: C*D? E')]:
        t = crawl_wikisource.clean_chapter_title(raw, num)
        fn = crawl_wikisource.make_chapter_filename(num, t)
        assert publish_range._NUM_RE.match(fn), f'Bad filename: {fn}'
        assert int(publish_range._NUM_RE.match(fn).group(1)) == num
        assert get_chapter_number(t, fn) == num
        assert '/' not in fn and ':' not in fn and '*' not in fn and '?' not in fn


# ── crawl_gutenberg.py ────────────────────────────────────────────────────────

def test_strip_gutenberg_boilerplate():
    raw = (
        'Header info\n'
        '*** START OF THE PROJECT GUTENBERG EBOOK TEST ***\n\n'
        'Actual book body.\n\n'
        '*** END OF THE PROJECT GUTENBERG EBOOK TEST ***\n'
        'Footer license\n'
    )
    assert crawl_gutenberg.strip_gutenberg_boilerplate(raw) == 'Actual book body.'


def test_split_gutenberg_chapters_roman_does_not_match_prose():
    body = (
        'Contents\n\n'
        '   I.   A Scandal in Bohemia\n'
        '   II.  The Red-Headed League\n\n'
        'I. A SCANDAL IN BOHEMIA\n\n'
        'I.\n\n'
        'To Sherlock Holmes she is always _the_ woman. ' + ('Watson observes carefully. ' * 25) + '\n\n'
        'II. THE RED-HEADED LEAGUE\n\n'
        'I had called upon my friend Mr. Sherlock Holmes. ' + ('Red hair mystery unfolds. ' * 25) + '\n'
    )
    chapters = crawl_gutenberg.split_gutenberg_chapters(body)
    assert len(chapters) == 2
    assert chapters[0]['title'] == 'I. A SCANDAL IN BOHEMIA'
    assert 'To Sherlock Holmes she is always _the_ woman.' in chapters[0]['content']
    assert chapters[1]['title'] == 'II. THE RED-HEADED LEAGUE'


def test_split_gutenberg_chapters_merges_subtitle_line():
    body = (
        'Contents\n\n'
        ' Chapter 1 Mr. Sherlock Holmes\n'
        ' Chapter 2 The Curse\n\n'
        'Chapter 1.\n'
        'Mr. Sherlock Holmes\n\n'
        + ('Breakfast table stick deduction. ' * 25) + '\n\n'
        'Chapter 2.\n'
        'The Curse of the Baskervilles\n\n'
        + ('An old manuscript from 1742. ' * 25) + '\n'
    )
    chapters = crawl_gutenberg.split_gutenberg_chapters(body)
    assert len(chapters) == 2
    assert chapters[0]['title'] == 'Chapter 1. Mr. Sherlock Holmes'
    assert chapters[1]['title'] == 'Chapter 2. The Curse of the Baskervilles'


def test_split_gutenberg_chapters_allcaps_anthology_fallback():
    body = (
        'CONTENTS:\n\n'
        '  THE GOLDEN BIRD\n'
        '  HANS IN LUCK\n\n'
        'THE GOLDEN BIRD\n\n'
        + ('A certain king had a beautiful garden with golden apples. ' * 25) + '\n\n'
        'HANS IN LUCK\n\n'
        + ('Hans had served his master for seven years and went home. ' * 25) + '\n'
    )
    chapters = crawl_gutenberg.split_gutenberg_chapters(body)
    assert [c['title'] for c in chapters] == ['THE GOLDEN BIRD', 'HANS IN LUCK']


def test_crawl_gutenberg_work_writes_standard_layout(tmp_path):
    sample_book = (
        '*** START OF THE PROJECT GUTENBERG EBOOK DEMO ***\n\n'
        'CHAPTER I\n\n'
        + ('First chapter narrative text here. ' * 25) + '\n\n'
        'CHAPTER II\n\n'
        + ('Second chapter narrative text here. ' * 25) + '\n\n'
        '*** END OF THE PROJECT GUTENBERG EBOOK DEMO ***\n'
    )
    spec = {
        'slug': 'demo-book',
        'title': 'Sách Mẫu',
        'original_title': 'Demo Book',
        'author': 'Author A',
        'gutenberg_id': 9999,
        'rights': 'Phạm vi công cộng.',
    }
    with patch.object(crawl_gutenberg, 'download_gutenberg_text', return_value=(sample_book, 'https://www.gutenberg.org/cache/epub/9999/pg9999.txt')):
        res = crawl_gutenberg.crawl_gutenberg_work(spec, tmp_path)

    assert res == {'slug': 'demo-book', 'chapters': 2, 'written': 2}
    meta = json.loads((tmp_path / 'demo-book' / 'novel.json').read_text(encoding='utf-8'))
    assert meta['title'] == 'Sách Mẫu'
    assert meta['original_title'] == 'Demo Book'
    assert meta['total_chapters'] == 2
    assert meta['last_chapter_number'] == 0
    catalog = json.loads((tmp_path / 'demo-book' / 'catalog.json').read_text(encoding='utf-8'))
    assert [c['number'] for c in catalog] == [1, 2]
    assert (tmp_path / 'demo-book' / 'raw_en' / '0001_EN.md').exists()


# ── Hướng C: discover_wikisource_categories, category_anthology, translate_gutenberg, publish_en_edition ──

def test_pd_sources_genres_align_with_taxonomy():
    from tools.genre_taxonomy import ALL_MAIN_GENRES, classify
    data = json.loads(PD_SOURCES.read_text(encoding='utf-8'))
    assert len(data['wikisource']) >= 45
    assert len(data['gutenberg']) >= 28
    allowed = set(ALL_MAIN_GENRES)
    for bucket in ('wikisource', 'gutenberg'):
        for item in data[bucket]:
            classified = classify(item.get('genre', ''))['genre']
            assert classified, f"Genre not mapped in taxonomy for {item['slug']}: {item.get('genre')}"
            for g in [x.strip() for x in classified.split(',') if x.strip()]:
                assert g in allowed


def test_discover_wikisource_categories_filters_law_and_merges_idempotently(tmp_path):
    from tools import discover_wikisource_categories as dwc

    assert dwc.is_noise_page('Luật Dân sự 2015')
    assert dwc.is_noise_page('Nghị định 100/2019')
    assert dwc.is_noise_page('Tắt đèn/I')
    assert not dwc.is_noise_page('Ngọn cỏ gió đùa')
    assert dwc.slugify_vi('Hà Nội Băm Sáu Phố Phường') == 'ha-noi-bam-sau-pho-phuong'
    assert dwc.extract_author_from_categories(['Thể loại:Tác phẩm của Hồ Biểu Chánh']) == 'Hồ Biểu Chánh'

    class FakeClient:
        def list_category_pages(self, cat, limit=100):
            return ['Luật Đất đai', 'Con nhà giàu', 'Trang định hướng']

        def _get(self, params):
            return {
                'query': {
                    'pages': {
                        '1': {'title': 'Con nhà giàu', 'categories': [{'title': 'Thể loại:Tác phẩm của Hồ Biểu Chánh'}]},
                        '2': {'title': 'Trang định hướng', 'categories': [{'title': 'Thể loại:Trang định hướng'}]},
                    }
                }
            }

        def list_subpages(self, title, limit=50):
            return [f'{title}/Chương {i}' for i in range(1, 6)] if title == 'Con nhà giàu' else []

    cands = dwc.inspect_candidates(FakeClient(), [('Thể loại:Tiểu thuyết', 'Văn Học')], min_subpages=3)
    assert len(cands) == 1
    assert cands[0]['slug'] == 'con-nha-giau'
    assert cands[0]['author'] == 'Hồ Biểu Chánh'

    src_file = tmp_path / 'pd_sources.json'
    src_file.write_text(json.dumps({'version': 1, 'wikisource': [], 'gutenberg': [], 'epub_extract_priority': []}), encoding='utf-8')
    added1, total1 = dwc.merge_candidates_into_sources(src_file, cands)
    added2, total2 = dwc.merge_candidates_into_sources(src_file, cands)
    assert (added1, total1) == (1, 1)
    assert (added2, total2) == (0, 1)


def test_crawl_wikisource_category_anthology_and_cjk_guard(tmp_path):
    assert crawl_wikisource.cjk_char_ratio('Tiếng Việt hoàn toàn sạch') == 0.0
    assert crawl_wikisource.cjk_char_ratio('天地風塵紅顏多屯') == 1.0

    class FakeClient:
        def list_category_pages(self, cat, limit=200):
            return ['Ăn khế trả vàng', 'Hồ Ba Bể', 'Bản Hán văn thuần', 'Chí Phèo']

        def parse_html(self, title):
            if title == 'Bản Hán văn thuần':
                return '<p>' + ('天地風塵紅顏多屯悠悠彼蒼兮誰造因' * 10) + '</p>'
            return f'<p>Ngày xửa ngày xưa có câu chuyện dân gian rất hay mang tên {title} được lưu truyền lâu đời.</p>'

        def list_subpages(self, root_page):
            return []

    spec = {
        'slug': 'co-tich-test',
        'title': 'Kho Tàng Cổ Tích',
        'author': 'Dân Gian',
        'genre': 'Cổ Tích',
        'wikisource_page': 'Thể loại:Cổ tích Việt Nam',
        'mode': 'category_anthology',
        'exclude_pages': ['Chí Phèo'],
        'rights': 'Phạm vi công cộng.',
    }
    res = crawl_wikisource.crawl_one_work(spec, FakeClient(), tmp_path, resume=False, build_epub=False)
    assert res['chapters'] == 2
    assert res['written'] == 2
    cat = json.loads((tmp_path / 'co-tich-test' / 'catalog.json').read_text(encoding='utf-8'))
    assert [c['number'] for c in cat] == [1, 2]
    assert all('Bản Hán văn thuần' not in c['original_title'] for c in cat)


def test_translate_gutenberg_chunking_mock_and_resume(tmp_path):
    from migrate_to_cloudflare import get_chapter_number, get_title
    from tools import publish_range, translate_gutenberg as tg

    # Test chunking long chapters along paragraph boundaries
    long_body = '\n\n'.join(f'Paragraph {i}: ' + ('English prose sentence. ' * 20) for i in range(12))
    chunks = tg.split_long_chapter(long_body, max_chars=1500)
    assert len(chunks) >= 3
    assert all(len(c) <= 1500 for c in chunks)

    # Set up mock Gutenberg work in tmp_path
    ndir = tmp_path / 'demo-en'
    rdir = ndir / 'raw_en'
    rdir.mkdir(parents=True)
    (ndir / 'novel.json').write_text(json.dumps({
        'slug': 'demo-en',
        'title': 'Quân Vương',
        'original_title': 'The Prince',
        'author': 'Machiavelli',
        'genre': 'Triết Học, Kỹ Năng',
        'notes': 'Phạm vi công cộng — Project Gutenberg (#1232).',
        'total_chapters': 2,
        'last_chapter_number': 0,
    }), encoding='utf-8')
    (rdir / '0001_EN.md').write_text('# CHAPTER I. HOW MANY KINDS OF PRINCIPALITIES THERE ARE\n\n' + long_body, encoding='utf-8')
    (rdir / '0002_EN.md').write_text('# CHAPTER II. HEREDITARY PRINCIPALITIES\n\nShort chapter content in English.', encoding='utf-8')

    calls = []

    def fake_call(prompt):
        calls.append(prompt)
        if 'Phần 1/' in prompt or 'Phần ' not in prompt:
            if 'CHAPTER I.' in prompt:
                return '# Chương 1: Các loại hình quân chủ\n\nBản dịch tiếng Việt phần mở đầu chương một rất mạch lạc và tự nhiên.'
            return '# Chương 2: Các quốc gia thế tập\n\nBản dịch tiếng Việt chương hai hoàn chỉnh và rõ ràng.'
        return 'Đoạn tiếp theo của bản dịch tiếng Việt liền mạch.'

    res1 = tg.translate_gutenberg_work('demo-en', novels_dir=tmp_path, chunk_chars=1500, call_fn=fake_call)
    assert res1['translated'] == 2
    assert res1['skipped'] == 0
    assert len(calls) == len(chunks) + 1

    # Xác minh tên file & số chương tương thích 100% publish_range & migrate_to_cloudflare
    vi_files = sorted((ndir / 'translated').glob('*.md'))
    assert len(vi_files) == 2
    for fp in vi_files:
        m = publish_range._NUM_RE.match(fp.name)
        assert m, f'Filename incompatible with publish_range: {fp.name}'
        assert get_chapter_number(get_title(fp), fp.name) == int(m.group(1))

    meta = json.loads((ndir / 'novel.json').read_text(encoding='utf-8'))
    assert meta['last_chapter_number'] == 2
    assert meta['synopsis']

    # Resume không gọi LLM lại
    calls.clear()
    res2 = tg.translate_gutenberg_work('demo-en', novels_dir=tmp_path, chunk_chars=1500, resume=True, call_fn=fake_call)
    assert res2['translated'] == 0
    assert res2['skipped'] == 2
    assert calls == []


def test_publish_en_edition_builds_valid_payloads(tmp_path):
    from tools import publish_en_edition as pee

    ndir = tmp_path / 'demo-en'
    rdir = ndir / 'raw_en'
    rdir.mkdir(parents=True)
    for i in range(1, 28):
        (rdir / f'{i:04d}_EN.md').write_text(f'# Chapter {i}\n\nEnglish text {i}.', encoding='utf-8')
    meta = {
        'slug': 'demo-en',
        'author': 'Arthur Conan Doyle',
        'notes': 'Phạm vi công cộng — Project Gutenberg (#1661).',
    }
    (ndir / 'novel.json').write_text(json.dumps(meta), encoding='utf-8')

    chapters = pee.load_en_chapters(ndir)
    assert len(chapters) == 27
    payloads = pee.build_edition_payloads('demo-en', meta, chapters)
    assert len(payloads) == 2
    assert len(payloads[0]['chapters']) == 25
    assert len(payloads[1]['chapters']) == 2
    assert payloads[0]['edition']['code'] == 'en'
    assert payloads[0]['edition']['kind'] == 'human'
    assert 'gutenberg' not in payloads[0]['edition']['name'].lower()
    assert 'Project Gutenberg' in payloads[0]['edition']['license_note']
    assert pee.publish_en_edition('demo-en', novels_dir=tmp_path, dry_run=True) is True

    with pytest.raises(ValueError):
        pee.build_edition_payloads('demo-en', {'slug': 'demo-en', 'notes': ''}, chapters)


def test_legal_audit_pd_passes_live_registry_and_blocks_violations(tmp_path):
    from tools import legal_audit_pd as lap

    # Toàn bộ 48 bộ Wikisource + 30 bộ Gutenberg thật phải đạt 100%
    assert lap.audit_pd_sources(PD_SOURCES, ROOT / 'novels', max_death_year=1975) == []

    # Chặn tác giả/dịch giả mất sau mốc 1975 (chưa đủ 50 năm theo Điều 27 Luật SHTT VN)
    bad = tmp_path / 'bad.json'
    bad.write_text(json.dumps({
        'wikisource': [{
            'slug': 'modern-book',
            'title': 'Sách Hiện Đại',
            'author': 'Tác Giả Hiện Đại',
            'author_death_year': 2005,
            'rights': 'Phạm vi công cộng — CC BY-SA 4.0',
        }],
        'gutenberg': [{
            'slug': 'bad-trans',
            'title': 'Bản Dịch Mới',
            'author': 'Old Author',
            'author_death_year': 1900,
            'translator_death_year': 1995,
            'rights': 'Phạm vi công cộng.',
        }],
    }), encoding='utf-8')
    errs = lap.audit_pd_sources(bad, tmp_path, max_death_year=1975, check_files=False)
    assert any('author_death_year=2005' in e for e in errs)
    assert any('translator_death_year=1995' in e for e in errs)


def test_translate_gutenberg_free_only_blocks_deepseek():
    from tools import translate_gutenberg as tg

    chain = tg.resolve_provider_chain('auto', ['gemini', 'deepseek'], free_only=True)
    assert 'deepseek' not in chain
    assert chain == ['gemini', 'groq', 'ollama']

    blocked = tg.resolve_provider_chain('deepseek', ['deepseek'], free_only=True)
    assert blocked == []

    allowed = tg.resolve_provider_chain('deepseek', ['deepseek'], free_only=False)
    assert allowed == ['deepseek']
    assert len(tg.STARTER_BATCH_SLUGS) == 5


def test_pd_workflows_enforce_free_tier_and_legal_audit():
    wf_dir = ROOT / '.github' / 'workflows'
    tr_wf = (wf_dir / 'translate_gutenberg_free.yml').read_text(encoding='utf-8')
    pub_wf = (wf_dir / 'publish_pd_books.yml').read_text(encoding='utf-8')

    # Tuyệt đối không truyền DEEPSEEK_API_KEY vào workflow dịch 0đ (chỉ xét dòng không phải comment)
    non_comment_tr = '\n'.join(ln for ln in tr_wf.splitlines() if not ln.lstrip().startswith('#'))
    assert 'DEEPSEEK_API_KEY' not in non_comment_tr
    assert 'secrets.DEEPSEEK_API_KEY' not in tr_wf
    assert 'legal_audit_pd.py' in tr_wf
    assert 'FALLBACK_ORDER: gemini,groq' in tr_wf
    assert 'cloud-sync-${{ github.ref }}' in tr_wf

    # Workflow công bố sách PD bắt buộc dùng publish_pd_batch.sh (gắn legal_audit_pd.py) + cloud-sync
    assert 'publish_pd_batch.sh' in pub_wf
    assert 'vars.ALLOW_CLOUD_WRITES' in pub_wf
    assert 'cloud-sync-${{ github.ref }}' in pub_wf



