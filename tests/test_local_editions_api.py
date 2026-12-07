"""Unit tests cho local FastAPI multi-edition endpoints (/editions) khớp contract Cloudflare Worker."""

import json
from pathlib import Path
from fastapi.testclient import TestClient

import api


def _seed_convert_edition(tmp_path: Path, slug: str = "ci-demo", published: bool = True):
    ed_dir = tmp_path / "novels" / slug / "editions" / "convert"
    (ed_dir / "translated").mkdir(parents=True, exist_ok=True)
    (ed_dir / "edition.json").write_text(
        json.dumps({
            "name": "Bản Convert nhanh (VietPhrase)",
            "translator": "Hắc Đạo Convert",
            "kind": "convert",
            "license_note": "Tự động chuyển ngữ cục bộ",
            "published": published,
        }, ensure_ascii=False),
        encoding="utf-8",
    )
    (ed_dir / "translated" / "0001_chuong-1_VI.md").write_text(
        "# Chương 1: Khởi đầu (Convert)\n\nNội dung bản convert chương 1.",
        encoding="utf-8",
    )
    (ed_dir / "translated" / "0002_chuong-2_VI.md").write_text(
        "# Chương 2: Tiếp theo (Convert)\n\nNội dung bản convert chương 2.",
        encoding="utf-8",
    )


def test_local_editions_api_lists_and_reads_convert_edition(tmp_path):
    client = TestClient(api.app)

    # Trước khi có bản phụ → edition_count = 0, /editions chỉ có bản mặc định he-thong
    r0 = client.get("/api/novels/ci-demo")
    assert r0.status_code == 200
    assert r0.json()["edition_count"] == 0

    _seed_convert_edition(tmp_path, "ci-demo", published=True)

    r1 = client.get("/api/novels/ci-demo")
    assert r1.status_code == 200
    assert r1.json()["edition_count"] == 1

    r_ed = client.get("/api/novels/ci-demo/editions")
    assert r_ed.status_code == 200
    payload = r_ed.json()
    assert payload["default"] == "he-thong"
    assert [e["code"] for e in payload["editions"]] == ["he-thong", "convert"]
    assert payload["editions"][1]["kind"] == "convert"
    assert payload["editions"][1]["chapter_count"] == 2

    r_ch_list = client.get("/api/novels/ci-demo/editions/convert/chapters")
    assert r_ch_list.status_code == 200
    chapters = r_ch_list.json()
    assert [c["chapter_number"] for c in chapters] == [1, 2]

    r_ch1 = client.get("/api/novels/ci-demo/editions/convert/chapters/1")
    assert r_ch1.status_code == 200
    assert "Nội dung bản convert chương 1" in r_ch1.json()["content"]
    assert r_ch1.json()["version"]


def test_local_editions_api_hides_unpublished_and_rejects_bad_codes(tmp_path):
    _seed_convert_edition(tmp_path, "ci-demo", published=False)
    client = TestClient(api.app)

    assert client.get("/api/novels/ci-demo").json()["edition_count"] == 0
    assert client.get("/api/novels/ci-demo/editions/convert/chapters").status_code == 404
    assert client.get("/api/novels/ci-demo/editions/he-thong/chapters").status_code == 404
    assert client.get("/api/novels/ci-demo/editions/../bad/chapters").status_code in (400, 404)
