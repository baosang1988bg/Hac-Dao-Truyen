import pytest
from tools.publish_qa_gate import (
    check_chapter_vi,
    extract_clean_chapter_title,
    is_ugly_chapter_title,
)


def test_check_chapter_vi_passes_clean_vietnamese():
    text = (
        "# Chương 12: Trận chiến đêm trăng\n\n"
        "Đêm xuống, ánh trăng bạc phủ khắp đỉnh núi Thanh Vân. "
        "Lâm Hiên đứng lặng bên vách đá, trong lòng thầm tính toán từng bước đi sắp tới. "
        "Trận chiến ngày mai sẽ quyết định vận mệnh của cả tông môn, không thể sai sót dù chỉ một ly."
    )
    res = check_chapter_vi(text, title="Chương 12: Trận chiến đêm trăng", chapter_number=12)
    assert res["ok"] is True
    assert res["issues"] == []
    assert res["han_chars"] == 0
    assert res["vi_diacritic_ratio"] > 0.1


def test_check_chapter_vi_blocks_chinese_and_english_and_failed_marker():
    zh_text = "第一章 穿越重生。" + ("天地玄黄宇宙洪荒日月盈昃辰宿列张" * 10)
    r_zh = check_chapter_vi(zh_text, chapter_number=1)
    assert r_zh["ok"] is False
    assert any("han_chars" in i for i in r_zh["issues"])

    en_text = (
        "Chapter 1: The Beginning. "
        "It was a dark and stormy night in the northern mountains, and the hero walked silently "
        "through the ancient forest searching for the lost artifact of the old empire."
    ) * 2
    r_en = check_chapter_vi(en_text, chapter_number=1)
    assert r_en["ok"] is False
    assert any("not_vietnamese" in i for i in r_en["issues"])

    r_fail = check_chapter_vi("[Translation failed: quota] " + ("Nội dung tiếng Việt có dấu " * 15), chapter_number=1)
    assert r_fail["ok"] is False
    assert any("failed_marker" in i for i in r_fail["issues"])


def test_extract_clean_chapter_title_prefers_h1_and_cleans_ugly_fallback():
    md = "# Chương 1: Xuyên việt thành Vấn Tiên tông đệ tử (1/2)\n\nNội dung chương..."
    assert extract_clean_chapter_title(md, fallback_title="0001_chuong 1 xuyen viet") == (
        "Chương 1: Xuyên việt thành Vấn Tiên tông đệ tử"
    )
    assert extract_clean_chapter_title("Không có tiêu đề H1", fallback_title="0001_chuong 1 xuyen viet") == (
        "Chương 1: Xuyen viet"
    )
    assert is_ugly_chapter_title("0001_chuong 1 xuyen viet thanh van") is True
    assert is_ugly_chapter_title("Chương 1: Xuyên việt thành Vấn Tiên") is False
