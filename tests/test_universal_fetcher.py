"""Unit tests cho crawlers/fetcher.py — decode charset, SSRF redirect guard, escalation."""

import asyncio
import httpx
import pytest
from fastapi import HTTPException

from crawlers.fetcher import UniversalFetcher, decode_html_bytes, detect_block_signal
from scraper import HostRateLimiter


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_decode_html_bytes_handles_utf8_gb18030_and_big5():
    sample_cn = "<html><head><meta charset='gbk'></head><body><h1>第一章 灵气复苏</h1><p>天地初开，灵气复苏。</p></body></html>"
    raw_gbk = sample_cn.encode("gb18030")
    text, cs = decode_html_bytes(raw_gbk)
    assert "第一章 灵气复苏" in text
    assert cs == "gb18030"

    sample_tw = "<html><head><meta charset='big5'></head><body><h1>第一章 繁體測試</h1></body></html>"
    raw_big5 = sample_tw.encode("big5")
    text_tw, cs_tw = decode_html_bytes(raw_big5)
    assert "繁體測試" in text_tw
    assert "big5" in cs_tw

    sample_utf8 = "<html><body><h1>第一章 现代都市</h1><p>普通测试内容。</p></body></html>".encode("utf-8")
    text_u, cs_u = decode_html_bytes(sample_utf8)
    assert "第一章 现代都市" in text_u
    assert cs_u == "utf-8"


def test_decode_html_bytes_auto_detects_gbk_without_meta():
    raw = ("<html><body><div id='content'>" + "修仙世界风云变幻，少年踏上长生之路。" * 20 + "</div></body></html>").encode("gb18030")
    text, cs = decode_html_bytes(raw)
    assert "修仙世界风云变幻" in text
    assert cs != "utf-8"


def test_fetch_http_blocks_ssrf_on_redirect_hop():
    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://public.example.com/start":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1:8080/secret"})
        return httpx.Response(200, text="should never reach")

    def fake_validator(url: str):
        if "127.0.0.1" in url:
            raise HTTPException(status_code=400, detail="Internal IP blocked")

    transport = httpx.MockTransport(handler)
    fetcher = UniversalFetcher(
        rate_limiter=HostRateLimiter(min_interval=0),
        url_validator=fake_validator,
        client_factory=lambda: httpx.AsyncClient(transport=transport, follow_redirects=False),
    )

    res = _run(fetcher.fetch_http("https://public.example.com/start"))
    _run(fetcher.close())

    assert res.ok is False
    assert res.blocked is True
    assert "SSRF" in res.error


def test_fetch_escalates_from_http_to_playwright_to_jina():
    body_blocked = "<html><body>Attention Required! Cloudflare Ray ID</body></html>"
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append("http")
        return httpx.Response(403, text=body_blocked)

    transport = httpx.MockTransport(handler)
    fetcher = UniversalFetcher(
        rate_limiter=HostRateLimiter(min_interval=0),
        url_validator=lambda _url: None,
        client_factory=lambda: httpx.AsyncClient(transport=transport, follow_redirects=False),
    )

    async def fake_pw(url):
        calls.append("playwright")
        return None

    async def fake_jina(url):
        calls.append("jina")
        return "<html><body><h1>第一章</h1><div id='content'>" + "这是正文内容。" * 40 + "</div></body></html>"

    res = _run(
        fetcher.fetch(
            "https://blocked.example.com/1.html",
            fetcher_chain=["http", "playwright", "jina"],
            playwright_fn=fake_pw,
            jina_fn=fake_jina,
        )
    )
    _run(fetcher.close())

    assert calls == ["http", "playwright", "jina"]
    assert res.ok is True
    assert res.fetcher_used == "jina"
    assert "这是正文内容" in (res.html or "")


def test_detect_block_signal_flags_403_and_short_pages():
    assert detect_block_signal("<html></html>", 200, "https://example.com") is True
    assert detect_block_signal("x" * 1000, 403, "https://example.com") is True
    assert detect_block_signal("<html><body>" + "正常章节内容" * 100 + "</body></html>", 200, "https://example.com") is False
    # Trang HTTP 200 lớn có script cdnjs.cloudflare.com KHÔNG được báo nhầm là bị chặn
    large_normal_html = (
        "<html><head><script src='https://cdnjs.cloudflare.com/ajax/libs/jquery/3.6.0/jquery.min.js'></script></head>"
        "<body>" + "傲世九重天正常小说内容。" * 4000 + "</body></html>"
    )
    assert detect_block_signal(large_normal_html, 200, "https://www.piaotia.com/html/1/1705/index.html") is False
