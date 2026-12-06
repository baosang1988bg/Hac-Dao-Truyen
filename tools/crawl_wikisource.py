#!/usr/bin/env python3
"""
tools/crawl_wikisource.py — Crawl tác phẩm Phạm vi Công cộng từ Wikisource tiếng Việt
qua MediaWiki API chính thức (https://vi.wikisource.org/w/api.php).

- Hoàn toàn hợp pháp (Public Domain / CC BY-SA), tôn trọng Wikimedia User-Agent & delay lịch sự.
- Xuất đúng cấu trúc chuẩn HacDaoTruyen:
    novels/<slug>/novel.json        (title luôn là Tiếng Việt, ghi rõ rights trong notes)
    novels/<slug>/catalog.json      (đủ trường number, title, filename, url, original_chapter_number)
    novels/<slug>/translated/0001_VI.md ...
- Hỗ trợ --list, --slug <slug>, --all, --limit N, --dry-run, --resume, --build-epub, --out-root <dir>.

Ví dụ:
  python tools/crawl_wikisource.py --list
  python tools/crawl_wikisource.py --slug viet-nam-phong-tuc --limit 5 --dry-run
  python tools/crawl_wikisource.py --slug tat-den --build-epub
"""
import argparse
import datetime
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from html import unescape
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SOURCES = ROOT / 'tools' / 'pd_sources.json'
API_ENDPOINT = 'https://vi.wikisource.org/w/api.php'
WIKI_BASE = 'https://vi.wikisource.org/wiki/'
USER_AGENT = 'HacDaoTruyen-WikisourceImporter/1.0 (https://hacdaotruyen.com; polite-api-client)'

SKIP_CLASSES = {
    'mw-editsection', 'ws-noexport', 'noprint', 'prp-pagequality',
    'headertemplate', 'footertemplate', 'gen_header_title', 'licensecontainer',
    'navbox', 'toc', 'reference', 'mw-jump-link', 'catlinks', 'printfooter',
    'ws-header', 'ws-footer', 'dynlayout-exempt', 'pagenum',
}
SKIP_IDS = {'headerContainer', 'toc', 'catlinks', 'siteSub', 'contentSub'}
SKIP_TAGS = {'script', 'style', 'noscript', 'img', 'figure', 'svg', 'audio', 'video', 'iframe'}

ROMAN_VALS = {'I': 1, 'V': 5, 'X': 10, 'L': 50, 'C': 100, 'D': 500, 'M': 1000}


def roman_to_int(token: str) -> int | None:
    s = token.upper()
    if not s or any(ch not in ROMAN_VALS for ch in s):
        return None
    total = 0
    prev = 0
    for ch in reversed(s):
        v = ROMAN_VALS[ch]
        if v < prev:
            total -= v
        else:
            total += v
            prev = v
    return total


def natural_chapter_sort_key(title: str):
    """Khóa sắp xếp tự nhiên hỗ trợ cả số Ả Rập lẫn số La Mã (Chương I, II, IV, X...)."""
    parts = re.split(r'(\d+|\b[IVXLCDM]+\b)', title)
    key = []
    for p in parts:
        if not p:
            continue
        if p.isdigit():
            key.append((0, int(p), ''))
        else:
            rv = roman_to_int(p) if re.fullmatch(r'[IVXLCDM]{1,7}', p) else None
            if rv is not None:
                key.append((0, rv, ''))
            else:
                key.append((1, 0, p.lower()))
    return key


class _WikisourceHtmlToMarkdown(HTMLParser):
    """Chuyển HTML từ MediaWiki action=parse sang Markdown sạch cho Reader & TTS."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.chunks: list[str] = []
        self.skip_depth = 0
        self.in_poem = 0
        self.in_blockquote = 0
        self.in_heading = 0
        self.bold_depth = 0
        self.italic_depth = 0

    def _should_skip_tag(self, tag: str, attrs_dict: dict[str, str]) -> bool:
        if tag in SKIP_TAGS:
            return True
        if attrs_dict.get('id', '') in SKIP_IDS:
            return True
        classes = {c.lower() for c in attrs_dict.get('class', '').split() if c}
        if classes & SKIP_CLASSES:
            return True
        style = attrs_dict.get('style', '').lower().replace(' ', '')
        if 'display:none' in style:
            return True
        return False

    def handle_starttag(self, tag: str, attrs):
        tag = tag.lower()
        if self.skip_depth > 0:
            self.skip_depth += 1
            return
        attrs_dict = {k.lower(): (v or '') for k, v in attrs}
        if self._should_skip_tag(tag, attrs_dict):
            self.skip_depth = 1
            return
        classes = {c.lower() for c in attrs_dict.get('class', '').split() if c}
        if 'poem' in classes:
            self.in_poem += 1
            self.chunks.append('\n\n')
        if tag in ('h2', 'h3', 'h4'):
            self.in_heading = int(tag[1])
            self.chunks.append('\n\n' + '#' * self.in_heading + ' ')
        elif tag in ('p', 'div', 'li'):
            if tag == 'li':
                self.chunks.append('\n- ')
            elif not self.in_poem:
                self.chunks.append('\n\n')
        elif tag == 'blockquote':
            self.in_blockquote += 1
            self.chunks.append('\n\n> ')
        elif tag in ('br', 'tr'):
            self.chunks.append('\n')
        elif tag in ('td', 'th'):
            self.chunks.append('\n')
        elif tag == 'hr':
            self.chunks.append('\n\n---\n\n')
        elif tag in ('b', 'strong') and not self.in_heading:
            self.bold_depth += 1
            if self.bold_depth == 1:
                self.chunks.append('**')
        elif tag in ('i', 'em') and not self.in_heading:
            self.italic_depth += 1
            if self.italic_depth == 1:
                self.chunks.append('*')

    def handle_endtag(self, tag: str):
        tag = tag.lower()
        if self.skip_depth > 0:
            self.skip_depth -= 1
            return
        if tag in ('h2', 'h3', 'h4') and self.in_heading:
            self.in_heading = 0
            self.chunks.append('\n\n')
        elif tag in ('p', 'div', 'li'):
            if tag == 'div' and self.in_poem > 0:
                self.in_poem -= 1
            self.chunks.append('\n\n')
        elif tag == 'blockquote' and self.in_blockquote > 0:
            self.in_blockquote -= 1
            self.chunks.append('\n\n')
        elif tag in ('b', 'strong') and self.bold_depth > 0:
            self.bold_depth -= 1
            if self.bold_depth == 0:
                if self.chunks and self.chunks[-1] == '**':
                    self.chunks.pop()
                else:
                    self.chunks.append('**')
        elif tag in ('i', 'em') and self.italic_depth > 0:
            self.italic_depth -= 1
            if self.italic_depth == 0:
                if self.chunks and self.chunks[-1] == '*':
                    self.chunks.pop()
                else:
                    self.chunks.append('*')

    def handle_data(self, data: str):
        if self.skip_depth > 0 or not data:
            return
        if self.in_poem:
            self.chunks.append(data)
        else:
            cleaned = re.sub(r'[ \t\r\n]+', ' ', data)
            self.chunks.append(cleaned)


def wikisource_html_to_markdown(html: str) -> str:
    """Chuyển HTML nội dung Wikisource thành Markdown sạch, bỏ định dạng thừa/rác wiki."""
    parser = _WikisourceHtmlToMarkdown()
    parser.feed(html or '')
    parser.close()
    raw = ''.join(parser.chunks)
    # Dọn định dạng chỉ chứa khoảng trắng như ** ** hoặc * * (không đụng vào **text**)
    raw = re.sub(r'\*\*[ \t]*\*\*', '', raw)
    raw = re.sub(r'(?<!\*)\*[ \t]+\*(?!\*)', '', raw)
    lines = []
    for line in raw.splitlines():
        s = re.sub(r'[ \t]+', ' ', line).strip()
        if s in ('>', '##', '###', '####'):
            continue
        lines.append(s)
    text = '\n'.join(lines)
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    return text


class _TocLinkExtractor(HTMLParser):
    """Rút các liên kết trang con theo đúng thứ tự đọc từ trang mục lục Wikisource."""

    def __init__(self, root_page: str):
        super().__init__(convert_charrefs=True)
        self.root_page = root_page.replace('_', ' ').strip()
        self.prefix = f'{self.root_page}/'
        self.links: list[dict[str, str]] = []
        self._seen: set[str] = set()
        self._cur_page: str | None = None
        self._cur_text: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs):
        tag = tag.lower()
        attrs_dict = {k.lower(): (v or '') for k, v in attrs}
        if self._skip_depth > 0:
            self._skip_depth += 1
            return
        classes = {c.lower() for c in attrs_dict.get('class', '').split() if c}
        if classes & {'headertemplate', 'footertemplate', 'ws-noexport', 'noprint', 'navbox'}:
            self._skip_depth = 1
            return
        if tag != 'a':
            return
        if 'new' in classes:  # redlink — trang chưa tồn tại
            return
        href = attrs_dict.get('href', '')
        if not href.startswith('/wiki/'):
            return
        raw_page = urllib.parse.unquote(href[len('/wiki/'):].split('#')[0]).replace('_', ' ').strip()
        if ':' in raw_page.split('/')[0]:
            return
        if not raw_page.startswith(self.prefix):
            return
        if raw_page in self._seen:
            return
        self._cur_page = raw_page
        self._cur_text = []

    def handle_data(self, data: str):
        if self._skip_depth == 0 and self._cur_page is not None:
            self._cur_text.append(data)

    def handle_endtag(self, tag: str):
        tag = tag.lower()
        if self._skip_depth > 0:
            self._skip_depth -= 1
            return
        if tag == 'a' and self._cur_page is not None:
            label = re.sub(r'\s+', ' ', ''.join(self._cur_text)).strip()
            page = self._cur_page
            self._cur_page = None
            self._cur_text = []
            if page not in self._seen:
                self._seen.add(page)
                fallback = page[len(self.prefix):].replace('/', ' — ')
                self.links.append({'page': page, 'label': label or fallback})


def extract_toc_links(index_html: str, root_page: str) -> list[dict[str, str]]:
    extractor = _TocLinkExtractor(root_page)
    extractor.feed(index_html or '')
    extractor.close()
    return extractor.links


class WikisourceClient:
    """Client MediaWiki API lịch sự có delay + retry."""

    def __init__(self, delay: float = 1.0, timeout: int = 25, retries: int = 3):
        self.delay = max(0.0, float(delay))
        self.timeout = timeout
        self.retries = max(1, retries)
        self._last_call = 0.0

    def _get(self, params: dict) -> dict:
        query = urllib.parse.urlencode({**params, 'format': 'json'})
        url = f'{API_ENDPOINT}?{query}'
        last_err = None
        for attempt in range(self.retries):
            wait = self.delay - (time.monotonic() - self._last_call)
            if wait > 0:
                time.sleep(wait)
            self._last_call = time.monotonic()
            req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return json.loads(resp.read().decode('utf-8'))
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as err:
                last_err = err
                if attempt + 1 < self.retries:
                    time.sleep(1.5 * (attempt + 1))
        raise RuntimeError(f'Wikisource API lỗi sau {self.retries} lần thử: {last_err}')

    def parse_html(self, page_title: str) -> str:
        data = self._get({
            'action': 'parse',
            'page': page_title,
            'prop': 'text',
            'disablelimitreport': 1,
            'disableeditsection': 1,
            'redirects': 1,
        })
        if 'error' in data:
            raise RuntimeError(f"Wikisource parse lỗi ({page_title}): {data['error'].get('info')}")
        return data.get('parse', {}).get('text', {}).get('*', '')

    def list_subpages(self, root_page: str, limit: int = 500) -> list[str]:
        pages = []
        apcontinue = None
        prefix = f'{root_page}/'
        while len(pages) < limit:
            params = {
                'action': 'query',
                'list': 'allpages',
                'apprefix': prefix,
                'aplimit': min(500, limit - len(pages)),
            }
            if apcontinue:
                params['apcontinue'] = apcontinue
            data = self._get(params)
            for item in data.get('query', {}).get('allpages', []):
                pages.append(item['title'])
            apcontinue = data.get('continue', {}).get('apcontinue')
            if not apcontinue:
                break
        return sorted(pages, key=natural_chapter_sort_key)


def clean_chapter_title(raw_label: str, chapter_num: int) -> str:
    label = re.sub(r'\s+', ' ', unescape(str(raw_label or ''))).strip()
    if not label:
        return f'Chương {chapter_num}'
    if re.match(r'^(?:chương|hồi|quyển|phần|thiên|mục|lời|tựa)\b', label, re.I):
        return label[:140]
    return f'Chương {chapter_num}: {label}'[:140]


def discover_chapters(client: WikisourceClient, root_page: str, mode: str = 'toc') -> list[dict[str, str]]:
    """Trả danh sách [{'page': ..., 'label': ...}] theo đúng thứ tự đọc."""
    if mode == 'single':
        return [{'page': root_page, 'label': root_page}]
    if mode in ('toc', 'auto'):
        html = client.parse_html(root_page)
        toc = extract_toc_links(html, root_page)
        if toc:
            return toc
    subpages = client.list_subpages(root_page)
    if subpages:
        prefix = f'{root_page}/'
        return [
            {'page': p, 'label': p[len(prefix):].replace('/', ' — ')}
            for p in subpages
        ]
    return [{'page': root_page, 'label': root_page}]


def make_synopsis(markdown_text: str, max_chars: int = 420) -> str:
    paras = []
    for block in re.split(r'\n{2,}', markdown_text or ''):
        s = re.sub(r'^#{1,6}\s+', '', block.strip())
        s = re.sub(r'[*_`>]', '', s).strip()
        if len(s) >= 25:
            paras.append(s)
        if len(' '.join(paras)) >= max_chars:
            break
    joined = ' '.join(paras)
    if len(joined) > max_chars:
        joined = joined[:max_chars].rsplit(' ', 1)[0] + '…'
    return joined


def crawl_one_work(
    spec: dict,
    client: WikisourceClient,
    out_root: Path,
    *,
    limit: int | None = None,
    dry_run: bool = False,
    resume: bool = True,
    build_epub: bool = False,
) -> dict:
    slug = spec['slug']
    title = spec['title']  # Luôn giữ Tiếng Việt theo quy tắc AGENTS.md
    root_page = spec['wikisource_page']
    mode = spec.get('mode', 'toc')

    discovered = discover_chapters(client, root_page, mode=mode)
    if limit is not None and limit > 0:
        discovered = discovered[:limit]

    print(f"[{slug}] '{title}' — tìm thấy {len(discovered)} phần/chương trên Wikisource ({root_page})")
    if dry_run:
        for i, item in enumerate(discovered[:10], 1):
            print(f"  [dry-run] {i:04d}: {clean_chapter_title(item['label'], i)}  ({item['page']})")
        if len(discovered) > 10:
            print(f"  ... (+{len(discovered) - 10} chương nữa)")
        return {'slug': slug, 'chapters': len(discovered), 'written': 0, 'dry_run': True}

    novel_dir = out_root / slug
    trans_dir = novel_dir / 'translated'
    trans_dir.mkdir(parents=True, exist_ok=True)

    catalog_entries = []
    written = 0
    skipped = 0
    first_md = ''

    for idx, item in enumerate(discovered, 1):
        chap_title = clean_chapter_title(item['label'], idx)
        filename = f'{idx:04d}_VI.md'
        out_file = trans_dir / filename
        page_url = WIKI_BASE + urllib.parse.quote(item['page'].replace(' ', '_'))

        catalog_entries.append({
            'number': idx,
            'title': chap_title,
            'original_title': item['page'],
            'filename': filename,
            'url': page_url,
            'original_chapter_number': idx,
        })

        if resume and out_file.exists() and out_file.stat().st_size > 20:
            skipped += 1
            if not first_md:
                first_md = out_file.read_text(encoding='utf-8')
            continue

        html = client.parse_html(item['page'])
        body_md = wikisource_html_to_markdown(html)
        if not body_md:
            print(f"  [WARN] Chương {idx} rỗng: {item['page']}")
            continue

        full_md = f'# {chap_title}\n\n{body_md}\n'
        out_file.write_text(full_md, encoding='utf-8')
        if not first_md:
            first_md = body_md
        written += 1
        print(f"  [OK] {filename} — {chap_title} ({len(body_md):,} chars)")

    now_str = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    rights_note = spec.get('rights') or 'Nguồn văn bản mở: Wikisource tiếng Việt (CC BY-SA / Phạm vi công cộng).'
    translator = spec.get('translator')
    notes = f"{translator}. {rights_note}" if translator else rights_note

    novel_meta = {
        'slug': slug,
        'title': title,
        'original_title': spec.get('original_title', ''),
        'author': spec.get('author', ''),
        'genre': spec.get('genre', 'Cổ Điển'),
        'tags': spec.get('tags', ''),
        'status': 'completed',
        'synopsis': spec.get('synopsis') or make_synopsis(first_md),
        'notes': notes,
        'source_url': WIKI_BASE + urllib.parse.quote(root_page.replace(' ', '_')),
        'total_chapters': len(catalog_entries),
        'last_chapter_number': len(catalog_entries),
        'last_updated_at': now_str,
        'glossary': {},
    }
    (novel_dir / 'novel.json').write_text(
        json.dumps(novel_meta, ensure_ascii=False, indent=2),
        encoding='utf-8',
    )
    (novel_dir / 'catalog.json').write_text(
        json.dumps(catalog_entries, ensure_ascii=False, indent=2),
        encoding='utf-8',
    )

    epub_info = None
    if build_epub and catalog_entries:
        sys.path.insert(0, str(ROOT))
        from tools.build_epub import build_novel_epub
        epub_info = build_novel_epub(
            slug,
            novels_dir=str(out_root),
            author=spec.get('author') or 'Wikisource',
            prefer_ebooklib=True,
        )
        print(f"  [EPUB] {epub_info['path']} ({epub_info['chapters']} chương)")

    return {
        'slug': slug,
        'chapters': len(catalog_entries),
        'written': written,
        'skipped': skipped,
        'epub': epub_info,
    }


def load_wikisource_registry(path: Path) -> list[dict]:
    raw = json.loads(path.read_text(encoding='utf-8'))
    return list(raw.get('wikisource') or [])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Crawl tác phẩm Phạm vi Công cộng từ Wikisource tiếng Việt')
    parser.add_argument('--sources', default=str(DEFAULT_SOURCES), help='File pd_sources.json')
    parser.add_argument('--list', action='store_true', help='Liệt kê các tác phẩm có trong pd_sources.json')
    parser.add_argument('--slug', default=None, help='Crawl 1 tác phẩm theo slug')
    parser.add_argument('--all', action='store_true', help='Crawl toàn bộ danh sách wikisource')
    parser.add_argument('--limit', type=int, default=None, help='Giới hạn tối đa N chương (dùng để test nhanh)')
    parser.add_argument('--delay', type=float, default=1.0, help='Độ trễ giữa các request API (giây, mặc định 1.0)')
    parser.add_argument('--dry-run', action='store_true', help='Chỉ kiểm tra mục lục, không ghi file')
    parser.add_argument('--no-resume', action='store_true', help='Ghi đè chương đã tồn tại')
    parser.add_argument('--build-epub', action='store_true', help='Tự build file book.epub sau khi tải xong')
    parser.add_argument('--out-root', default=str(ROOT / 'novels'), help='Thư mục gốc lưu novels/<slug>/')
    args = parser.parse_args(argv)

    registry = load_wikisource_registry(Path(args.sources))
    if args.list or (not args.slug and not args.all):
        print(f'Danh sách {len(registry)} tác phẩm Phạm vi Công cộng trên Wikisource tiếng Việt:')
        for i, item in enumerate(registry, 1):
            print(f"  {i:2d}. {item['slug']:32s} | {item['title']} — {item.get('author', '')} ({item.get('mode', 'toc')})")
        return 0

    selected = registry if args.all else [w for w in registry if w['slug'] == args.slug]
    if not selected:
        print(f"Không tìm thấy slug '{args.slug}' trong {args.sources}", file=sys.stderr)
        return 2

    client = WikisourceClient(delay=args.delay)
    out_root = Path(args.out_root)
    for spec in selected:
        crawl_one_work(
            spec,
            client,
            out_root,
            limit=args.limit,
            dry_run=args.dry_run,
            resume=not args.no_resume,
            build_epub=args.build_epub,
        )
    return 0


if __name__ == '__main__':
    sys.exit(main())
