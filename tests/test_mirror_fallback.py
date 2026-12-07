"""Unit tests cho Phase 4: NovelProfile.mirror_urls, source_finder mở rộng & auto_check multi-mirror failover."""

import urllib.request
from unittest.mock import MagicMock, patch

import novel_manager
import source_finder
from tools import auto_check_novel


def test_novel_profile_persists_mirror_urls_with_three_way_merge():
    p = novel_manager.load_novel("ci-demo")
    p.mirror_urls = ["https://twkan.com/book/99/index.html", "https://ixdzs8.com/read/99/"]
    p.active_source_url = "https://twkan.com/book/99/index.html"
    p.save()

    reloaded = novel_manager.load_novel("ci-demo")
    assert reloaded.mirror_urls == ["https://twkan.com/book/99/index.html", "https://ixdzs8.com/read/99/"]
    assert reloaded.active_source_url == "https://twkan.com/book/99/index.html"


def test_source_finder_recognizes_rule_registry_domains_and_optional_unknown():
    assert source_finder.detect_source("https://twkan.com/book/12345/index.html") == "twkan"
    assert source_finder.detect_source("https://www.piaotia.com/html/1/1234/index.html") == "piaotia"
    assert source_finder.detect_source("https://www.xbanxia.com/books/5566.html") == "xbanxia"

    ddg_html = """
    <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftwkan.com%2Fbook%2F999%2Findex.html">twkan</a>
    <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmystery-novel.cc%2Fbook%2F88%2F">unknown</a>
    <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fzhihu.com%2Fquestion%2F1">skip</a>
    """
    fake_resp = MagicMock()
    fake_resp.read.return_value = ddg_html.encode("utf-8")
    fake_resp.__enter__.return_value = fake_resp
    fake_resp.__exit__.return_value = False

    with patch.object(urllib.request, "urlopen", return_value=fake_resp):
        strict = source_finder.search_candidates("test", allow_unknown_domains=False)
        expanded = source_finder.search_candidates("test", allow_unknown_domains=True)

    assert [c["source"] for c in strict] == ["twkan"]
    assert [c["source"] for c in expanded] == ["twkan", "auto:mystery-novel.cc"]


def test_auto_check_multi_mirror_failover_switches_on_primary_error_or_stale(monkeypatch):
    def fake_fetch(url):
        if "primary-dead" in url:
            raise OSError("503 Service Unavailable")
        if "mirror-stale" in url:
            return [{"number": 10, "original_title": "第10章", "raw_title": "旧", "url": "https://mirror-stale/10"}]
        if "mirror-fresh" in url:
            return [
                {"number": 10, "original_title": "第10章", "raw_title": "旧", "url": "https://mirror-fresh/10"},
                {"number": 11, "original_title": "第11章 新征程", "raw_title": "新征程", "url": "https://mirror-fresh/11"},
            ]
        return []

    monkeypatch.setattr(auto_check_novel, "fetch_latest_chapters", fake_fetch)

    chapters, active_url = auto_check_novel.fetch_chapters_with_mirrors(
        primary_url="https://primary-dead.example.com/book/1/",
        mirror_urls=[
            "https://mirror-stale.example.com/book/1/",
            "https://mirror-fresh.example.com/book/1/",
        ],
        current_last_chapter=10,
    )
    assert active_url == "https://mirror-fresh.example.com/book/1/"
    assert [c["number"] for c in chapters] == [10, 11]
