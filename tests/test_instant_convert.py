"""Unit tests cho Phase 3: VietPhrase v2, build_phrases_dict, instant_convert + tương thích migrate_to_cloudflare."""

import asyncio
import json

import migrate_to_cloudflare as migrate
from tools.converter.build_phrases_dict import import_personal_dicts, parse_quicktranslator_file
from tools.converter.vietphrase import VietphraseConverter
from tools.instant_convert import convert_novel_range


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_vietphrase_uses_core_phrases_and_converts_title_and_name_map():
    conv = VietphraseConverter({"林渊": "Lâm Uyên", "青云宗": "Thanh Vân Tông"})
    assert conv.convert_title("第15章 突破筑基") == "Chương 15: Đột phá Trúc Cơ"
    assert conv.convert_title("第十二章 剑气纵横", chapter_number=12).startswith("Chương 12:")

    md, name_map = conv.convert_with_name_map(
        "林渊回到青云宗，微微一笑，说道：我们已经突破筑基境界！",
        chapter_title="Chương 15: Đột phá Trúc Cơ",
    )
    assert "# Chương 15: Đột phá Trúc Cơ" in md
    assert "Lâm Uyên" in md
    assert "Thanh Vân Tông" in md
    assert "mỉm cười" in md
    assert {"vi": "Lâm Uyên", "zh": "林渊"} in name_map


def test_import_personal_quicktranslator_dicts(tmp_path):
    vp_file = tmp_path / "VietPhrase.txt"
    names_file = tmp_path / "Names.txt"
    vp_file.write_text("无上大道=vô thượng đại đạo/đạo lớn vô thượng\n# comment\n", encoding="utf-8")
    names_file.write_text("林渊=Lâm Uyên Đại Đế\n", encoding="utf-8")

    parsed_vp = parse_quicktranslator_file(vp_file)
    assert parsed_vp == {"无上大道": "vô thượng đại đạo"}

    out_json = tmp_path / "local_phrases.json"
    merged = import_personal_dicts(vp_file, names_file, out_path=out_json)
    assert merged["无上大道"] == "vô thượng đại đạo"
    assert merged["林渊"] == "Lâm Uyên Đại Đế"
    assert json.loads(out_json.read_text(encoding="utf-8"))["林渊"] == "Lâm Uyên Đại Đế"


def test_instant_convert_from_raw_and_mock_scraper_is_sync_compatible(tmp_path):
    novels_root = tmp_path / "novels_custom"
    novel_dir = novels_root / "kiem-ton"
    (novel_dir / "text_raw").mkdir(parents=True)
    (novel_dir / "novel.json").write_text(
        json.dumps({"slug": "kiem-ton", "title": "Kiếm Tôn", "glossary": {"林渊": "Lâm Uyên"}}),
        encoding="utf-8",
    )
    (novel_dir / "catalog.json").write_text(
        json.dumps([
            {"number": 1, "title": "Chương 1", "original_title": "第1章 初入宗门", "url": "https://example.com/1.html"},
            {"number": 2, "title": "Chương 2", "original_title": "第2章 剑气纵横", "url": "https://example.com/2.html"},
        ]),
        encoding="utf-8",
    )
    # Chương 1 đã có sẵn raw trên đĩa; chương 2 sẽ crawl qua mock scraper
    (novel_dir / "text_raw" / "0001_ch1.txt").write_text(
        "第1章 初入宗门\n\n林渊微微一笑，走进宗门大殿。",
        encoding="utf-8",
    )

    class _FakeScraper:
        async def fetch_html(self, url):
            return "<html><body><h1>第2章 剑气纵横</h1><div id='content'>林渊拔出长剑，一道剑气冲天而起！</div></body></html>"

        def parse_content(self, html, url):
            return "第2章 剑气纵横", "林渊拔出长剑，一道剑气冲天而起！", None, None

        async def close(self):
            pass

    stats = _run(
        convert_novel_range(
            slug="kiem-ton",
            from_chapter=1,
            chapters=5,
            novels_base=novels_root,
            scraper=_FakeScraper(),
        )
    )
    assert stats["converted"] == 2
    assert stats["from_raw"] == 1
    assert stats["crawled"] == 1
    assert stats["failed"] == 0

    # Kiểm chứng 100% tương thích với migrate_to_cloudflare.load_edition()
    meta, chapters = migrate.load_edition("kiem-ton", "convert", novels_root)
    assert meta["code"] == "convert"
    assert meta["kind"] == "convert"
    assert [c["number"] for c in chapters] == [1, 2]
    assert "Lâm Uyên" in chapters[0]["content"]
    assert "Lâm Uyên" in chapters[1]["content"]
