from pathlib import Path
from tools.fix_chapter_titles_from_r2 import (
    discover_online_slugs,
    scan_novel,
    write_batched_sql,
)


def test_discover_and_scan_and_batch_sql(tmp_path: Path):
    def fake_get_json(url: str):
        if "/api/novels?" in url:
            return [
                {"slug": "truyen-a", "chapter_count": 3},
                {"slug": "epub-only", "chapter_count": 0},
            ]
        if url.endswith("/api/novels/truyen-a/chapters"):
            return [
                {"filename": "0001.md", "title": "0001_chuong 1 khoi dau", "chapter_number": 1},
                {"filename": "0002.md", "title": "0002_chuong 2 dot pha", "chapter_number": 2},
                {"filename": "0003.md", "title": "Chương 3: Đã có dấu sẵn", "chapter_number": 3},
            ]
        if url.endswith("/chapters/1"):
            return {"content": "# Chương 1: Khởi đầu mới\n\nNội dung tiếng Việt..."}
        if url.endswith("/chapters/2"):
            return {"content": "# Chương 2: Đột phá cảnh giới\n\nNội dung tiếng Việt..."}
        raise AssertionError(f"Unexpected URL: {url}")

    slugs = discover_online_slugs("https://hacdaotruyen.com", get_json=fake_get_json)
    assert slugs == ["truyen-a"]

    res = scan_novel("https://hacdaotruyen.com", "truyen-a", workers=2, get_json=fake_get_json)
    assert res["total_chapters"] == 3
    assert res["ugly_found"] == 2
    assert res["errors"] == 0
    assert [u["new_title"] for u in res["updates"]] == [
        "Chương 1: Khởi đầu mới",
        "Chương 2: Đột phá cảnh giới",
    ]

    out = write_batched_sql(res["updates"], ["truyen-a"], tmp_path, batch_size=1, prefix="batch")
    assert len(out["update_files"]) == 2
    assert len(out["rollback_files"]) == 2
    assert "Chương 1: Khởi đầu mới" in out["update_files"][0].read_text(encoding="utf-8")
    assert "0001_chuong 1 khoi dau" in out["rollback_files"][0].read_text(encoding="utf-8")
    refresh_sql = out["refresh_file"].read_text(encoding="utf-8")
    assert "UPDATE novels SET chapter_count =" in refresh_sql
    assert "'truyen-a'" in refresh_sql
