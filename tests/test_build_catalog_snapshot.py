"""Test thuần cho tools/build_catalog_snapshot.py (không cần mạng/wrangler)."""
import json
import subprocess
from datetime import datetime, timezone

import pytest

from tools import build_catalog_snapshot as cat


NOVELS = [
    {"slug": "b-truyen", "title": "Bê Truyện", "author": "Tác Giả", "genre": "Tiên Hiệp, Hệ Thống",
     "status": "completed", "total_chapters": 100, "chapter_count": 0, "views": 5,
     "updated_at": "2026-11-30 10:00:00", "has_epub": 1, "rating_sum": 9, "rating_count": 2,
     "glossary_count": 3, "cover_url": "https://x/c.jpg"},
    {"slug": "a-truyen", "title": "A", "genre": "cultivation", "status": "ongoing",
     "total_chapters": 50, "chapter_count": 50, "views": 9, "updated_at": "2026-12-01T00:00:00Z",
     "has_epub": 0, "rating_sum": 0, "rating_count": 0, "glossary_count": 0},
    {"slug": "BAD SLUG", "title": "rác"},
]
NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)


def test_build_snapshot_rows_counts_stats():
    index, manifest = cat.build_snapshot(NOVELS, {"chapters": 7, "novels": 1}, NOW)
    assert index["fields"] == cat.INDEX_FIELDS
    assert [r[0] for r in index["rows"]] == ["a-truyen", "b-truyen"]  # sắp theo slug, bỏ slug hỏng
    b = dict(zip(index["fields"], index["rows"][1]))
    assert b["rating"] == 4.5 and b["has_epub"] == 1 and b["updated_at"] == 1796032800
    assert manifest["counts"]["all|0"] == 2
    assert manifest["counts"]["all|1"] == 1
    assert manifest["counts"]["completed|1"] == 1
    assert manifest["counts"]["ongoing|1"] == 0
    assert manifest["stats"] == {"total_novels": 2, "total_chapters": 150, "total_glossary": 3,
                                 "translated_chapters": 7, "translated_novels": 1}
    assert manifest["genres_raw"] == ["Tiên Hiệp, Hệ Thống", "cultivation"]
    assert manifest["index_key"] == f"catalog/index-{manifest['version']}.json"


def test_version_is_content_hash():
    _, m1 = cat.build_snapshot(NOVELS, {}, NOW)
    _, m2 = cat.build_snapshot(list(reversed(NOVELS)), {}, datetime(2027, 1, 1, tzinfo=timezone.utc))
    assert m1["version"] == m2["version"]  # thứ tự đầu vào / giờ tạo không đổi phiên bản
    changed = [dict(NOVELS[0], views=6)] + NOVELS[1:]
    _, m3 = cat.build_snapshot(changed, {}, NOW)
    assert m3["version"] != m1["version"]


def test_to_epoch_formats():
    assert cat.to_epoch("2026-12-01 00:00:00") == cat.to_epoch("2026-12-01T00:00:00Z")
    assert cat.to_epoch("") == 0
    assert cat.to_epoch("hỏng") == 0


def test_parse_wrangler_json_skips_log_lines():
    out = "⛅️ wrangler 4\nsome log\n" + json.dumps([{"results": [{"slug": "a"}]}])
    assert cat.rows_from_wrangler(cat.parse_wrangler_json(out)) == [{"slug": "a"}]


def _fake_runner(pages):
    calls = []

    def runner(args):
        calls.append(args)
        cmd_arg = next((a for a in args if a.startswith("--command=")), None)
        if cmd_arg is not None:
            sql = cmd_arg[len("--command="):]
        else:
            sql_file = next(a for a in args if a.startswith("--file="))[len("--file="):]
            sql = open(sql_file, encoding="utf-8").read()
        batch = pages.pop(0)
        if isinstance(batch, Exception):
            return subprocess.CompletedProcess(args, 1, "", str(batch))
        return subprocess.CompletedProcess(args, 0, json.dumps([{"results": batch}]), "")
    return runner, calls


def test_fetch_paginates_by_keyset():
    runner, calls = _fake_runner([[{"slug": "a"}, {"slug": "b"}], [{"slug": "c"}]])
    rows = cat.fetch_published_novels(runner, page_size=2)
    assert [r["slug"] for r in rows] == ["a", "b", "c"]
    assert len(calls) == 2
    assert "+published = 1" in next(a for a in calls[0] if a.startswith("--command="))


def test_fetch_uses_pk_index_without_temp_sort():
    import pathlib
    import sqlite3

    schema = pathlib.Path(__file__).resolve().parents[1] / "schema.sql"
    conn = sqlite3.connect(":memory:")
    conn.executescript(schema.read_text(encoding="utf-8"))
    plan = " | ".join(
        r[3] for r in conn.execute(
            "EXPLAIN QUERY PLAN SELECT slug FROM novels WHERE +published = 1 AND slug > '' ORDER BY slug LIMIT 5000"
        )
    )
    assert "sqlite_autoindex_novels_1" in plan
    assert "TEMP B-TREE" not in plan


def test_fetch_falls_back_without_chapter_count_column():
    runner, calls = _fake_runner([RuntimeError("no such column: chapter_count"), [{"slug": "a"}]])
    rows = cat.fetch_published_novels(runner, page_size=5)
    assert rows == [{"slug": "a"}]


def test_main_dry_run_from_json(tmp_path):
    src = tmp_path / "current.json"
    src.write_text(json.dumps([{"results": NOVELS[:2]}]), encoding="utf-8")
    out = tmp_path / "out"
    assert cat.main(["--from-json", str(src), "--dry-run", "--out-dir", str(out)]) == 0
    manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    index = json.loads((out / f"index-{manifest['version']}.json").read_text(encoding="utf-8"))
    assert len(index["rows"]) == 2


def test_main_refuses_cloud_write_without_flag(tmp_path, monkeypatch):
    monkeypatch.delenv("HACDAO_ALLOW_CLOUD_WRITES", raising=False)
    src = tmp_path / "current.json"
    src.write_text(json.dumps(NOVELS[:1]), encoding="utf-8")
    assert cat.main(["--from-json", str(src), "--out-dir", str(tmp_path / "o")]) == 2


@pytest.mark.parametrize("bad", ["x' OR 1=1 --", "A-Upper"])
def test_slug_guard(bad):
    assert not cat.SLUG_RE.match(bad)


def test_fetch_falls_back_without_tags_column():
    runner, calls = _fake_runner([RuntimeError("no such column: tags"), [{"slug": "a"}]])
    rows = cat.fetch_published_novels(runner, page_size=5)
    assert rows == [{"slug": "a"}]
    last_sql = next(a for a in calls[-1] if a.startswith("--command="))
    assert "'' AS tags" in last_sql


def test_snapshot_has_tags_field():
    novels = [dict(NOVELS[0], tags="Hệ Thống, Vô Sỉ")]
    index, _ = cat.build_snapshot(novels, {}, NOW)
    row = dict(zip(index["fields"], index["rows"][0]))
    assert row["tags"] == "Hệ Thống, Vô Sỉ"


def test_manifest_counts_clean_sitemap_authors():
    novels = [
        {"slug": "a1", "title": "A1", "author": "Thần Đông"},
        {"slug": "a2", "title": "A2", "author": "thần đông"},
        {"slug": "a3", "title": "A3", "author": "Nhĩ Căn"},
        {"slug": "a4", "title": "A4", "author": "Nhĩ Căn"},
        {"slug": "a5", "title": "A5", "author": "Chỉ Một Truyện"},
        {"slug": "a6", "title": "A6", "author": "Không rõ"},
        {"slug": "a7", "title": "A7", "author": "Không rõ"},
        {"slug": "a8", "title": "A8", "author": "Unknown"},
        {"slug": "a9", "title": "A9", "author": "Unknown"},
    ]
    _, manifest = cat.build_snapshot(novels, {}, NOW)
    assert manifest["total_authors"] == 2


def test_snapshot_includes_genre_seo_and_authors_index(tmp_path):
    novels = [
        {"slug": "tien-1", "title": "Tiên Nghịch", "author": "Nhĩ Căn", "genre": "Tiên Hiệp, Huyền Huyễn", "chapter_count": 120, "views": 5000, "updated_at": "2026-12-20 00:00:00"},
        {"slug": "tien-2", "title": "Cầu Ma", "author": "nhĩ căn", "genre": "Tiên Hiệp", "chapter_count": 0, "views": 9000, "updated_at": "2026-12-21 00:00:00"},
        {"slug": "junk-1", "title": "Vô Danh", "author": "Unknown", "genre": "Đô Thị", "chapter_count": 10, "views": 100},
    ]
    _, manifest = cat.build_snapshot(novels, {}, NOW)
    assert manifest["authors_key"] == f"catalog/authors-{manifest['version']}.json"
    assert manifest["genre_seo"]["tien-hiep"]["c"] == 2
    # Truyện có chương online (chapter_count > 0) được xếp trước truyện chỉ EPUB
    assert manifest["genre_seo"]["tien-hiep"]["t"][0][0] == "tien-1"
    authors_idx = cat.build_authors_index(novels, manifest["version"], manifest["generated_at"])
    assert "nhĩ căn" in authors_idx["authors"]
    assert "unknown" not in authors_idx["authors"]
    assert authors_idx["authors"]["nhĩ căn"]["c"] == 2
    assert authors_idx["authors"]["nhĩ căn"]["t"][0][0] == "tien-1"

    src = tmp_path / "src.json"
    src.write_text(json.dumps(novels), encoding="utf-8")
    out = tmp_path / "out"
    assert cat.main(["--from-json", str(src), "--dry-run", "--out-dir", str(out)]) == 0
    assert (out / f"authors-{manifest['version']}.json").exists()
