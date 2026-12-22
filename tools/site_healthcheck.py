#!/usr/bin/env python3
"""
Giám sát sức khoẻ production tự động (chỉ đọc, 0 ghi D1/R2):
1. Kiểm tra các API cốt lõi: /api/version, /api/stats, /api/novels, /api/updates, /api/config.
2. Kiểm tra ảnh bìa của top truyện có chương đọc online (trực tiếp hoặc /api/covers/:slug).
3. Lấy mẫu các chương mới nhất từ /api/updates và kiểm duyệt chất lượng tiếng Việt
   bằng tools/publish_qa_gate.py (chặn chương rỗng, sót chữ Hán, sai ngôn ngữ).
4. In báo cáo Markdown (tương thích GITHUB_STEP_SUMMARY) và tuỳ chọn gửi cảnh báo
   qua POST /api/feedback tới lienhe@hacdaotruyen.com khi phát hiện lỗi.

Cách dùng:
  python3 tools/site_healthcheck.py --base-url https://hacdaotruyen.com
  python3 tools/site_healthcheck.py --base-url https://hacdaotruyen.com --alert-feedback
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.publish_qa_gate import check_chapter_vi  # noqa: E402

DEFAULT_BASE_URL = "https://hacdaotruyen.com"
UA = "HacDaoHealthcheck/1.0 (+https://hacdaotruyen.com)"


def http_get_json(url: str, timeout: int = 15) -> tuple[int, dict | list | None, str]:
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw), ""
    except urllib.error.HTTPError as e:
        return e.code, None, f"HTTP {e.code}"
    except Exception as e:
        return 0, None, str(e)


def http_check_image(url: str, timeout: int = 15) -> tuple[int, str, str]:
    req = urllib.request.Request(
        url,
        headers={"Accept": "image/avif,image/webp,image/*,*/*;q=0.8", "User-Agent": UA},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            ctype = resp.headers.get("Content-Type", "")
            resp.read(64)
            return resp.status, ctype, ""
    except urllib.error.HTTPError as e:
        return e.code, "", f"HTTP {e.code}"
    except Exception as e:
        return 0, "", str(e)


def send_feedback_alert(base_url: str, report_text: str, timeout: int = 15) -> tuple[bool, str]:
    url = f"{base_url.rstrip('/')}/api/feedback"
    payload = json.dumps({
        "topic": "bug",
        "subject": "Cảnh báo Healthcheck tự động phát hiện lỗi trên hacdaotruyen.com",
        "sender_name": "Hắc Đạo Healthcheck Bot",
        "page_url": base_url,
        "message": report_text[:1950],
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json", "User-Agent": UA},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300, f"HTTP {resp.status}"
    except urllib.error.HTTPError as e:
        return False, f"HTTP {e.code}"
    except Exception as e:
        return False, str(e)


def run_healthcheck(
    base_url: str = DEFAULT_BASE_URL,
    max_covers: int = 5,
    max_chapters: int = 3,
    get_json=http_get_json,
    check_image=http_check_image,
    get_cf_usage=None,
) -> dict:
    base = base_url.rstrip("/")
    errors: list[str] = []
    warnings: list[str] = []
    checks: list[dict] = []

    # 1. Core API endpoints
    novels_data = None
    updates_data = None
    for ep in ("/api/version", "/api/stats", "/api/config", "/api/novels?sort=chapter_count&limit=10", "/api/updates"):
        status, data, err = get_json(f"{base}{ep}")
        ok = status == 200 and data is not None
        checks.append({"name": f"GET {ep}", "ok": ok, "detail": "200 OK" if ok else (err or f"HTTP {status}")})
        if not ok:
            errors.append(f"API {ep} lỗi: {err or f'HTTP {status}'}")
        if ep.startswith("/api/novels"):
            novels_data = data
        elif ep == "/api/updates":
            updates_data = data

    # 2. Cover images of top online novels
    novel_items = []
    if isinstance(novels_data, list):
        novel_items = novels_data
    elif isinstance(novels_data, dict):
        novel_items = novels_data.get("novels") or novels_data.get("items") or []

    checked_covers = 0
    for n in novel_items:
        if checked_covers >= max_covers:
            break
        cover = str(n.get("cover_url") or "").strip()
        if not cover:
            continue
        checked_covers += 1
        target = f"{base}{cover}" if cover.startswith("/") else cover
        status, ctype, err = check_image(target)
        ok = status == 200 and "image/" in ctype.lower()
        checks.append({
            "name": f"Cover {n.get('slug')}",
            "ok": ok,
            "detail": f"200 ({ctype})" if ok else (err or f"HTTP {status} {ctype}".strip()),
        })
        if not ok:
            errors.append(f"Ảnh bìa '{n.get('slug')}' lỗi ({target}): {err or f'HTTP {status}'}")

    # 3. Sample latest chapters from /api/updates and run Vietnamese QA gate
    update_items = []
    if isinstance(updates_data, dict):
        update_items = updates_data.get("items") or []
    elif isinstance(updates_data, list):
        update_items = updates_data

    seen_samples: set[tuple[str, int]] = set()
    checked_chapters = 0
    for item in update_items:
        if checked_chapters >= max_chapters:
            break
        slug = str(item.get("slug") or "").strip()
        ch_num = item.get("to_chapter") or item.get("chapter_number")
        if not slug or not ch_num:
            continue
        key = (slug, int(ch_num))
        if key in seen_samples:
            continue
        seen_samples.add(key)
        checked_chapters += 1
        ch_url = f"{base}/api/novels/{urllib.parse.quote(slug)}/chapters/{int(ch_num)}"
        status, ch_data, err = get_json(ch_url)
        if status != 200 or not isinstance(ch_data, dict):
            msg = f"Chương {slug} #{ch_num} không tải được: {err or f'HTTP {status}'}"
            checks.append({"name": f"Chapter {slug} #{ch_num}", "ok": False, "detail": msg})
            errors.append(msg)
            continue
        qa = check_chapter_vi(ch_data.get("content") or "", title=ch_data.get("title") or "", chapter_number=int(ch_num))
        checks.append({
            "name": f"Chapter {slug} #{ch_num}",
            "ok": qa["ok"],
            "detail": f"VN OK ({qa['length']} ký tự, han={qa['han_chars']})" if qa["ok"] else "; ".join(qa["issues"]),
        })
        if not qa["ok"]:
            errors.append(f"Chương {slug} #{ch_num} không đạt kiểm duyệt tiếng Việt: {'; '.join(qa['issues'])}")

    if checked_chapters == 0:
        warnings.append("Không có chương mới trong /api/updates để lấy mẫu kiểm duyệt.")

    # 4. Cloudflare D1 rows_read guard (tuỳ chọn khi có HACDAO_CF_ANALYTICS_TOKEN)
    cf_usage = None
    if callable(get_cf_usage):
        cf_usage = get_cf_usage()
    elif os.getenv("HACDAO_CF_ANALYTICS_TOKEN") and os.getenv("HACDAO_CF_ACCOUNT_ID"):
        try:
            from tools.sync_budget import real_usage_from_env
            cf_usage = real_usage_from_env()
        except Exception as exc:
            warnings.append(f"Không đọc được Cloudflare Analytics: {exc}")

    if isinstance(cf_usage, dict) and "d1_rows_read_day" in cf_usage:
        reads = int(cf_usage.get("d1_rows_read_day") or 0)
        limit = 5_000_000
        pct = reads / limit * 100.0
        ok_read = pct < 90.0
        checks.append({
            "name": "Cloudflare D1 rows_read (ngày)",
            "ok": ok_read,
            "detail": f"{reads:,} / {limit:,} ({pct:.1f}%)",
        })
        if pct >= 90.0:
            errors.append(f"D1 rows_read chạm ngưỡng nguy hiểm {pct:.1f}% ({reads:,}/{limit:,}) — nguy cơ khoá đọc 500!")
        elif pct >= 75.0:
            warnings.append(f"D1 rows_read hôm nay đã đạt {pct:.1f}% ({reads:,}/{limit:,}) — tránh chạy quét D1 nặng trước 07:00 VN.")

    vn_now = datetime.now(timezone(timedelta(hours=7))).strftime("%Y-%m-%d %H:%M:%S VN")
    return {
        "ok": len(errors) == 0,
        "checked_at": vn_now,
        "base_url": base,
        "checks": checks,
        "errors": errors,
        "warnings": warnings,
    }


def format_markdown(report: dict) -> str:
    icon = "✅" if report["ok"] else "❌"
    lines = [
        f"## {icon} Site Healthcheck — {report['base_url']} ({report['checked_at']})",
        "",
        "| Hạng mục | Trạng thái | Chi tiết |",
        "|---|---|---|",
    ]
    for c in report["checks"]:
        st = "✅ PASS" if c["ok"] else "❌ FAIL"
        lines.append(f"| `{c['name']}` | {st} | {c['detail']} |")
    if report["warnings"]:
        lines.append("")
        lines.append("**Cảnh báo:**")
        for w in report["warnings"]:
            lines.append(f"- ⚠️ {w}")
    if report["errors"]:
        lines.append("")
        lines.append("**Lỗi cần xử lý:**")
        for e in report["errors"]:
            lines.append(f"- ❌ {e}")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Kiểm tra sức khoẻ production Hắc Đạo Truyện")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--max-covers", type=int, default=5)
    parser.add_argument("--max-chapters", type=int, default=3)
    parser.add_argument("--alert-feedback", action="store_true", help="Gửi cảnh báo qua POST /api/feedback nếu có lỗi")
    args = parser.parse_args()

    report = run_healthcheck(
        base_url=args.base_url,
        max_covers=args.max_covers,
        max_chapters=args.max_chapters,
    )
    md = format_markdown(report)
    print(md)

    summary_path = os.getenv("GITHUB_STEP_SUMMARY")
    if summary_path:
        try:
            with open(summary_path, "a", encoding="utf-8") as f:
                f.write(md)
        except Exception:
            pass

    if not report["ok"] and args.alert_feedback:
        alert_body = "\n".join([f"Thời gian: {report['checked_at']}", *report["errors"]])
        sent, detail = send_feedback_alert(args.base_url, alert_body)
        print(f"Gửi cảnh báo email qua /api/feedback: {'OK' if sent else 'FAIL'} ({detail})")

    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
