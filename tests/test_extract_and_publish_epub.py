"""Unit test cho tools/extract_and_publish_epub.py:
- Tra cứu drive_file_id từ upload_state.json + fallback API công khai
- Kiểm tra magic bytes ZIP và fallback khi Drive trả trang HTML cảnh báo
- build_sync_chunks: tôn trọng giới hạn <= 25 chương & <= 1.8 MiB, không gửi synopsis mặc định
- Chạy end-to-end --qa-only / --dry-run / --publish (mock send_chunk & budget) và dọn file tạm
"""
from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest

from tools import extract_and_publish_epub as eap


def _make_sample_epub(path: Path, *, chapters_count: int = 4) -> Path:
    docs = [
        ('info.xhtml', 'Giới thiệu', '<h1>Kiếm Lai</h1><p>Giới thiệu truyện</p><p>Thế giới rộng lớn, muôn điều kỳ lạ.</p>'),
    ]
    for i in range(1, chapters_count + 1):
        body = f'Trần Bình An bước đi trên con đường cổ kính ở trấn Ly Châu, chương thứ {i}. ' * 10
        docs.append((f'ch{i}.xhtml', f'Chương {i}: Kiếm Khí {i}', f'<h1>Chương {i}: Kiếm Khí {i}</h1><p>{body}</p>'))

    manifest = ['<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>']
    spine = []
    navs = []
    for idx, (href, t, _) in enumerate(docs, start=1):
        manifest.append(f'<item id="d{idx}" href="{href}" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="d{idx}"/>')
        navs.append(f'<navPoint id="n{idx}" playOrder="{idx}"><navLabel><text>{t}</text></navLabel><content src="{href}"/></navPoint>')

    with zipfile.ZipFile(path, 'w') as zf:
        zf.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            'META-INF/container.xml',
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        zf.writestr(
            'OEBPS/content.opf',
            '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0">'
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Kiếm Lai</dc:title><dc:creator>Phong Hỏa</dc:creator></metadata>'
            f'<manifest>{"".join(manifest)}</manifest><spine toc="ncx">{"".join(spine)}</spine></package>',
        )
        zf.writestr(
            'OEBPS/toc.ncx',
            '<?xml version="1.0" encoding="utf-8"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
            f'<navMap>{"".join(navs)}</navMap></ncx>',
        )
        for href, _, html in docs:
            zf.writestr(f'OEBPS/{href}', f'<html><body>{html}</body></html>')
    return path


def test_lookup_drive_id_from_upload_state_and_fallback(tmp_path: Path):
    state = tmp_path / 'upload_state.json'
    state.write_text(json.dumps({
        'uploaded': {
            'kiem-lai': {'files': {'chapters': {'id': 'JSON_NOT_EPUB'}, 'epub': {'id': 'DRV_KIEM_LAI'}}},
            'json-only': {'files': {'chapters': {'id': 'JSON_NOT_EPUB'}}},
        }
    }), encoding='utf-8')

    drive_id, meta = eap.resolve_novel_source(
        'kiem-lai',
        upload_state_path=state,
        fetch_remote_meta=False,
    )
    assert drive_id == 'DRV_KIEM_LAI'
    assert meta == {}

    # Không lấy nhầm files.chapters.id (file JSON) làm drive_file_id của EPUB
    drive_id_json, _ = eap.resolve_novel_source(
        'json-only',
        upload_state_path=state,
        fetch_remote_meta=False,
    )
    assert drive_id_json == ''

    drive_id2, meta2 = eap.resolve_novel_source(
        'tru-tien',
        upload_state_path=state,
        fetch_json_fn=lambda url: {'title': 'Tru Tiên', 'drive_file_id': 'DRV_API_TT'},
        fetch_remote_meta=True,
    )
    assert drive_id2 == 'DRV_API_TT'
    assert meta2['title'] == 'Tru Tiên'


def test_download_file_stream_rejects_html_and_fallback_succeeds(tmp_path: Path):
    good_zip = _make_sample_epub(tmp_path / 'src.epub', chapters_count=2).read_bytes()

    class _FakeResp:
        def __init__(self, data: bytes):
            self._buf = io.BytesIO(data)

        def read(self, n: int = -1) -> bytes:
            return self._buf.read(n)

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_urlopen(req, timeout=120):
        if 'drive.usercontent.google.com' in req.full_url:
            return _FakeResp(b'<!DOCTYPE html><html><body>Google Drive virus scan warning</body></html>')
        return _FakeResp(good_zip)

    dest = tmp_path / 'out.epub'
    src_name, size = eap.download_epub_for_slug(
        'kiem-lai',
        dest,
        drive_file_id='FAKE_ID',
        site_origin='https://hacdaotruyen.com',
        download_fn=lambda url, d: eap.download_file_stream(url, d, retries=1, urlopen_fn=fake_urlopen),
    )
    assert src_name == 'worker_epub'
    assert size == len(good_zip)
    assert eap.is_valid_zip_file(dest)


def test_build_sync_chunks_respects_size_and_no_synopsis_by_default():
    meta = {
        'title': 'Kiếm Lai',
        'author': 'Phong Hỏa Hí Chư Hầu',
        'genre': 'Tiên Hiệp',
        'drive_file_id': 'DRV123',
        'synopsis': 'Tóm tắt truyện Kiếm Lai.',
    }
    chapters = [
        {'number': i, 'title': f'Chương {i}: Kiếm', 'filename': f'Chương {i} - Kiếm_VI.md', 'content': 'A' * 4000}
        for i in range(1, 7)
    ]
    # Đặt max_bytes nhỏ (10 KB) để ép tự động chia thành nhiều chunk
    chunks = eap.build_sync_chunks('kiem-lai', meta, chapters, total_chapter_count=100, max_bytes=10_000)
    assert len(chunks) >= 3
    assert chunks[0]['is_first_chunk'] is True
    assert all(c['is_first_chunk'] is False for c in chunks[1:])
    assert all('synopsis' not in c for c in chunks)
    assert sum(len(c['chapters']) for c in chunks) == 6
    assert all(len(json.dumps(c, ensure_ascii=False).encode('utf-8')) <= 10_000 for c in chunks)

    # Khi bật update_synopsis=True -> chỉ gắn vào chunk đầu tiên
    chunks_syn = eap.build_sync_chunks(
        'kiem-lai', meta, chapters, total_chapter_count=100, update_synopsis=True, max_bytes=10_000
    )
    assert chunks_syn[0]['synopsis'] == 'Tóm tắt truyện Kiếm Lai.'
    assert all('synopsis' not in c for c in chunks_syn[1:])


def test_run_pipeline_qa_and_dry_run_and_publish_mocked(tmp_path: Path, monkeypatch):
    epub_file = _make_sample_epub(tmp_path / 'kiem-lai.epub', chapters_count=6)
    state_file = tmp_path / 'extract_state.json'
    json_out = tmp_path / 'qa.json'

    # 1. qa_only
    code, summary = eap.run_pipeline(
        slug='kiem-lai',
        mode='qa_only',
        epub_path=str(epub_file),
        state_file=state_file,
        json_out=json_out,
        fetch_remote_meta=False,
    )
    assert code == 0
    assert summary['qa']['ok'] is True
    assert summary['qa']['total_chapters'] == 6
    assert json_out.exists()
    assert not state_file.exists()

    # 2. dry_run với khoảng [2, 5]
    dry_json = tmp_path / 'dry.json'
    code2, summary2 = eap.run_pipeline(
        slug='kiem-lai',
        mode='dry_run',
        epub_path=str(epub_file),
        first=2,
        last=5,
        state_file=state_file,
        json_out=dry_json,
        fetch_remote_meta=False,
    )
    assert code2 == 0
    assert summary2['selected_count'] == 4
    assert summary2['selected_range'] == [2, 5]
    assert summary2['chunks_count'] == 1
    dry_saved = json.loads(dry_json.read_text(encoding='utf-8'))
    assert dry_saved['chunks_count'] == 1
    assert dry_saved['est_r2_writes'] == 4
    assert dry_saved['est_d1_writes'] == 21

    # 3. publish (mock send_chunk & budget — không gọi mạng)
    sent_payloads = []

    def fake_send_chunk(conn, payload, *, host, sync_key, budget, **kwargs):
        sent_payloads.append(payload)
        return {'success': True, 'status': 200}, conn

    monkeypatch.setenv('HACDAO_SYNC_KEY', 'test-key')
    monkeypatch.setattr('tools.sync_budget.budget_from_env', lambda: object())
    monkeypatch.setattr('tools.sync_transport.send_chunk', fake_send_chunk)

    code3, summary3 = eap.run_pipeline(
        slug='kiem-lai',
        mode='publish',
        epub_path=str(epub_file),
        first=1,
        last=4,
        state_file=state_file,
        fetch_remote_meta=False,
    )
    assert code3 == 0
    assert summary3['synced_count'] == 4
    assert len(sent_payloads) == 1
    assert [c['number'] for c in sent_payloads[0]['chapters']] == [1, 2, 3, 4]
    assert state_file.exists()
    saved = json.loads(state_file.read_text(encoding='utf-8'))
    assert saved['novels']['kiem-lai']['last_synced_chapter'] == 4
    assert saved['novels']['kiem-lai']['total_chapters'] == 6


def test_merge_synced_ranges_handles_out_of_order_and_overlap():
    state = {'version': 1, 'novels': {}}
    eap.record_sync_progress(
        state, slug='tru-tien', title='Tru Tiên', drive_file_id='', epub_sha256='h1',
        total_chapters=257, numbering_mode='original', synced_numbers=list(range(101, 151)), qa_ok=True,
    )
    assert state['novels']['tru-tien']['synced_ranges'] == [[101, 150]]
    assert state['novels']['tru-tien']['synced_chapters_count'] == 50

    # Đẩy dải [1..100] sau -> gộp liền thành [1..150], tổng 150 chương
    eap.record_sync_progress(
        state, slug='tru-tien', title='Tru Tiên', drive_file_id='', epub_sha256='h1',
        total_chapters=257, numbering_mode='original', synced_numbers=list(range(1, 101)), qa_ok=True,
    )
    assert state['novels']['tru-tien']['synced_ranges'] == [[1, 150]]
    assert state['novels']['tru-tien']['synced_chapters_count'] == 150


def test_download_file_stream_404_does_not_retry(tmp_path: Path):
    import urllib.error

    calls = 0

    def fake_open(req, timeout=120):
        nonlocal calls
        calls += 1
        raise urllib.error.HTTPError(req.full_url, 404, 'Not Found', {}, None)

    with pytest.raises(RuntimeError, match='HTTP 404'):
        eap.download_file_stream(
            'https://example.com/missing.epub',
            tmp_path / 'x.epub',
            retries=3,
            sleep_fn=lambda _: None,
            urlopen_fn=fake_open,
        )
    assert calls == 1


def test_invalid_slug_rejected():
    with pytest.raises(ValueError):
        eap.run_pipeline(slug='../bad_slug', mode='qa_only')
