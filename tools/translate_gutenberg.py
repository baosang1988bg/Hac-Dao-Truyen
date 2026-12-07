#!/usr/bin/env python3
"""
tools/translate_gutenberg.py — Dịch tác phẩm Phạm vi Công cộng tiếng Anh
(novels/<slug>/raw_en/0001_EN.md) sang Tiếng Việt chuẩn định dạng HacDaoTruyen:
  novels/<slug>/translated/Chương N - <Tiêu đề Tiếng Việt>_VI.md

Đặc điểm:
  - Tái sử dụng hoàn toàn hệ thống xoay vòng key & fallback provider của `translator.py`
    (Gemini → DeepSeek → Groq → Ollama) mà không đụng prompt truyện mạng Trung Quốc.
  - Prompt văn học / tri thức Anh→Việt riêng biệt (xưng hô tự nhiên theo văn phong sách,
    không lẫn văn phong tiên hiệp).
  - Tự động chia chunk thông minh theo ranh giới đoạn văn cho chương dài (> 12.000 ký tự,
    vd các truyện dài của Sherlock Holmes ~45k chars) rồi ghép lại liền mạch.
  - Hỗ trợ --slug, --from, --to, --limit, --dry-run, --resume (mặc định bật), --build-epub.

Ví dụ:
  python tools/translate_gutenberg.py --slug the-prince --dry-run
  python tools/translate_gutenberg.py --slug the-prince --limit 5 --build-epub
"""
import argparse
import datetime
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.crawl_wikisource import clean_chapter_title, make_chapter_filename, make_synopsis

DEFAULT_SOURCES = ROOT / 'tools' / 'pd_sources.json'
EN_NUM_RE = re.compile(r'^(\d+)_EN\.md$', re.I)
DEFAULT_CHUNK_CHARS = 12000
# Khóa cứng chi phí 0đ: chỉ cho phép các provider Free Tier / Local (chặn tuyệt đối deepseek trả phí)
FREE_PROVIDERS = ('gemini', 'groq', 'ollama')
STARTER_BATCH_SLUGS = (
    'the-prince-machiavelli',
    'art-of-money-getting-barnum',
    'sherlock-holmes-study-in-scarlet',
    'sherlock-holmes-sign-of-four',
    'alice-in-wonderland',
)


def split_long_chapter(body: str, max_chars: int = DEFAULT_CHUNK_CHARS) -> list[str]:
    """Chia chương tiếng Anh dài thành các phần theo ranh giới đoạn văn (không cắt ngang câu)."""
    text = str(body or '').strip()
    if not text:
        return []
    if len(text) <= max_chars:
        return [text]

    chunks: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for para in re.split(r'\n{2,}', text):
        p = para.strip()
        if not p:
            continue
        add_len = len(p) + (2 if cur else 0)
        if cur and cur_len + add_len > max_chars:
            chunks.append('\n\n'.join(cur))
            cur = [p]
            cur_len = len(p)
        else:
            cur.append(p)
            cur_len += add_len
    if cur:
        chunks.append('\n\n'.join(cur))
    return chunks


def build_en_to_vi_prompt(
    book_title: str,
    author: str,
    genre: str,
    chapter_num: int,
    en_title: str,
    chunk_text: str,
    *,
    part_index: int = 1,
    total_parts: int = 1,
) -> str:
    """Prompt chuyên biệt dịch sách văn học / triết học / kỹ năng / trinh thám Anh→Việt."""
    part_note = (
        f' (Phần {part_index}/{total_parts} của cùng một chương — chỉ dịch nội dung phần này, không thêm tiêu đề chương)'
        if total_parts > 1 and part_index > 1
        else ''
    )
    title_rule = (
        f'Dòng đầu tiên BẮT BUỘC là tiêu đề dạng: `# Chương {chapter_num}: [Dịch tiêu đề "{en_title}" sang Tiếng Việt tự nhiên]`'
        if part_index == 1
        else 'KHÔNG viết lại dòng tiêu đề `# Chương ...`, chỉ xuất trực tiếp các đoạn văn đã dịch.'
    )
    return f"""Bạn là dịch giả văn học & sách tri thức chuyên nghiệp dịch từ Tiếng Anh sang Tiếng Việt.

Tác phẩm: {book_title} — Tác giả: {author} — Thể loại: {genre}
Chương {chapter_num}: {en_title}{part_note}

**QUY TẮC BẮT BUỘC:**
1. Dịch ĐẦY ĐỦ 100% nội dung, không tóm tắt, không bỏ đoạn, không thêm bình luận hay ghi chú ngoài nguyên tác.
2. Văn phong Tiếng Việt tự nhiên, trang nhã, đúng thể loại sách ({genre}); dùng đại từ nhân xưng tự nhiên (tôi/anh/ông/bà/cô/ngài...), tuyệt đối KHÔNG dùng xưng hô kiểu truyện tiên hiệp Trung Quốc (hắn/y/lão giả/bổn tọa).
3. Giữ nguyên tên riêng nhân vật/địa danh phương Tây (vd: Sherlock Holmes, Watson, London, Machiavelli) hoặc chuyển ngữ danh xưng đã quen thuộc tại Việt Nam.
4. {title_rule}
5. Các đoạn văn cách nhau đúng một dòng trống; giữ nguyên định dạng hội thoại và nhấn mạnh Markdown (*nghiêng*, **đậm**) nếu có.

--- NỘI DUNG NGUYÊN TÁC TIẾNG ANH ---
{chunk_text}
"""


def resolve_provider_chain(provider: str, fallback_order: list[str], *, free_only: bool = True) -> list[str]:
    """Lọc chuỗi provider thực thi — khi free_only=True, chặn cứng mọi provider trả phí (vd deepseek)."""
    chain = list(fallback_order) if provider == 'auto' else [provider]
    if free_only:
        chain = [p for p in chain if p in FREE_PROVIDERS]
        # Bảo đảm vẫn có thứ tự dự phòng miễn phí nếu .env chỉ ghi 'gemini,deepseek'
        for fp in FREE_PROVIDERS:
            if fp not in chain and provider == 'auto':
                chain.append(fp)
    return chain


def _call_translator_raw(translator, prompt: str, max_retries: int = 3, *, free_only: bool = True) -> str:
    """Gọi chuỗi fallback provider của NovelTranslator; mặc định free_only=True chặn tuyệt đối deepseek."""
    from config import FALLBACK_ORDER
    from providers import _DailyQuotaExhausted

    active_chain = resolve_provider_chain(translator._provider, FALLBACK_ORDER, free_only=free_only)
    if not active_chain:
        raise RuntimeError(
            f"Provider '{translator._provider}' bị chặn bởi chế độ --free-only (chỉ cho phép: {', '.join(FREE_PROVIDERS)})."
        )
    last_err = 'Không có provider dịch miễn phí khả dụng (hãy đặt GOOGLE_API_KEYS, GROQ_API_KEY, hoặc bật OLLAMA_ENABLED=true)'
    for p in active_chain:
        try:
            if p == 'gemini' and translator._gemini:
                return translator._call_gemini(prompt, max_retries)
            if p == 'deepseek' and translator._deepseek and not free_only:
                return translator._call_deepseek(prompt, max_retries)
            if p == 'groq' and translator._groq:
                return translator._call_groq(prompt, max_retries)
            if p == 'ollama' and translator._ollama:
                return translator._call_ollama(prompt, max_retries)
        except (_DailyQuotaExhausted, Exception) as exc:
            last_err = f'{p}: {exc}'
            if translator._provider != 'auto':
                raise RuntimeError(last_err) from exc
    raise RuntimeError(f'Mọi provider dịch khả dụng đều thất bại hoặc hết quota miễn phí: {last_err}')


def parse_translated_title_and_body(raw_md: str, chapter_num: int, fallback_en_title: str) -> tuple[str, str]:
    """Tách dòng tiêu đề chuẩn '# Chương N: ...' và phần thân từ đầu ra LLM."""
    text = str(raw_md or '').strip()
    # Gỡ cặp code fence nếu LLM lỡ bọc ```markdown ... ```
    text = re.sub(r'^```(?:markdown|md)?\s*\n', '', text, flags=re.I)
    text = re.sub(r'\n```\s*$', '', text)
    lines = text.splitlines()
    first = lines[0].strip() if lines else ''
    if first.startswith('#'):
        raw_head = first.lstrip('#').strip()
        chap_title = clean_chapter_title(raw_head, chapter_num)
        body = '\n'.join(lines[1:]).strip()
    else:
        chap_title = clean_chapter_title(fallback_en_title, chapter_num)
        body = text
    return chap_title, body


def find_existing_translated_nums(trans_dir: Path) -> set[int]:
    """Tìm các số chương đã dịch sẵn trong translated/ để bỏ qua khi --resume."""
    num_re = re.compile(r'^Chương (\d+)\b')
    found: set[int] = set()
    if not trans_dir.is_dir():
        return found
    for fp in trans_dir.glob('*.md'):
        m = num_re.match(fp.name)
        if m and fp.stat().st_size > 80:
            found.add(int(m.group(1)))
    return found


def translate_gutenberg_work(
    slug: str,
    *,
    novels_dir: Path | None = None,
    first: int | None = None,
    last: int | None = None,
    limit: int | None = None,
    chunk_chars: int = DEFAULT_CHUNK_CHARS,
    resume: bool = True,
    dry_run: bool = False,
    build_epub: bool = False,
    free_only: bool = True,
    call_fn=None,
) -> dict:
    """Dịch một tác phẩm Gutenberg từ raw_en/ sang translated/."""
    base = novels_dir or (ROOT / 'novels')
    novel_dir = base / slug
    raw_dir = novel_dir / 'raw_en'
    meta_path = novel_dir / 'novel.json'
    if not meta_path.is_file() or not raw_dir.is_dir():
        raise FileNotFoundError(f'Thiếu novel.json hoặc raw_en/ tại {novel_dir}')

    meta = json.loads(meta_path.read_text(encoding='utf-8'))
    trans_dir = novel_dir / 'translated'
    existing_nums = find_existing_translated_nums(trans_dir) if resume else set()

    raw_items: list[tuple[int, Path]] = []
    for fp in sorted(raw_dir.glob('*.md')):
        m = EN_NUM_RE.match(fp.name)
        if not m:
            continue
        num = int(m.group(1))
        if first is not None and num < first:
            continue
        if last is not None and num > last:
            continue
        raw_items.append((num, fp))
    raw_items.sort(key=lambda x: x[0])
    if limit is not None and limit > 0:
        raw_items = raw_items[:limit]

    print(f"[{slug}] '{meta.get('title', slug)}' — {len(raw_items)} chương nguồn raw_en (đã dịch sẵn: {len(existing_nums)})")
    if dry_run:
        total_chunks = 0
        for num, fp in raw_items:
            text = fp.read_text(encoding='utf-8').strip()
            lines = text.splitlines()
            en_title = lines[0].lstrip('# ').strip() if lines else f'Chapter {num}'
            body = '\n'.join(lines[1:]).strip()
            chunks = split_long_chapter(body, max_chars=chunk_chars)
            total_chunks += len(chunks)
            status = 'SKIP (đã có)' if num in existing_nums else f'{len(chunks)} chunk'
            print(f'  [dry-run] Chương {num:03d}: {en_title} ({len(body):,} chars → {status})')
        return {'slug': slug, 'selected': len(raw_items), 'chunks': total_chunks, 'translated': 0, 'dry_run': True}

    trans_dir.mkdir(parents=True, exist_ok=True)
    if call_fn is None:
        from translator import NovelTranslator
        tr = NovelTranslator()
        call_fn = lambda prompt: _call_translator_raw(tr, prompt, free_only=free_only)

    translated_count = 0
    skipped_count = 0
    first_vi_body = ''

    for num, fp in raw_items:
        if resume and num in existing_nums:
            skipped_count += 1
            continue
        raw_text = fp.read_text(encoding='utf-8').strip()
        lines = raw_text.splitlines()
        en_title = lines[0].lstrip('# ').strip() if lines else f'Chapter {num}'
        body = '\n'.join(lines[1:]).strip()
        chunks = split_long_chapter(body, max_chars=chunk_chars)

        chap_title = clean_chapter_title(en_title, num)
        vi_parts: list[str] = []
        for idx, chunk in enumerate(chunks, 1):
            prompt = build_en_to_vi_prompt(
                meta.get('title', slug),
                meta.get('author', 'Unknown'),
                meta.get('genre', 'Văn Học'),
                num,
                en_title,
                chunk,
                part_index=idx,
                total_parts=len(chunks),
            )
            out = call_fn(prompt)
            if idx == 1:
                chap_title, part_body = parse_translated_title_and_body(out, num, en_title)
            else:
                part_body = re.sub(r'^```(?:markdown|md)?\s*\n|\n```\s*$', '', str(out or '').strip(), flags=re.I)
            if part_body:
                vi_parts.append(part_body)

        full_body = '\n\n'.join(vi_parts).strip()
        if not full_body:
            print(f'  [WARN] Chương {num} dịch rỗng — bỏ qua ghi file.')
            continue
        filename = make_chapter_filename(num, chap_title)
        (trans_dir / filename).write_text(f'# {chap_title}\n\n{full_body}\n', encoding='utf-8')
        if not first_vi_body:
            first_vi_body = full_body
        translated_count += 1
        print(f'  [OK] {filename} ({len(full_body):,} chars, {len(chunks)} chunk)')

    done_nums = find_existing_translated_nums(trans_dir)
    if done_nums:
        meta['last_chapter_number'] = max(done_nums)
        meta['last_updated_at'] = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        if not meta.get('synopsis') and first_vi_body:
            meta['synopsis'] = make_synopsis(first_vi_body)
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding='utf-8')

    epub_info = None
    if build_epub and done_nums:
        from tools.build_epub import build_novel_epub
        epub_info = build_novel_epub(
            slug,
            novels_dir=str(base),
            author=meta.get('author') or 'Project Gutenberg',
            prefer_ebooklib=True,
        )
        print(f"  [EPUB] {epub_info['path']} ({epub_info['chapters']} chương)")

    return {
        'slug': slug,
        'selected': len(raw_items),
        'translated': translated_count,
        'skipped': skipped_count,
        'total_translated': len(done_nums),
        'epub': epub_info,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description='Dịch tác phẩm Gutenberg từ raw_en/ sang translated/ Tiếng Việt (mặc định 0đ --free-only)')
    ap.add_argument('--slug', default=None, help='Slug truyện trong novels/')
    ap.add_argument('--starter-batch', action='store_true', help='Dịch lô mở đầu 5 cuốn kinh điển ngắn ưu tiên')
    ap.add_argument('--from', dest='first', type=int, default=None, help='Chương bắt đầu')
    ap.add_argument('--to', dest='last', type=int, default=None, help='Chương kết thúc')
    ap.add_argument('--limit', type=int, default=None, help='Giới hạn tối đa N chương mỗi cuốn')
    ap.add_argument('--chunk-chars', type=int, default=DEFAULT_CHUNK_CHARS, help='Ngưỡng ký tự mỗi chunk (mặc định 12000)')
    ap.add_argument('--no-resume', action='store_true', help='Dịch đè chương đã tồn tại')
    ap.add_argument('--allow-paid', action='store_true', help='Cho phép dùng provider trả phí (mặc định khóa cứng --free-only)')
    ap.add_argument('--dry-run', action='store_true', help='Chỉ kiểm tra số chương & số chunk, không gọi LLM')
    ap.add_argument('--build-epub', action='store_true', help='Dựng book.epub sau khi dịch xong')
    ap.add_argument('--novels-dir', default=str(ROOT / 'novels'), help='Thư mục chứa novels/')
    args = ap.parse_args(argv)

    slugs = list(STARTER_BATCH_SLUGS) if args.starter_batch else ([args.slug] if args.slug else [])
    if not slugs:
        ap.error('Cần truyền --slug <slug> hoặc --starter-batch')

    free_only = not args.allow_paid
    if free_only:
        print(f"🔒 Chế độ chi phí 0đ (--free-only): chỉ cho phép {', '.join(FREE_PROVIDERS)} (chặn cứng deepseek).")

    for slug in slugs:
        translate_gutenberg_work(
            slug,
            novels_dir=Path(args.novels_dir),
            first=args.first,
            last=args.last,
            limit=args.limit,
            chunk_chars=args.chunk_chars,
            resume=not args.no_resume,
            dry_run=args.dry_run,
            build_epub=args.build_epub,
            free_only=free_only,
        )
    return 0


if __name__ == '__main__':
    sys.exit(main())
