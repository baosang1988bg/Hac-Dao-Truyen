#!/usr/bin/env python3
"""
tools/chapter_notifier.py — Thông báo chương mới tự động sang Telegram / Discord
khi auto_check_novel.py đồng bộ thành công lên Cloudflare (opt-in theo biến môi trường).

Biến môi trường hỗ trợ (không đặt = bỏ qua im lặng, không bao giờ làm lỗi pipeline):
  - TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID : gửi bài vào Kênh / Nhóm Telegram
  - DISCORD_WEBHOOK_URL (hoặc NOTIFY_WEBHOOK_URL) : gửi tin vào kênh Discord
  - SITE_ORIGIN (mặc định https://hacdaotruyen.com)
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_SITE_ORIGIN = "https://hacdaotruyen.com"
UA = "HacDaoNotifier/1.0 (+https://hacdaotruyen.com)"


def build_chapter_url(
    slug: str,
    chapter_number: int,
    *,
    utm_source: str,
    utm_medium: str,
    base_url: str = DEFAULT_SITE_ORIGIN,
) -> str:
    origin = (base_url or DEFAULT_SITE_ORIGIN).rstrip("/")
    path = f"/novel/{urllib.parse.quote(slug)}/read/{int(chapter_number)}"
    qs = urllib.parse.urlencode({
        "utm_source": utm_source,
        "utm_medium": utm_medium,
        "utm_campaign": "new_chapter",
    })
    return f"{origin}{path}?{qs}"


def format_notification_text(
    slug: str,
    title: str,
    from_chapter: int,
    to_chapter: int,
    *,
    utm_source: str,
    utm_medium: str,
    base_url: str = DEFAULT_SITE_ORIGIN,
) -> str:
    read_url = build_chapter_url(
        slug,
        from_chapter,
        utm_source=utm_source,
        utm_medium=utm_medium,
        base_url=base_url,
    )
    if to_chapter > from_chapter:
        ch_label = f"Chương {from_chapter} – {to_chapter} ({to_chapter - from_chapter + 1} chương mới)"
    else:
        ch_label = f"Chương {to_chapter}"
    return (
        f"🔥 Chương mới trên Hắc Đạo Truyện!\n"
        f"📖 {title}\n"
        f"✨ {ch_label}\n"
        f"👉 Đọc ngay (không popup): {read_url}"
    )


def _post_json(url: str, payload: dict, timeout: int = 12) -> tuple[bool, str]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={"Content-Type": "application/json; charset=utf-8", "User-Agent": UA},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300, f"HTTP {resp.status}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}"
    except Exception as exc:
        return False, str(exc)


def notify_new_chapters(
    slug: str,
    title: str,
    from_chapter: int,
    to_chapter: int,
    *,
    base_url: str | None = None,
    post_fn=_post_json,
) -> dict[str, str]:
    """Gửi thông báo tới các kênh đã cấu hình; trả về dict {channel: status}."""
    origin = (base_url or os.getenv("SITE_ORIGIN") or DEFAULT_SITE_ORIGIN).strip()
    results: dict[str, str] = {}

    tg_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    tg_chat = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    if tg_token and tg_chat:
        text = format_notification_text(
            slug, title, from_chapter, to_chapter,
            utm_source="telegram", utm_medium="channel", base_url=origin,
        )
        ok, detail = post_fn(
            f"https://api.telegram.org/bot{tg_token}/sendMessage",
            {"chat_id": tg_chat, "text": text, "disable_web_page_preview": False},
        )
        results["telegram"] = "ok" if ok else f"error:{detail}"

    discord_url = (os.getenv("DISCORD_WEBHOOK_URL") or os.getenv("NOTIFY_WEBHOOK_URL") or "").strip()
    if discord_url.startswith("https://"):
        text = format_notification_text(
            slug, title, from_chapter, to_chapter,
            utm_source="discord", utm_medium="community", base_url=origin,
        )
        ok, detail = post_fn(discord_url, {"content": text})
        results["discord"] = "ok" if ok else f"error:{detail}"

    return results
