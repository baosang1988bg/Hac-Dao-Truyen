"""
tests/test_chapter_integrity.py
-------------------------------
Unit tests cho các bản vá chặn lỗi gốc rễ:
  1. Phát hiện trang báo lỗi placeholder của novel543 (Trung & Việt)
  2. Làm sạch rác Jina Reader (header, ad2iction, 溫馨提示, menu cài đặt)
  3. Xóa hậu tố phân trang (1/2) khỏi tiêu đề & tên file trong _write_chapter_file
  4. Không đẩy last_chapter_number vượt qua chương lỗi trong _finish_batch
  5. Chặn đồng bộ chương số <= 0 và chương bị dịch trang báo lỗi trong auto_check_novel
  6. Dọn trùng & lọc rác #0 trong catalog.json (tools/audit_novel_chapters.py)
"""

import json
import logging
from types import SimpleNamespace

import chapter_utils
import pipeline
from tools import audit_novel_chapters, auto_check_novel


def test_is_source_error_page_detects_zh_and_vi_placeholders():
    # Mẫu thật từ novel543.com (8096_1932.html)
    assert chapter_utils.is_source_error_page(
        "章節錯誤1932",
        "章節錯誤, 暫時看不了, 可以先看下一章.\n溫馨提示: ...",
    ) is True
    assert chapter_utils.is_source_error_page(
        "缺1741",
        "章节错误，暂时看不了，可以先看下一章。",
    ) is True

    # Mẫu thật đã lỡ bị dịch trên production (Sớm Đăng Lục #1745, #1826, #1934; Lãnh Chúa #1547, #1567)
    assert chapter_utils.is_source_error_page(
        "Chương 1745: Sót 1741",
        "# Chương 1745: Sót 1741\n\nChương bị lỗi, tạm thời không xem được, bạn có thể xem chương tiếp theo trước.",
    ) is True
    assert chapter_utils.is_source_error_page(
        "Chương 1934: Lỗi chương 1932",
        "# Chương 1934: Lỗi chương 1932\n\nLỗi chương, tạm thời không thể xem, có thể xem chương tiếp theo trước.",
    ) is True

    # Chương truyện bình thường KHÔNG bị nhận nhầm
    normal_body = "Hạ Thần đứng trên tường thành nhìn xuống chiến trường. " * 120
    assert chapter_utils.is_source_error_page(
        "Chương 1744: Cất Giấu Phú Quý Trong Dân!",
        normal_body,
    ) is False
    # Chương dài bình thường có từ "lỗi" trong tiêu đề vẫn hợp lệ
    assert chapter_utils.is_source_error_page(
        "Chương 105: Có lỗi với, đánh giá cao các ngươi",
        normal_body,
    ) is False


def test_is_failed_translation_catches_translated_source_error(tmp_path):
    bad_file = tmp_path / "Chương 1547 - Lỗi Chương 1547_VI.md"
    bad_file.write_text(
        "# Chương 1547: Lỗi Chương 1547\n\n"
        "Chương bị lỗi, tạm thời không thể xem, có thể đọc chương tiếp theo trước.\n",
        encoding="utf-8",
    )
    assert chapter_utils.is_failed_translation(str(bad_file)) is True

    good_file = tmp_path / "Chương 1545 - Phân Trách_VI.md"
    good_file.write_text(
        "# Chương 1545: Phân Trách\n\n" + ("Hai ngày sau, tại đô thành của Từ Tuyền Lĩnh. " * 80),
        encoding="utf-8",
    )
    assert chapter_utils.is_failed_translation(str(good_file)) is False


def test_clean_jina_chapter_markdown_strips_headers_ads_and_footer():
    raw_jina = """Title: 第1840章 登臨山路3！ (1/2)

URL Source: https://www.novel543.com/0906627296/8096_1836.html

Markdown Content:
*   [首页](https://www.novel543.com/)
*   /
*   [](https://www.novel543.com/0906627296/)

第1840章 登臨山路3！

夏辰和鱷王也在快速吸收這種全新的道韻。

溫馨提示: 大家遇到 「你是真人嗎」 這樣的廣告, 無需理會!

[上一章](https://www.novel543.com/0906627296/8096_1835.html)|[目錄](https://www.novel543.com/0906627296/dir)|[下一章](https://www.novel543.com/0906627296/8096_1837.html)

![Image 1](https://content.ad2iction.com/mediascroll/ncrazy/images/nc-close-3.png)

*   目錄
*   設置
閱讀進度: 100%
確定 恢復默認
"""
    cleaned = chapter_utils.clean_jina_chapter_markdown(raw_jina)
    assert "夏辰和鱷王也在快速吸收這種全新的道韻。" in cleaned
    assert "URL Source:" not in cleaned
    assert "ad2iction.com" not in cleaned
    assert "溫馨提示" not in cleaned
    assert "上一章" not in cleaned
    assert "閱讀進度" not in cleaned


def test_write_chapter_file_strips_pagination_suffix_and_empty_title(tmp_path):
    profile = SimpleNamespace(
        slug="demo",
        translated_dir=str(tmp_path),
    )
    ctx = SimpleNamespace(
        profile=profile,
        logger=logging.getLogger("test"),
        url_to_catalog_item={
            "https://x/1840": {"number": 1840},
            "https://x/1409": {"number": 1409},
        },
    )

    pipeline._write_chapter_file(
        ctx,
        title="第1840章 登臨山路3！",
        chunk="# Chương 1840: Đường Lên Núi 3! (1/2)\n\nNội dung đầy đủ.",
        chap_url="https://x/1840",
        model_used="gemini-2.5-flash",
    )
    expected = tmp_path / "Chương 1840 - Đường Lên Núi 3_VI.md"
    assert expected.exists(), f"Files created: {[p.name for p in tmp_path.iterdir()]}"
    text = expected.read_text(encoding="utf-8")
    assert text.startswith("# Chương 1840: Đường Lên Núi 3!\n")
    assert "(1/2)" not in text

    # Tiêu đề trống không tạo tên file 'Chương 1409 - _VI.md' hay dấu ':' thừa
    pipeline._write_chapter_file(
        ctx,
        title="第1409章",
        chunk="# Chương 1409:\n\nNội dung chương 1409.",
        chap_url="https://x/1409",
        model_used="gemini-2.5-flash",
    )
    expected_empty = tmp_path / "Chương 1409_VI.md"
    assert expected_empty.exists()
    assert expected_empty.read_text(encoding="utf-8").startswith("# Chương 1409\n")


def test_finish_batch_does_not_advance_progress_past_failed_chapter(monkeypatch):
    progress_calls = []
    monkeypatch.setattr(
        pipeline,
        "update_profile_progress_safely",
        lambda slug, url, num: progress_calls.append((slug, url, num)),
    )
    profile = SimpleNamespace(
        slug="demo",
        last_chapter_number=1790,
        glossary={},
    )
    ctx = SimpleNamespace(
        args=SimpleNamespace(chapters=3),
        profile=profile,
        logger=logging.getLogger("test"),
        translated_count=1,
        catalog_active=True,
        catalog=[
            {"number": 1791, "url": "https://x/1791"},
            {"number": 1792, "url": "https://x/1792"},
            {"number": 1793, "url": "https://x/1793"},
        ],
        last_applied_summary_seq=-1,
        previous_summary="",
        background_tasks=set(),
        chapter_count=3,
        session_usage={"glossary_conflicts": []},
        report_progress=lambda *a, **kw: None,
    )

    # Chương thứ 2 (index=1, #1792) thất bại → chỉ được đẩy tiến độ đến #1791
    pipeline._finish_batch(
        ctx,
        batch_copy=[("ch1791", "a"), ("ch1792", "b"), ("ch1793", "c")],
        urls_copy=["https://x/1791", "https://x/1792", "https://x/1793"],
        new_glossary={},
        summary="sum",
        batch_seq=0,
        failed_indices={1},
    )
    assert progress_calls == [("demo", "https://x/1791", 1791)]

    # Chương đầu tiên (index=0) thất bại → KHÔNG gọi update_profile_progress_safely
    progress_calls.clear()
    pipeline._finish_batch(
        ctx,
        batch_copy=[("ch1792", "b"), ("ch1793", "c")],
        urls_copy=["https://x/1792", "https://x/1793"],
        new_glossary={},
        summary="sum",
        batch_seq=1,
        failed_indices={0},
    )
    assert progress_calls == []


def test_sync_via_worker_api_blocks_chapter_zero_and_source_error(tmp_path, monkeypatch):
    novels_dir = tmp_path / "novels" / "demo" / "translated"
    novels_dir.mkdir(parents=True)
    (novels_dir / "Chương 1567 - Lỗi chương_VI.md").write_text(
        "# Chương 1567: Lỗi chương\n\nLỗi chương, tạm thời không thể xem, có thể xem chương tiếp theo trước.\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("HACDAO_SYNC_KEY", "test-key")

    sent = []
    monkeypatch.setattr(
        "tools.sync_transport.send_chunk",
        lambda conn, payload, **kw: (sent.append(payload) or {"success": True}, conn),
    )

    ok_err = auto_check_novel.sync_via_worker_api(
        "demo",
        {"title": "Demo", "total_chapters": 1567},
        [{"number": 1567}],
        tmp_path,
    )
    assert ok_err is False
    assert sent == []

    ok_zero = auto_check_novel.sync_via_worker_api(
        "demo",
        {"title": "Demo", "total_chapters": 1567},
        [{"number": 0}],
        tmp_path,
    )
    assert ok_zero is False
    assert sent == []


def test_deduplicate_catalog_removes_zero_and_prefers_url_entry():
    raw = [
        {"number": 0, "title": "Gián điệp thê thảm"},
        {"number": 1342, "title": "Chương 1342 cũ", "filename": "a.md"},
        {"number": 1342, "title": "Chương 1342 mới", "original_title": "第1342章", "url": "https://x/1342"},
        {"number": 2, "title": "Chương 2", "url": "https://x/2"},
        {"number": 1, "title": "Chương 1", "url": "https://x/1"},
    ]
    cleaned, stats = audit_novel_chapters.deduplicate_catalog(raw)
    assert [c["number"] for c in cleaned] == [1, 2, 1342]
    assert cleaned[2]["url"] == "https://x/1342"
    assert stats == {"before": 5, "after": 3, "removed_invalid": 1, "removed_duplicates": 1}


def test_clean_chapter_overrides_stale_failed_file(tmp_path, monkeypatch):
    trans_dir = tmp_path / "novels" / "demo" / "translated"
    trans_dir.mkdir(parents=True)
    stale = trans_dir / "Chương 1547 - Lỗi Chương 1547_VI.md"
    stale.write_text(
        "# Chương 1547: Lỗi Chương 1547\n\nChương bị lỗi, tạm thời không thể xem, có thể đọc chương tiếp theo trước.\n",
        encoding="utf-8",
    )
    clean = trans_dir / "Chương 1547 - Chiến hỏa lại bùng nổ_VI.md"
    clean.write_text(
        "# Chương 1547: Chiến hỏa lại bùng nổ\n\n" + ("Nội dung thật dài đầy đủ. " * 100),
        encoding="utf-8",
    )

    # find_failed_chapters không được gắn cờ 1547 khi đã có bản sạch
    assert auto_check_novel.find_failed_chapters(trans_dir) == {}

    # sync_via_worker_api phải chọn đúng bản sạch để đồng bộ
    monkeypatch.setenv("HACDAO_SYNC_KEY", "test-key")
    sent = []
    monkeypatch.setattr(
        "tools.sync_transport.send_chunk",
        lambda conn, payload, **kw: (sent.append(payload) or {"success": True}, conn),
    )
    ok = auto_check_novel.sync_via_worker_api(
        "demo",
        {"title": "Demo", "total_chapters": 1547},
        [{"number": 1547}],
        tmp_path,
    )
    assert ok is True
    assert len(sent) == 1
    assert sent[0]["chapters"][0]["filename"] == "Chương 1547 - Chiến hỏa lại bùng nổ_VI.md"


def test_fetch_and_merge_paginated_chapter_detects_html_h1_even_when_rule_strips_title():
    import asyncio

    class _FakeScraper:
        def __init__(self):
            self.fetched_urls = []

        async def fetch_html(self, url):
            self.fetched_urls.append(url)
            if url.endswith("8096_1741.html"):
                return "<html><body><h1>第1745章 晉陞風雲！ (1/2)</h1><div id='content'>Phần 1 nội dung.</div></body></html>"
            if url.endswith("8096_1741_2.html"):
                return "<html><body><h1>第1745章 晉陞風雲！ (2/2)</h1><div id='content'>Phần 2 nội dung.</div></body></html>"
            return None

        def parse_content(self, html, url):
            # Giả lập RuleEngine đã xóa (1/2) khỏi title và không có next_url
            if url.endswith("8096_1741.html"):
                return "第1745章 晉陞風雲！", "Phần 1 nội dung.", None, "https://www.novel543.com/0906627296/8096_1742.html"
            return "第1745章 晉陞風雲！", "Phần 2 nội dung.", None, "https://www.novel543.com/0906627296/8096_1742.html"

    scraper = _FakeScraper()
    loop = asyncio.new_event_loop()
    try:
        res = loop.run_until_complete(
            pipeline.fetch_and_merge_paginated_chapter_async(
                scraper,
                "https://www.novel543.com/0906627296/8096_1741.html",
                logging.getLogger("test"),
            )
        )
    finally:
        loop.close()
    assert res is not None
    title, content, _, _ = res
    assert title == "第1745章 晉陞風雲！"
    assert "Phần 1 nội dung." in content
    assert "Phần 2 nội dung." in content
    assert scraper.fetched_urls == [
        "https://www.novel543.com/0906627296/8096_1741.html",
        "https://www.novel543.com/0906627296/8096_1741_2.html",
    ]
