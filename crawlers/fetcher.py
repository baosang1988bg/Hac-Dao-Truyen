"""
crawlers/fetcher.py
-------------------
Bộ tải trang đa tầng nhanh & lịch sự cho tiểu thuyết Trung Quốc:
  1. HTTP async bằng `httpx` (~0.3–0.8s/trang cho 80-90% site HTML tĩnh)
  2. Tự nhận diện bảng mã (UTF-8 / GB18030 / GBK / Big5) bằng meta + charset_normalizer
  3. Bảo vệ SSRF trên MỌI hop redirect (`security_utils.validate_source_url`)
  4. Dùng chung `HostRateLimiter` + circuit breaker (lịch sự, không phá CAPTCHA)
  5. Tự leo thang sạch theo chuỗi `http -> playwright -> jina` khi cần
"""

from __future__ import annotations

import asyncio
import importlib.util
import re
import time
from dataclasses import dataclass
from typing import Awaitable, Callable
from urllib.parse import urljoin, urlparse

import httpx
from charset_normalizer import from_bytes as detect_charset_from_bytes
from fastapi import HTTPException

from security_utils import validate_source_url

_HAS_H2 = bool(importlib.util.find_spec("h2"))

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

BLOCK_KEYWORDS = (
    "cloudflare ray id",
    "attention required! | cloudflare",
    "checking your browser",
    "verify you are human",
    "access denied",
    "403 forbidden",
    "sorry, you have been blocked",
    "unusual traffic",
    "enable javascript and cookies",
    "just a moment...",
    "cf-browser-verification",
    "cf-turnstile",
)

_META_CHARSET_RE = re.compile(
    rb"""<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_\-]+)""",
    re.IGNORECASE,
)
_CONTENT_TYPE_CHARSET_RE = re.compile(r"charset\s*=\s*([A-Za-z0-9_\-]+)", re.IGNORECASE)

_CHARSET_ALIASES = {
    "gb2312": "gb18030",
    "gbk": "gb18030",
    "gb_2312": "gb18030",
    "gb_2312-80": "gb18030",
    "x-gbk": "gb18030",
    "big5-hkscs": "big5hkscs",
    "utf8": "utf-8",
}


def _normalize_charset_name(name: str | None) -> str | None:
    if not name:
        return None
    cleaned = name.strip().strip("\"'").lower()
    if not cleaned or cleaned == "auto":
        return None
    return _CHARSET_ALIASES.get(cleaned, cleaned)


def decode_html_bytes(
    raw: bytes,
    content_type: str = "",
    hint_charset: str = "auto",
) -> tuple[str, str]:
    """Giải mã bytes HTML sang str, trả `(html, detected_charset)`."""
    if not raw:
        return "", "utf-8"

    # 1. Hint từ SiteRule (nếu chỉ định cứng)
    explicit = _normalize_charset_name(hint_charset)
    if explicit:
        try:
            return raw.decode(explicit, errors="replace"), explicit
        except LookupError:
            pass

    # 2. Khai báo <meta charset=...> trong 4KB đầu hoặc header Content-Type
    head_sample = raw[:4096]
    meta_match = _META_CHARSET_RE.search(head_sample)
    header_match = _CONTENT_TYPE_CHARSET_RE.search(content_type or "")
    declared_candidates: list[str] = []
    if meta_match:
        cs = _normalize_charset_name(meta_match.group(1).decode("ascii", errors="ignore"))
        if cs:
            declared_candidates.append(cs)
    if header_match:
        cs = _normalize_charset_name(header_match.group(1))
        if cs and cs not in declared_candidates:
            declared_candidates.append(cs)

    for cs in declared_candidates:
        try:
            text = raw.decode(cs, errors="replace")
            # Chấp nhận nếu tỷ lệ ký tự lỗi thay thế rất thấp (< 2%)
            if text.count("\ufffd") <= max(2, int(len(text) * 0.02)):
                return text, cs
        except LookupError:
            continue

    # 3. Thử UTF-8 nghiêm ngặt (nhanh & chính xác cho phần lớn site hiện đại)
    try:
        return raw.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        pass

    # 4. Dùng charset_normalizer nhận diện (GB18030 / Big5 / ...)
    try:
        best = detect_charset_from_bytes(raw).best()
        if best is not None and best.encoding:
            cs = _normalize_charset_name(best.encoding) or best.encoding
            try:
                return raw.decode(cs, errors="replace"), cs
            except LookupError:
                return str(best), best.encoding
    except Exception:
        pass

    # 5. Fallback an toàn cho site Trung cũ: gb18030
    return raw.decode("gb18030", errors="replace"), "gb18030"


def detect_block_signal(html: str, status_code: int | None, url: str = "") -> bool:
    """Phát hiện dấu hiệu chặn bot/WAF/captcha thật từ response (tránh false-positive trên trang 200 lớn có script CDN)."""
    stripped = (html or "").strip()
    if status_code in (403, 429, 503):
        return True
    if len(stripped) < 300:
        return True
    if "qidian.com" in (url or "").lower() and "/majax/" not in (url or "").lower():
        return True
    # Trang challenge/captcha thực sự thường ngắn (< 35 KB); trang truyện bình thường 50-500 KB
    # có thể chứa chữ "cloudflare" từ cdnjs/analytics nên chỉ check từ khóa trên trang vừa/nhỏ.
    if status_code == 200 and len(stripped) > 35000:
        return False
    html_lower = stripped.lower()
    if any(k in html_lower for k in BLOCK_KEYWORDS):
        return True
    return False


@dataclass
class FetchResult:
    url: str
    final_url: str
    html: str | None
    status_code: int | None
    charset: str = "utf-8"
    fetcher_used: str = "http"
    elapsed_ms: int = 0
    blocked: bool = False
    error: str = ""

    @property
    def ok(self) -> bool:
        return bool(self.html) and not self.blocked


class UniversalFetcher:
    """Bộ tải HTTP async có SSRF guard ở mọi redirect hop, auto-charset và escalation."""

    def __init__(
        self,
        rate_limiter=None,
        user_agent: str = DEFAULT_USER_AGENT,
        timeout: float = 25.0,
        max_redirects: int = 5,
        url_validator: Callable[[str], None] | None = None,
        client_factory: Callable[..., httpx.AsyncClient] | None = None,
    ):
        self._rate_limiter = rate_limiter
        self.user_agent = user_agent
        self.timeout = timeout
        self.max_redirects = max_redirects
        self._url_validator = url_validator or validate_source_url
        self._client_factory = client_factory
        self._client: httpx.AsyncClient | None = None

    async def _is_url_safe(self, url: str) -> bool:
        try:
            await asyncio.to_thread(self._url_validator, url)
            return True
        except HTTPException as exc:
            print(f"[SSRF] Chặn URL không an toàn: {url} ({exc.detail})")
            return False
        except Exception as exc:
            print(f"[SSRF] Lỗi kiểm tra URL {url}: {exc}")
            return False

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            if self._client_factory is not None:
                self._client = self._client_factory()
            else:
                self._client = httpx.AsyncClient(
                    follow_redirects=False,
                    timeout=httpx.Timeout(self.timeout),
                    http2=_HAS_H2,
                )
        return self._client

    async def close(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
            self._client = None

    def _build_headers(self, url: str, extra: dict[str, str] | None = None) -> dict[str, str]:
        parsed = urlparse(url)
        origin = f"{parsed.scheme}://{parsed.netloc}/" if parsed.scheme and parsed.netloc else ""
        headers = {
            "User-Agent": self.user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,zh-TW;q=0.8,en;q=0.5",
            "Accept-Encoding": "gzip, deflate",
            "Upgrade-Insecure-Requests": "1",
        }
        if origin:
            headers["Referer"] = origin
        if extra:
            headers.update(extra)
        return headers

    async def fetch_http(
        self,
        url: str,
        charset_hint: str = "auto",
        headers: dict[str, str] | None = None,
    ) -> FetchResult:
        """Tải trang qua httpx, kiểm tra SSRF ở mọi redirect hop và tự decode charset."""
        t0 = time.monotonic()
        current_url = url

        if not await self._is_url_safe(current_url):
            return FetchResult(
                url=url, final_url=current_url, html=None, status_code=None,
                fetcher_used="http", blocked=True, error="SSRF blocked",
                elapsed_ms=int((time.monotonic() - t0) * 1000),
            )

        if self._rate_limiter is not None:
            try:
                await self._rate_limiter.wait(current_url)
            except Exception as exc:
                return FetchResult(
                    url=url, final_url=current_url, html=None, status_code=None,
                    fetcher_used="http", blocked=True, error=str(exc),
                    elapsed_ms=int((time.monotonic() - t0) * 1000),
                )

        client = self._get_client()
        last_status: int | None = None
        try:
            for hop in range(self.max_redirects + 1):
                resp = await client.get(current_url, headers=self._build_headers(current_url, headers))
                last_status = resp.status_code

                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location")
                    if not location:
                        break
                    next_url = urljoin(current_url, location)
                    if not await self._is_url_safe(next_url):
                        return FetchResult(
                            url=url, final_url=next_url, html=None, status_code=resp.status_code,
                            fetcher_used="http", blocked=True, error="SSRF blocked on redirect",
                            elapsed_ms=int((time.monotonic() - t0) * 1000),
                        )
                    current_url = next_url
                    if hop == self.max_redirects:
                        return FetchResult(
                            url=url, final_url=current_url, html=None, status_code=resp.status_code,
                            fetcher_used="http", blocked=False, error="Too many redirects",
                            elapsed_ms=int((time.monotonic() - t0) * 1000),
                        )
                    continue

                html, charset = decode_html_bytes(
                    resp.content,
                    content_type=resp.headers.get("content-type", ""),
                    hint_charset=charset_hint,
                )
                blocked = detect_block_signal(html, resp.status_code, current_url)
                is_error = resp.status_code >= 400
                if self._rate_limiter is not None:
                    if blocked or is_error:
                        self._rate_limiter.record_error(current_url, resp.status_code)
                    else:
                        self._rate_limiter.record_success(current_url)

                return FetchResult(
                    url=url,
                    final_url=current_url,
                    html=html if not is_error else html,
                    status_code=resp.status_code,
                    charset=charset,
                    fetcher_used="http",
                    elapsed_ms=int((time.monotonic() - t0) * 1000),
                    blocked=blocked or is_error,
                    error="" if not (blocked or is_error) else f"HTTP {resp.status_code} or blocked",
                )
        except Exception as exc:
            if self._rate_limiter is not None:
                self._rate_limiter.record_error(current_url, last_status)
            return FetchResult(
                url=url, final_url=current_url, html=None, status_code=last_status,
                fetcher_used="http", blocked=False, error=str(exc),
                elapsed_ms=int((time.monotonic() - t0) * 1000),
            )

        return FetchResult(
            url=url, final_url=current_url, html=None, status_code=last_status,
            fetcher_used="http", blocked=False, error="Empty HTTP response",
            elapsed_ms=int((time.monotonic() - t0) * 1000),
        )

    async def fetch(
        self,
        url: str,
        fetcher_chain: list[str] | None = None,
        charset_hint: str = "auto",
        playwright_fn: Callable[[str], Awaitable[str | None]] | None = None,
        jina_fn: Callable[[str], Awaitable[str | None]] | None = None,
        content_validator: Callable[[str], bool] | None = None,
    ) -> FetchResult:
        """Thử lần lượt các tầng trong `fetcher_chain` (mặc định http → playwright → jina)."""
        chain = fetcher_chain or ["http", "playwright", "jina"]
        last_result = FetchResult(url=url, final_url=url, html=None, status_code=None)

        for step in chain:
            t0 = time.monotonic()
            if step == "http":
                res = await self.fetch_http(url, charset_hint=charset_hint)
                last_result = res
                if res.ok and res.html:
                    if content_validator is None or content_validator(res.html):
                        return res
                    res.error = "HTTP HTML failed content validation (likely SPA/shell)"
                continue

            if step == "playwright" and playwright_fn is not None:
                try:
                    html = await playwright_fn(url)
                except Exception as exc:
                    last_result = FetchResult(
                        url=url, final_url=url, html=None, status_code=None,
                        fetcher_used="playwright", error=str(exc),
                        elapsed_ms=int((time.monotonic() - t0) * 1000),
                    )
                    continue
                if html and (content_validator is None or content_validator(html)):
                    return FetchResult(
                        url=url, final_url=url, html=html, status_code=200,
                        charset="utf-8", fetcher_used="playwright",
                        elapsed_ms=int((time.monotonic() - t0) * 1000),
                        blocked=False,
                    )
                last_result = FetchResult(
                    url=url, final_url=url, html=html, status_code=None,
                    fetcher_used="playwright", blocked=not bool(html),
                    elapsed_ms=int((time.monotonic() - t0) * 1000),
                )
                continue

            if step == "jina" and jina_fn is not None:
                try:
                    html = await jina_fn(url)
                except Exception as exc:
                    last_result = FetchResult(
                        url=url, final_url=url, html=None, status_code=None,
                        fetcher_used="jina", error=str(exc),
                        elapsed_ms=int((time.monotonic() - t0) * 1000),
                    )
                    continue
                if html:
                    return FetchResult(
                        url=url, final_url=url, html=html, status_code=200,
                        charset="utf-8", fetcher_used="jina",
                        elapsed_ms=int((time.monotonic() - t0) * 1000),
                        blocked=False,
                    )
                last_result = FetchResult(
                    url=url, final_url=url, html=None, status_code=None,
                    fetcher_used="jina", blocked=True,
                    elapsed_ms=int((time.monotonic() - t0) * 1000),
                )

        return last_result
