"""Unit tests cho crawlers/rule_schema.py & crawlers/rule_engine.py + validate toàn bộ 14 site rules."""

import json
from pathlib import Path

import pytest

from crawlers.rule_engine import RuleEngine, RuleRegistry, SOURCES_DIR, import_legado_source
from crawlers.rule_schema import SiteRule


def test_all_shipped_site_rules_are_valid_and_unique():
    files = sorted(SOURCES_DIR.glob("*.json"))
    assert len(files) >= 14, f"Cần ít nhất 14 site rule, hiện có {len(files)}"

    seen_ids = set()
    for fp in files:
        data = json.loads(fp.read_text(encoding="utf-8"))
        rule = SiteRule.from_dict(data)
        assert rule.id not in seen_ids, f"Trùng rule id: {rule.id}"
        seen_ids.add(rule.id)
        assert rule.domains, f"Rule {rule.id} thiếu domains"


def test_registry_matches_subdomains_and_aliases():
    reg = RuleRegistry()
    assert reg.match_url("https://www.twkan.com/book/12345/index.html").id == "twkan"
    assert reg.match_url("https://m.69shuba.tw/txt/123/456").id == "69shuba"
    assert reg.match_url("https://www.piaotia.com/html/1/1234/index.html").id == "piaotia"
    assert reg.match_url("https://www.xbanxia.com/books/12345.html").id == "xbanxia"
    assert reg.match_url("https://unknown-site-xyz.example.org/book/1").id if reg.match_url("https://unknown-site-xyz.example.org/book/1") else None is None


def test_rule_engine_parses_chapter_and_cleans_ads():
    engine = RuleEngine()
    html = """
    <html><body>
      <div class="txtnav">
        <h1>第10章 剑斩苍穹（1/2）</h1>
        <div class="txtinfo">作者：测试</div>
        <div class="txtad">广告内容请忽略</div>
        夜色深沉，林渊立于悬崖之巅，手中长剑嗡鸣作响。<br>
        远处传来阵阵兽吼，震彻山谷，灵气疯狂涌入丹田之中。<br>
        69shuba.com 请收藏本站最新章节
      </div>
      <a href="/txt/100/9">上一章</a>
      <a href="/txt/100/11">下一章</a>
    </body></html>
    """
    parsed = engine.parse_chapter(html, "https://www.69shuba.com/txt/100/10")
    assert parsed["rule_id"] == "69shuba"
    assert parsed["title"] == "第10章 剑斩苍穹"
    assert "夜色深沉" in parsed["content"]
    assert "广告内容" not in parsed["content"]
    assert "请收藏本站" not in parsed["content"]
    assert parsed["prev_url"] == "https://www.69shuba.com/txt/100/9"
    assert parsed["next_url"] == "https://www.69shuba.com/txt/100/11"


def test_rule_engine_parses_toc_and_dedupes_latest_prefix():
    engine = RuleEngine()
    html = """
    <html>
      <head>
        <meta property="og:novel:book_name" content="万界剑尊" />
        <meta property="og:novel:author" content="青莲剑客" />
      </head>
      <body>
        <div id="alllist">
          <ul>
            <li><a href="/txt/99/500">第500章 终局</a></li>
            <li><a href="/txt/99/499">第499章 决战</a></li>
            <li><a href="/txt/99/1">第1章 初入宗门</a></li>
            <li><a href="/txt/99/2">第2章 觉醒剑体</a></li>
            <li><a href="/txt/99/3">第3章 外门大比</a></li>
            <li><a href="/txt/99/4">第4章 剑气纵横</a></li>
            <li><a href="/txt/99/5">第5章 晋升内门</a></li>
            <li><a href="/txt/99/6">第6章 秘境开启</a></li>
            <li><a href="/txt/99/7">第7章 古剑残灵</a></li>
            <li><a href="/txt/99/8">第8章 突破筑基</a></li>
          </ul>
        </div>
      </body>
    </html>
    """
    meta = engine.parse_book_and_toc(html, "https://twkan.com/book/99/index.html")
    assert meta["title"] == "万界剑尊"
    assert meta["author"] == "青莲剑客"
    assert [c["number"] for c in meta["chapters"]][:3] == [1, 2, 3]
    assert len(meta["chapters"]) == 8


def test_import_legado_source_converts_css_and_rejects_js():
    legado = {
        "bookSourceName": "测试书源",
        "bookSourceUrl": "https://www.demo-novel.cc",
        "ruleBookInfo": {"name": "class.book-title@tag.h1@text", "author": "class.author@text"},
        "ruleToc": {"chapterList": "id.chapter-list@tag.li"},
        "ruleContent": {"content": "id.chapter-body@html"},
    }
    rule = import_legado_source(legado)
    assert rule.id == "demo_novel_cc"
    assert "demo-novel.cc" in rule.domains
    assert ".book-title h1" in rule.book_info.title
    assert "#chapter-body" in rule.chapter.content

    malicious = {
        "bookSourceName": "Bad",
        "bookSourceUrl": "https://evil.example.com",
        "ruleContent": {"content": "<js>eval('alert(1)')</js>"},
    }
    with pytest.raises(ValueError, match="JS"):
        import_legado_source(malicious)
