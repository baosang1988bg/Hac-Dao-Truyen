#!/usr/bin/env python3
"""Phân tích dữ liệu Google Search Console CSV (Free Mode) cho Hắc Đạo Truyện.

Nhận file `Queries.csv` và/hoặc `Pages.csv` xuất trực tiếp từ Google Search Console
(hỗ trợ cả tiêu đề cột tiếng Anh lẫn tiếng Việt, UTF-8 BOM, dấu thập phân `,` hoặc `.`),
và xuất báo cáo Markdown (hoặc JSON) gồm 3 nhóm cơ hội SEO thực chiến:

1. Striking Distance (mặc định vị trí 8–20, hiển thị cao) — từ khóa sát trang 1.
2. Hiển thị cao – CTR thấp (vị trí <= 8 nhưng CTR < 3%) — cần tối ưu title/synopsis.
3. Cannibalization giữa `/novel/<slug>` và `/novel/<slug>/read/<N>` (khi truyền `--pages`).
4. (Tùy chọn `--novels-dir`) Kiểm tra sức khỏe `novel.json` local cho các truyện lọt top cơ hội.

Ví dụ:
    python3 tools/seo_gsc_striking.py --queries /tmp/Queries.csv --pages /tmp/Pages.csv
    python3 tools/seo_gsc_striking.py --queries /tmp/Queries.csv --novels-dir novels --output /tmp/seo_report.md
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Iterable
from urllib.parse import urlparse


# Ánh xạ tiêu đề cột GSC tiếng Anh + tiếng Việt về khóa chuẩn.
COLUMN_ALIASES: dict[str, tuple[str, ...]] = {
    "key": (
        "top queries", "query", "queries", "top pages", "page", "pages", "url",
        "cụm từ tìm kiếm hàng đầu", "cụm từ tìm kiếm", "truy vấn hàng đầu", "truy vấn",
        "trang hàng đầu", "trang",
    ),
    "clicks": ("clicks", "số lượt nhấp", "lượt nhấp", "nhấp"),
    "impressions": ("impressions", "số lần hiển thị", "lần hiển thị", "hiển thị"),
    "ctr": ("ctr", "tỷ lệ nhấp"),
    "position": ("position", "vị trí", "vị trí trung bình"),
}

NOVEL_URL_RE = re.compile(r"^/novel/([a-z0-9][a-z0-9-]{0,199})(?:/read/(\d{1,7}))?/?$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")


@dataclass(frozen=True)
class GscRow:
    key: str
    clicks: int
    impressions: int
    ctr: float       # 0.0 .. 1.0
    position: float

    @property
    def click_upside(self) -> float:
        """Ước lượng click tăng thêm nếu kéo CTR về tối thiểu 5% (hoặc +2% tối thiểu)."""
        target_gap = max(0.05 - self.ctr, 0.02)
        return round(self.impressions * target_gap, 1)


@dataclass(frozen=True)
class CannibalItem:
    slug: str
    novel_clicks: int
    novel_impressions: int
    novel_position: float | None
    chapter_clicks: int
    chapter_impressions: int
    top_chapter_url: str
    top_chapter_position: float
    chapter_share: float  # 0.0 .. 1.0


@dataclass(frozen=True)
class NovelHealthIssue:
    slug: str
    title: str
    issues: list[str]


def _parse_int(raw: str) -> int:
    """Phân tích cột số nguyên GSC (`Clicks`, `Impressions`): hỗ trợ ngăn cách hàng nghìn `,`, `.`, khoảng trắng."""
    text = str(raw or "").strip()
    if not text:
        return 0
    cleaned = re.sub(r"[\s\u00a0\u202f,._]", "", text)
    try:
        return int(cleaned)
    except ValueError:
        try:
            return int(round(_parse_decimal(text)))
        except ValueError:
            return 0


def _parse_decimal(raw: str) -> float:
    """Phân tích cột thập phân (`Position`, `CTR`): hỗ trợ cả dấu `.` (EN) và `,` (VI)."""
    text = str(raw or "").strip()
    if not text:
        return 0.0
    is_pct = text.endswith("%")
    if is_pct:
        text = text[:-1].strip()
    text = re.sub(r"[\s\u00a0\u202f]", "", text)
    if "," in text and "." in text:
        if text.rfind(",") > text.rfind("."):
            text = text.replace(".", "").replace(",", ".")
        else:
            text = text.replace(",", "")
    elif "," in text:
        text = text.replace(",", ".")
    try:
        val = float(text)
    except ValueError:
        return 0.0
    return val / 100.0 if is_pct else val


def _parse_ctr(raw: str) -> float:
    text = str(raw or "").strip()
    if not text:
        return 0.0
    val = _parse_decimal(text)
    # Nếu file lưu CTR dạng 2.5 (không có %) nhưng > 1.0 thì coi như phần trăm.
    if not text.endswith("%") and val > 1.0:
        val = val / 100.0
    return max(0.0, min(1.0, val))


def _resolve_columns(fieldnames: Iterable[str] | None) -> dict[str, str]:
    normalized: dict[str, str] = {}
    for name in fieldnames or []:
        clean = str(name or "").lstrip("\ufeff").strip().lower()
        if clean and clean not in normalized:
            normalized[clean] = name

    resolved: dict[str, str] = {}
    for canonical, aliases in COLUMN_ALIASES.items():
        for alias in aliases:
            if alias in normalized:
                resolved[canonical] = normalized[alias]
                break
    missing = [k for k in ("key", "clicks", "impressions", "position") if k not in resolved]
    if missing:
        raise ValueError(f"Thiếu cột GSC bắt buộc {missing}; các cột hiện có: {list(fieldnames or [])}")
    return resolved


def load_gsc_csv(path: Path) -> list[GscRow]:
    """Đọc file CSV xuất từ Google Search Console (hỗ trợ BOM, EN & VI)."""
    rows: list[GscRow] = []
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        cols = _resolve_columns(reader.fieldnames)
        for raw in reader:
            key = str(raw.get(cols["key"]) or "").strip()
            if not key:
                continue
            clicks = _parse_int(raw.get(cols["clicks"], "0"))
            impressions = _parse_int(raw.get(cols["impressions"], "0"))
            position = round(_parse_decimal(raw.get(cols["position"], "0")), 2)
            if "ctr" in cols and str(raw.get(cols["ctr"]) or "").strip():
                ctr = _parse_ctr(raw[cols["ctr"]])
            else:
                ctr = (clicks / impressions) if impressions > 0 else 0.0
            rows.append(GscRow(key=key, clicks=clicks, impressions=impressions, ctr=ctr, position=position))
    return rows


def find_striking_distance(
    rows: list[GscRow],
    *,
    min_pos: float = 8.0,
    max_pos: float = 20.0,
    min_impressions: int = 30,
    top: int = 25,
) -> list[GscRow]:
    candidates = [
        r for r in rows
        if min_pos <= r.position <= max_pos and r.impressions >= min_impressions
    ]
    candidates.sort(key=lambda r: (-r.click_upside, -r.impressions, r.position))
    return candidates[:top]


def find_low_ctr(
    rows: list[GscRow],
    *,
    max_pos: float = 8.0,
    max_ctr: float = 0.03,
    min_impressions: int = 50,
    top: int = 25,
) -> list[GscRow]:
    candidates = [
        r for r in rows
        if 0 < r.position <= max_pos and r.impressions >= min_impressions and r.ctr < max_ctr
    ]
    candidates.sort(key=lambda r: (-r.impressions, r.ctr, r.position))
    return candidates[:top]


def find_cannibalization(
    page_rows: list[GscRow],
    *,
    min_chapter_impressions: int = 30,
    min_chapter_share: float = 0.5,
    top: int = 20,
) -> list[CannibalItem]:
    """Phát hiện truyện mà trang đọc chương `/read/<N>` chiếm ưu thế hiển thị so với trang mục lục `/novel/<slug>`."""
    grouped: dict[str, dict] = {}
    for r in page_rows:
        parsed = urlparse(r.key)
        path = parsed.path if parsed.scheme else r.key.split("?", 1)[0]
        m = NOVEL_URL_RE.match(path)
        if not m:
            continue
        slug, chapter = m.group(1), m.group(2)
        slot = grouped.setdefault(slug, {
            "novel_clicks": 0, "novel_impressions": 0, "novel_pos_sum": 0.0, "novel_pos_w": 0,
            "ch_clicks": 0, "ch_impressions": 0, "top_ch": None,
        })
        if chapter is None:
            slot["novel_clicks"] += r.clicks
            slot["novel_impressions"] += r.impressions
            w = max(r.impressions, 1)
            slot["novel_pos_sum"] += r.position * w
            slot["novel_pos_w"] += w
        else:
            slot["ch_clicks"] += r.clicks
            slot["ch_impressions"] += r.impressions
            prev = slot["top_ch"]
            if prev is None or (r.impressions, r.clicks) > (prev.impressions, prev.clicks):
                slot["top_ch"] = r

    items: list[CannibalItem] = []
    for slug, s in grouped.items():
        total_imp = s["novel_impressions"] + s["ch_impressions"]
        if s["ch_impressions"] < min_chapter_impressions or total_imp <= 0 or s["top_ch"] is None:
            continue
        share = s["ch_impressions"] / total_imp
        if share < min_chapter_share:
            continue
        novel_pos = round(s["novel_pos_sum"] / s["novel_pos_w"], 2) if s["novel_pos_w"] > 0 else None
        items.append(CannibalItem(
            slug=slug,
            novel_clicks=s["novel_clicks"],
            novel_impressions=s["novel_impressions"],
            novel_position=novel_pos,
            chapter_clicks=s["ch_clicks"],
            chapter_impressions=s["ch_impressions"],
            top_chapter_url=s["top_ch"].key,
            top_chapter_position=s["top_ch"].position,
            chapter_share=round(share, 3),
        ))
    items.sort(key=lambda i: (-i.chapter_impressions, -i.chapter_share, i.slug))
    return items[:top]


def audit_local_novels(slugs: Iterable[str], novels_dir: Path) -> list[NovelHealthIssue]:
    """Đối chiếu `novels/<slug>/novel.json` để phát hiện thiếu synopsis/bìa/tên tiếng Trung."""
    results: list[NovelHealthIssue] = []
    seen: set[str] = set()
    for slug in slugs:
        if not slug or slug in seen:
            continue
        seen.add(slug)
        meta_path = novels_dir / slug / "novel.json"
        if not meta_path.is_file():
            continue
        try:
            data = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        title = str(data.get("title") or "").strip()
        synopsis = str(data.get("synopsis") or "").strip()
        cover = str(data.get("cover_url") or "").strip()
        author = str(data.get("author") or "").strip()
        issues: list[str] = []
        if not title or title == slug:
            issues.append("Thiếu tên tiếng Việt (title rỗng hoặc trùng slug)")
        elif CJK_RE.search(title):
            issues.append("title chứa chữ Hán (vi phạm quy tắc giữ tên tiếng Việt)")
        if len(synopsis) < 80:
            issues.append(f"synopsis quá ngắn ({len(synopsis)} ký tự, nên 140–280 ký tự)")
        if not cover:
            issues.append("Thiếu cover_url (đang dùng ảnh fallback og-banner.jpg)")
        if not author:
            issues.append("Thiếu tên tác giả (không lên trang /tac-gia/...)")
        if issues:
            results.append(NovelHealthIssue(slug=slug, title=title or slug, issues=issues))
    return results


def _slugs_from_pages(rows: Iterable[GscRow]) -> list[str]:
    slugs: list[str] = []
    for r in rows:
        parsed = urlparse(r.key)
        path = parsed.path if parsed.scheme else r.key.split("?", 1)[0]
        m = NOVEL_URL_RE.match(path)
        if m:
            slugs.append(m.group(1))
    return slugs


def render_markdown(
    *,
    queries: list[GscRow],
    pages: list[GscRow],
    striking_queries: list[GscRow],
    low_ctr_queries: list[GscRow],
    striking_pages: list[GscRow],
    cannibal_items: list[CannibalItem],
    health_issues: list[NovelHealthIssue],
) -> str:
    lines: list[str] = ["# Báo cáo SEO Striking Distance (Google Search Console — Free Mode)", ""]
    total_q_clicks = sum(r.clicks for r in queries)
    total_q_imp = sum(r.impressions for r in queries)
    avg_q_ctr = (total_q_clicks / total_q_imp * 100.0) if total_q_imp else 0.0
    lines.append("## 1. Tổng quan dữ liệu nạp")
    lines.append("")
    if queries:
        lines.append(f"- **Queries:** {len(queries):,} dòng · **{total_q_clicks:,}** clicks · **{total_q_imp:,}** impressions · CTR TB **{avg_q_ctr:.2f}%**")
    if pages:
        p_clicks = sum(r.clicks for r in pages)
        p_imp = sum(r.impressions for r in pages)
        lines.append(f"- **Pages:** {len(pages):,} trang · **{p_clicks:,}** clicks · **{p_imp:,}** impressions")
    lines.append("")

    lines.append("## 2. Từ khóa Striking Distance (vị trí 8–20, sát trang 1)")
    lines.append("")
    if striking_queries:
        lines.append("| Truy vấn | Vị trí | Hiển thị | Nhấp | CTR | Tiềm năng (+click) |")
        lines.append("|---|---:|---:|---:|---:|---:|")
        for r in striking_queries:
            lines.append(f"| {r.key} | {r.position:.1f} | {r.impressions:,} | {r.clicks:,} | {r.ctr * 100:.2f}% | +{r.click_upside:.0f} |")
    else:
        lines.append("_Không có truy vấn nào đạt ngưỡng lọc._")
    lines.append("")

    lines.append("## 3. Top 1–8 nhưng CTR thấp (ưu tiên tối ưu title/synopsis)")
    lines.append("")
    if low_ctr_queries:
        lines.append("| Truy vấn | Vị trí | Hiển thị | Nhấp | CTR |")
        lines.append("|---|---:|---:|---:|---:|")
        for r in low_ctr_queries:
            lines.append(f"| {r.key} | {r.position:.1f} | {r.impressions:,} | {r.clicks:,} | {r.ctr * 100:.2f}% |")
    else:
        lines.append("_Không có truy vấn CTR thấp vượt ngưỡng._")
    lines.append("")

    if pages:
        lines.append("## 4. Trang đích Striking Distance (vị trí 8–20)")
        lines.append("")
        if striking_pages:
            lines.append("| Trang | Vị trí | Hiển thị | Nhấp | CTR |")
            lines.append("|---|---:|---:|---:|---:|")
            for r in striking_pages:
                lines.append(f"| `{r.key}` | {r.position:.1f} | {r.impressions:,} | {r.clicks:,} | {r.ctr * 100:.2f}% |")
        else:
            lines.append("_Không có trang nào đạt ngưỡng lọc._")
        lines.append("")

        lines.append("## 5. Cảnh báo Cannibalization (`/read/N` lấn át `/novel/:slug`)")
        lines.append("")
        if cannibal_items:
            lines.append("| Slug truyện | Hiển thị mục lục | Hiển thị chương | Tỷ trọng chương | Chương dẫn đầu (vị trí) |")
            lines.append("|---|---:|---:|---:|---|")
            for c in cannibal_items:
                lines.append(
                    f"| `{c.slug}` | {c.novel_impressions:,} | {c.chapter_impressions:,} "
                    f"| {c.chapter_share * 100:.0f}% | `{c.top_chapter_url}` ({c.top_chapter_position:.1f}) |"
                )
        else:
            lines.append("_Chưa phát hiện trang chương lấn át trang mục lục._")
        lines.append("")

    if health_issues:
        lines.append("## 6. Kiểm tra sức khỏe `novel.json` của các truyện cơ hội")
        lines.append("")
        for h in health_issues:
            lines.append(f"- **`{h.slug}`** ({h.title}): {'; '.join(h.issues)}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Phân tích Google Search Console CSV cho Hắc Đạo Truyện (Free Mode).")
    ap.add_argument("--queries", type=Path, help="Đường dẫn file Queries.csv xuất từ GSC")
    ap.add_argument("--pages", type=Path, help="Đường dẫn file Pages.csv xuất từ GSC")
    ap.add_argument("--novels-dir", type=Path, help="Thư mục novels/ để kiểm tra novel.json cho các trang cơ hội")
    ap.add_argument("--output", type=Path, help="Ghi báo cáo ra file thay vì in stdout")
    ap.add_argument("--json", action="store_true", dest="as_json", help="Xuất kết quả dạng JSON")
    ap.add_argument("--min-pos", type=float, default=8.0, help="Vị trí thấp nhất cho striking distance (mặc định: 8)")
    ap.add_argument("--max-pos", type=float, default=20.0, help="Vị trí cao nhất cho striking distance (mặc định: 20)")
    ap.add_argument("--min-impressions", type=int, default=30, help="Số hiển thị tối thiểu cho striking (mặc định: 30)")
    ap.add_argument("--low-ctr", type=float, default=0.03, help="Ngưỡng CTR thấp, ví dụ 0.03 = 3%% (mặc định: 0.03)")
    ap.add_argument("--low-ctr-impressions", type=int, default=50, help="Hiển thị tối thiểu cho mục CTR thấp (mặc định: 50)")
    ap.add_argument("--top", type=int, default=25, help="Số dòng tối đa mỗi bảng (mặc định: 25)")
    args = ap.parse_args(argv)

    if not args.queries and not args.pages:
        ap.error("Cần truyền ít nhất một trong hai tham số --queries hoặc --pages.")

    queries = load_gsc_csv(args.queries) if args.queries else []
    pages = load_gsc_csv(args.pages) if args.pages else []

    striking_queries = find_striking_distance(
        queries, min_pos=args.min_pos, max_pos=args.max_pos, min_impressions=args.min_impressions, top=args.top,
    )
    low_ctr_queries = find_low_ctr(
        queries, max_pos=args.min_pos, max_ctr=args.low_ctr, min_impressions=args.low_ctr_impressions, top=args.top,
    )
    striking_pages = find_striking_distance(
        pages, min_pos=args.min_pos, max_pos=args.max_pos, min_impressions=args.min_impressions, top=args.top,
    )
    cannibal_items = find_cannibalization(pages, min_chapter_impressions=args.min_impressions, top=args.top)

    health_issues: list[NovelHealthIssue] = []
    if args.novels_dir and args.novels_dir.is_dir():
        candidate_slugs = _slugs_from_pages(striking_pages) + [c.slug for c in cannibal_items]
        health_issues = audit_local_novels(candidate_slugs, args.novels_dir)

    if args.as_json:
        out_text = json.dumps({
            "summary": {"queries": len(queries), "pages": len(pages)},
            "striking_queries": [asdict(r) for r in striking_queries],
            "low_ctr_queries": [asdict(r) for r in low_ctr_queries],
            "striking_pages": [asdict(r) for r in striking_pages],
            "cannibalization": [asdict(c) for c in cannibal_items],
            "novel_health": [asdict(h) for h in health_issues],
        }, ensure_ascii=False, indent=2) + "\n"
    else:
        out_text = render_markdown(
            queries=queries,
            pages=pages,
            striking_queries=striking_queries,
            low_ctr_queries=low_ctr_queries,
            striking_pages=striking_pages,
            cannibal_items=cannibal_items,
            health_issues=health_issues,
        )

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(out_text, encoding="utf-8")
    else:
        sys.stdout.write(out_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
