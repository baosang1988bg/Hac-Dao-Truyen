"""Unit tests for chapter_notifier, failed_chapters.json retry recovery, QA gate classical citations, and Gutenberg multi-line splitter."""
import json
from pathlib import Path

from tools.chapter_notifier import build_chapter_url, format_notification_text, notify_new_chapters
from tools.crawl_gutenberg import split_gutenberg_chapters
from tools.publish_qa_gate import check_chapter_vi
from tools import auto_check_novel


def test_chapter_notifier_builds_utm_and_sends_opt_in(monkeypatch):
    url = build_chapter_url("lanh-chua", 1566, utm_source="telegram", utm_medium="channel")
    assert url == "https://hacdaotruyen.com/novel/lanh-chua/read/1566?utm_source=telegram&utm_medium=channel&utm_campaign=new_chapter"

    txt = format_notification_text("lanh-chua", "Lãnh Chúa Cầu Sinh", 1565, 1566, utm_source="telegram", utm_medium="channel")
    assert "Chương 1565 – 1566 (2 chương mới)" in txt
    assert "utm_source=telegram" in txt

    # Silent no-op when env vars are absent
    for k in ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "DISCORD_WEBHOOK_URL", "NOTIFY_WEBHOOK_URL"):
        monkeypatch.delenv(k, raising=False)
    calls = []
    res = notify_new_chapters("lanh-chua", "Lãnh Chúa", 1, 1, post_fn=lambda u, p: (calls.append((u, p)) or (True, "HTTP 200")))
    assert res == {}
    assert calls == []

    # Sends both Telegram & Discord when configured
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:ABC")
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "@hacdaotruyen")
    monkeypatch.setenv("DISCORD_WEBHOOK_URL", "https://discord.com/api/webhooks/1/tok")
    res = notify_new_chapters("lanh-chua", "Lãnh Chúa", 10, 11, post_fn=lambda u, p: (calls.append((u, p)) or (True, "HTTP 200")))
    assert res == {"telegram": "ok", "discord": "ok"}
    assert len(calls) == 2
    assert "api.telegram.org/bot123:ABC/sendMessage" in calls[0][0]
    assert calls[1][0] == "https://discord.com/api/webhooks/1/tok"


def test_find_failed_from_log_recovers_missing_md(tmp_path):
    novel_dir = tmp_path / "demo"
    trans_dir = novel_dir / "translated"
    trans_dir.mkdir(parents=True)
    # Chapter 2 already has a clean translated file; Chapter 1 is missing its .md and stuck in failed_chapters.json
    (trans_dir / "Chương 2 - Sạch_VI.md").write_text("# Chương 2: Sạch\n\n" + ("Nội dung tiếng Việt " * 30), encoding="utf-8")
    (novel_dir / "failed_chapters.json").write_text(json.dumps([
        {"url": "https://src.example/1.html", "title": "第1章 Lỗi", "error": "[Translation failed]"},
        {"url": "https://src.example/2.html", "title": "第2章 Đã sửa", "error": "[Translation failed]"},
    ]), encoding="utf-8")
    catalog = [
        {"number": 1, "url": "https://src.example/1.html"},
        {"number": 2, "url": "https://src.example/2.html"},
    ]
    found = auto_check_novel.find_failed_from_log(novel_dir, catalog, trans_dir)
    assert found == {1: "https://src.example/1.html"}


def test_qa_gate_allows_classical_vietnamese_han_citations_but_blocks_untranslated():
    classical = ("Việt Nam Sử Lược ghi chép triều đại xưa rất kỹ lưỡng và rõ ràng. " * 25) + " (Nguyên văn Hán tự: 越南史略陳仲金著大越史記全書二十四字)"
    res = check_chapter_vi(classical, title="Chương 10: Nhà Tiền Lý", chapter_number=10)
    assert res["ok"] is True

    # Untranslated Chinese (> 5% Han chars) is still strictly blocked
    bad_zh = ("Đây là đoạn dịch dở. " * 5) + ("这是一段完全没有翻译的中文原文内容需要被拦截" * 8)
    res_bad = check_chapter_vi(bad_zh, title="Chương 11", chapter_number=11)
    assert res_bad["ok"] is False


def test_gutenberg_splitter_handles_multiline_headings_and_roman_only():
    body = (
        "CONTENTS\n\nCHAPTER I.\nFIRST\n\nCHAPTER II.\nSECOND\n\nCHAPTER III.\nTHIRD\n\n\n"
        "CHAPTER I.\nCONCERNING THINGS THAT WRAP\nACROSS TWO LINES\n\n" + ("Word " * 120) + "\n\n"
        "CHAPTER II.\nSECOND TITLE\n\n" + ("Another " * 120)
    )
    chs = split_gutenberg_chapters(body)
    assert len(chs) == 2
    assert "CHAPTER I." in chs[0]["title"]
    assert "ACROSS TWO LINES" in chs[0]["title"]

    roman_body = (
        "I.\nIntroduction\n\n" + ("Time " * 150) + "\n\n"
        "II.\nThe Machine\n\n" + ("Machine " * 150) + "\n\n"
        "III.\nReturn\n\n" + ("Return " * 150)
    )
    rchs = split_gutenberg_chapters(roman_body)
    assert len(rchs) == 3
    assert rchs[0]["title"] == "I. Introduction"
