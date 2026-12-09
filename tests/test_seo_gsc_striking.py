"""Unit tests cho tools/seo_gsc_striking.py (phân tích CSV Google Search Console)."""
import json

import pytest

from tools import seo_gsc_striking as gsc


def test_load_gsc_csv_english_and_vietnamese_with_bom(tmp_path):
    en_csv = tmp_path / "Queries_en.csv"
    en_csv.write_text(
        "\ufeffTop queries,Clicks,Impressions,CTR,Position\n"
        "pham nhan tu tien,45,\"1,200\",3.75%,11.4\n"
        "dau pha thuong khung,5,800,0.63%,4.2\n",
        encoding="utf-8",
    )
    en_rows = gsc.load_gsc_csv(en_csv)
    assert len(en_rows) == 2
    assert en_rows[0].key == "pham nhan tu tien"
    assert en_rows[0].clicks == 45
    assert en_rows[0].impressions == 1200
    assert pytest.approx(en_rows[0].ctr, rel=1e-3) == 0.0375
    assert en_rows[0].position == 11.4

    vi_csv = tmp_path / "Queries_vi.csv"
    vi_csv.write_text(
        "\ufeffCụm từ tìm kiếm hàng đầu,Số lượt nhấp,Số lần hiển thị,CTR,Vị trí\n"
        "truyện tiên hiệp hay,12,600,\"2,0%\",\"14,5\"\n"
        "lãnh chúa cầu sinh,80,\"1.500\",\"5,33%\",\"3,1\"\n",
        encoding="utf-8",
    )
    vi_rows = gsc.load_gsc_csv(vi_csv)
    assert len(vi_rows) == 2
    assert vi_rows[0].impressions == 600
    assert pytest.approx(vi_rows[0].ctr, rel=1e-3) == 0.02
    assert vi_rows[0].position == 14.5
    assert vi_rows[1].impressions == 1500


def test_find_striking_distance_and_low_ctr():
    rows = [
        gsc.GscRow("top-1-good", 200, 1000, 0.20, 1.5),
        gsc.GscRow("top-4-low-ctr", 10, 900, 0.011, 4.0),
        gsc.GscRow("strike-high", 15, 1000, 0.015, 12.0),
        gsc.GscRow("strike-mid", 20, 400, 0.05, 9.5),
        gsc.GscRow("strike-tiny", 1, 10, 0.10, 10.0),
        gsc.GscRow("far-page-3", 0, 500, 0.0, 28.0),
    ]
    striking = gsc.find_striking_distance(rows, min_pos=8.0, max_pos=20.0, min_impressions=30)
    assert [r.key for r in striking] == ["strike-high", "strike-mid"]

    low_ctr = gsc.find_low_ctr(rows, max_pos=8.0, max_ctr=0.03, min_impressions=50)
    assert [r.key for r in low_ctr] == ["top-4-low-ctr"]


def test_find_cannibalization_detects_chapter_outranking_novel():
    pages = [
        gsc.GscRow("https://hacdaotruyen.com/novel/lanh-chua", 5, 100, 0.05, 14.0),
        gsc.GscRow("https://hacdaotruyen.com/novel/lanh-chua/read/1", 20, 350, 0.057, 9.0),
        gsc.GscRow("https://hacdaotruyen.com/novel/lanh-chua/read/2", 3, 50, 0.06, 15.0),
        gsc.GscRow("https://hacdaotruyen.com/novel/truyen-tot", 80, 900, 0.088, 3.0),
        gsc.GscRow("https://hacdaotruyen.com/novel/truyen-tot/read/1", 5, 100, 0.05, 12.0),
        gsc.GscRow("https://hacdaotruyen.com/epub", 40, 800, 0.05, 6.0),
    ]
    items = gsc.find_cannibalization(pages, min_chapter_impressions=30, min_chapter_share=0.5)
    assert len(items) == 1
    assert items[0].slug == "lanh-chua"
    assert items[0].chapter_impressions == 400
    assert items[0].novel_impressions == 100
    assert items[0].chapter_share == 0.8
    assert items[0].top_chapter_url.endswith("/novel/lanh-chua/read/1")


def test_audit_local_novels_flags_seo_issues(tmp_path):
    bad = tmp_path / "truyen-loi"
    bad.mkdir()
    (bad / "novel.json").write_text(json.dumps({
        "title": "凡人修仙传",
        "synopsis": "Quá ngắn",
        "cover_url": "",
        "author": "",
    }, ensure_ascii=False), encoding="utf-8")

    good = tmp_path / "truyen-chuan"
    good.mkdir()
    (good / "novel.json").write_text(json.dumps({
        "title": "Phàm Nhân Tu Tiên",
        "synopsis": "Hàn Lập vốn là một thiếu niên bình thường ở sơn thôn, cơ duyên xảo hợp bước chân vào con đường tu tiên đầy sóng gió và thử thách.",
        "cover_url": "https://cdn.example/cover.jpg",
        "author": "Vong Ngữ",
    }, ensure_ascii=False), encoding="utf-8")

    issues = gsc.audit_local_novels(["truyen-loi", "truyen-chuan", "khong-ton-tai"], tmp_path)
    assert len(issues) == 1
    assert issues[0].slug == "truyen-loi"
    joined = " | ".join(issues[0].issues)
    assert "chữ Hán" in joined
    assert "synopsis quá ngắn" in joined
    assert "cover_url" in joined
    assert "tác giả" in joined


def test_cli_markdown_and_json_output(tmp_path):
    q_csv = tmp_path / "Queries.csv"
    q_csv.write_text(
        "Top queries,Clicks,Impressions,CTR,Position\n"
        "truyen tien hiep,10,500,2%,11.2\n"
        "hac dao truyen,4,300,1.3%,3.5\n",
        encoding="utf-8",
    )
    p_csv = tmp_path / "Pages.csv"
    p_csv.write_text(
        "Top pages,Clicks,Impressions,CTR,Position\n"
        "https://hacdaotruyen.com/novel/demo,2,50,4%,12.5\n"
        "https://hacdaotruyen.com/novel/demo/read/1,10,200,5%,10.0\n",
        encoding="utf-8",
    )
    md_out = tmp_path / "report.md"
    assert gsc.main(["--queries", str(q_csv), "--pages", str(p_csv), "--output", str(md_out)]) == 0
    md = md_out.read_text(encoding="utf-8")
    assert "Striking Distance" in md
    assert "truyen tien hiep" in md
    assert "hac dao truyen" in md
    assert "Cannibalization" in md
    assert "`demo`" in md

    json_out = tmp_path / "report.json"
    assert gsc.main(["--queries", str(q_csv), "--pages", str(p_csv), "--json", "--output", str(json_out)]) == 0
    data = json.loads(json_out.read_text(encoding="utf-8"))
    assert len(data["striking_queries"]) == 1
    assert len(data["low_ctr_queries"]) == 1
    assert len(data["cannibalization"]) == 1
