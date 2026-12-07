"""Unit tests cho crawlers/rule_generator.py — DOM skeleton, AI rule generation & self-verification."""

import asyncio
import json

from crawlers.rule_generator import extract_dom_skeleton, generate_site_rule


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


_SAMPLE_TOC_HTML = """
<html>
  <head>
    <script>var bad = 1;</script>
    <style>.a { color: red; }</style>
    <meta property="og:novel:book_name" content="太虚剑帝" />
    <meta property="og:novel:author" content="长风" />
  </head>
  <body>
    <h1 class="book-title">太虚剑帝</h1>
    <ul id="my-toc">
      <li><a href="/book/88/1.html">第1章 初出茅庐</a></li>
      <li><a href="/book/88/2.html">第2章 剑鸣山谷</a></li>
      <li><a href="/book/88/3.html">第3章 宗门大比</a></li>
      <li><a href="/book/88/4.html">第4章 突破境界</a></li>
    </ul>
  </body>
</html>
"""

_SAMPLE_CH_HTML = """
<html>
  <body>
    <h1 class="ch-head">第1章 初出茅庐</h1>
    <div id="my-chapter-body">
      <p>清晨薄雾缭绕，山巅之上一名青衫少年静坐如松，呼吸吐纳之间隐有风雷之声回荡四周。</p>
      <p>他缓缓睁开双眸，手握古朴长剑轻轻一挥，凌厉剑气顿时劈开前方数丈云雾，惊起林间飞鸟无数。</p>
      <p>今日正是外门考核之日，少年收剑起身，目光坚定地踏上通往主峰的青石阶梯。</p>
    </div>
  </body>
</html>
"""


def test_extract_dom_skeleton_strips_scripts_and_collapses_long_lists():
    big_ul = "<ul>" + "".join(f"<li><a href='/c/{i}.html'>第{i}章</a></li>" for i in range(1, 30)) + "</ul>"
    html = f"<html><body><script>alert(1)</script><!-- secret -->{big_ul}</body></html>"
    skel = extract_dom_skeleton(html)
    assert "alert(1)" not in skel
    assert "secret" not in skel
    assert "more items" in skel
    assert len(skel) < len(html)


def test_generate_site_rule_verifies_and_saves_valid_json(tmp_path):
    class _FakeScraper:
        async def fetch_html(self, url):
            if url.endswith("/book/88/"):
                return _SAMPLE_TOC_HTML
            return _SAMPLE_CH_HTML

        async def close(self):
            pass

    def _fake_ai(_prompt):
        return json.dumps({
            "id": "newdemo",
            "name": "New Demo CN",
            "domains": ["newdemo.example.cn"],
            "fetcher": ["http", "playwright", "jina"],
            "charset": "utf-8",
            "book_info": {"title": [".book-title", "h1"], "author": ["meta[property='og:novel:author']"]},
            "toc": {"link_selectors": ["#my-toc li a"], "href_regex": "/book/\\d+/\\d+\\.html"},
            "chapter": {"title": [".ch-head", "h1"], "content": ["#my-chapter-body"]},
        })

    res = _run(
        generate_site_rule(
            toc_url="https://newdemo.example.cn/book/88/",
            dry_run=False,
            save_dir=tmp_path,
            scraper=_FakeScraper(),
            ai_callable=_fake_ai,
            min_chapters=3,
            min_content_chars=50,
        )
    )
    assert res["ok"] is True
    assert res["verification"]["toc_chapters"] == 4
    saved = tmp_path / "newdemo.json"
    assert saved.is_file()
    assert json.loads(saved.read_text(encoding="utf-8"))["id"] == "newdemo"


def test_generate_site_rule_does_not_save_when_verification_fails(tmp_path):
    class _FakeScraper:
        async def fetch_html(self, url):
            if url.endswith("/book/88/"):
                return _SAMPLE_TOC_HTML
            return "<html><body><div>短</div></body></html>"

        async def close(self):
            pass

    def _fake_ai(_prompt):
        return json.dumps({
            "id": "badsite",
            "name": "Bad Site",
            "domains": ["badsite.example.cn"],
            "toc": {"link_selectors": ["#does-not-exist a"]},
            "chapter": {"title": ["h1"], "content": ["#missing-body"]},
        })

    res = _run(
        generate_site_rule(
            toc_url="https://badsite.example.cn/book/88/",
            dry_run=False,
            save_dir=tmp_path,
            scraper=_FakeScraper(),
            ai_callable=_fake_ai,
            min_chapters=3,
            min_content_chars=80,
        )
    )
    assert res["ok"] is False
    assert res["rule_path"] is None
    assert not (tmp_path / "badsite.json").exists()
