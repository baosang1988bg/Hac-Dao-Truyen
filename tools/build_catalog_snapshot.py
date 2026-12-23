"""
tools/build_catalog_snapshot.py
-------------------------------
Tạo "catalog snapshot" — bản chụp danh sách truyện đã xuất bản — rồi đẩy lên R2
để Worker + trình duyệt dùng THAY CHO các truy vấn quét toàn bảng `novels` trên D1.

Vì sao (sự cố 2026-11-30/12-01): mỗi lượt tìm kiếm LIKE / lọc thể loại / COUNT /
DISTINCT genre / SUM thống kê đọc ~28,5k dòng D1. Edge cache của Worker chỉ
nằm ở từng colo nên bot gọi từ nhiều nơi nhân chi phí lên → chạm hạn mức
5 triệu rows_read/ngày của gói Free, site chết tới 07:00 sáng hôm sau.
Snapshot đọc D1 đúng 1 lần cho mỗi lần tạo (~28,5k dòng), sau đó mọi lượt xem
chỉ tốn 1 lượt đọc R2 (hoặc 0 nếu trúng cache).

Đầu ra trên R2 (bucket hacdao-chapters):
  catalog/index-<version>.json   — mọi truyện published, dạng cột gọn
                                   {fields:[...], rows:[[...], ...]}; tên file có
                                   hash nội dung → Worker cache 1 năm (immutable).
  catalog/manifest.json          — con trỏ tới index hiện tại + số đếm sẵn
                                   (counts), thống kê (stats), thể loại thô
                                   (genres_raw). Ghi SAU index → đổi phiên bản
                                   gần như nguyên tử với người đọc.

Cách chạy:
  python tools/build_catalog_snapshot.py               # đọc D1, ghi R2
  python tools/build_catalog_snapshot.py --dry-run     # chỉ ghi file vào --out-dir
  python tools/build_catalog_snapshot.py --from-json current.json --dry-run
        (current.json = output của `wrangler d1 execute ... --json` hoặc list[dict])

Ghi R2 cần HACDAO_ALLOW_CLOUD_WRITES=true (giống migrate_to_cloudflare.py).
Nếu nội dung không đổi so với manifest đang có trên R2 → bỏ qua, không ghi gì.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

D1_DB_NAME = "hacdao-db"
R2_BUCKET = "hacdao-chapters"
MANIFEST_KEY = "catalog/manifest.json"
FORMAT_VERSION = 1
PAGE_SIZE = 5000
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,199}$")

# Thứ tự cột trong index — frontend/src/utils/catalog.js đọc theo TÊN (fields),
# nên thêm cột mới ở cuối là an toàn với bản frontend cũ.
INDEX_FIELDS = [
    "slug", "title", "original_title", "author", "genre", "status",
    "total_chapters", "chapter_count", "views", "updated_at", "has_epub",
    "rating", "rating_count", "tags",
]
# cover_url KHÔNG nằm trong index (≈70 byte × 28,5k truyện ≈ 2 MB thô): ảnh bìa
# đến từ bước "làm đầy" /api/novels?slugs=... cho đúng trang đang hiển thị.

# Tổ hợp bộ lọc mà Worker trả `total` từ manifest thay vì COUNT(*) trên D1.
STATUSES = ("", "ongoing", "completed")

# Danh sách tên tác giả nhiễu bỏ qua khi đếm tác giả đưa vào /sitemaps/authors-*.xml
# (đồng bộ với SITEMAP_JUNK_AUTHORS trong src/index.js).
JUNK_AUTHORS = frozenset({
    "", "không rõ", "khong ro", "đang cập nhật", "dang cap nhat", "unknown",
    "n/a", "na", "-", "—", "none", "null", "sưu tầm", "suu tam",
    "nhiều tác giả", "nhieu tac gia", "khuyết danh", "khuyet danh",
    "vô danh", "vo danh", "chưa rõ", "chua ro", "admin",
    "truyện dịch", "truyen dich", "truyện convert", "truyen convert",
})
MIN_SITEMAP_AUTHOR_NOVELS = 2
SEO_TOP_PER_BUCKET = 12

# 16 thể loại cốt lõi có trang đích SEO riêng (/the-loai/:slug) — đồng bộ src/index.js.
SEO_GENRES: dict[str, str] = {
    "tien-hiep": "Tiên Hiệp",
    "huyen-huyen": "Huyền Huyễn",
    "do-thi": "Đô Thị",
    "kiem-hiep": "Kiếm Hiệp",
    "vo-hiep": "Võ Hiệp",
    "ngon-tinh": "Ngôn Tình",
    "khoa-huyen": "Khoa Huyễn",
    "vong-du": "Võng Du",
    "lich-su": "Lịch Sử",
    "quan-su": "Quân Sự",
    "huyen-nghi": "Huyền Nghi",
    "linh-di": "Linh Dị",
    "ky-huyen": "Kỳ Huyễn",
    "tu-tien": "Tu Tiên",
    "trinh-tham": "Trinh Thám",
    "van-hoc": "Văn Học",
}
_SEO_GENRE_BY_LOWER = {label.lower(): slug for slug, label in SEO_GENRES.items()}


def _novel_rank_key(n: dict) -> tuple[int, int, int, str]:
    cc = _int(n.get("chapter_count"))
    return (1 if cc > 0 else 0, _int(n.get("views")), cc, str(n.get("slug") or ""))


def build_genre_seo(novels: list[dict], top_k: int = SEO_TOP_PER_BUCKET) -> dict[str, dict]:
    """Tính sẵn số lượng & top truyện cho 16 trang /the-loai/:slug (nhúng gọn trong manifest.json, <1ms CPU Worker)."""
    buckets: dict[str, list[dict]] = {slug: [] for slug in SEO_GENRES}
    for n in novels:
        raw_genre = str(n.get("genre") or "")
        if not raw_genre:
            continue
        seen: set[str] = set()
        for part in re.split(r"[,;/|]+", raw_genre):
            slug = _SEO_GENRE_BY_LOWER.get(part.strip().lower())
            if slug and slug not in seen:
                seen.add(slug)
                buckets[slug].append(n)
    out: dict[str, dict] = {}
    for slug, items in buckets.items():
        if not items:
            continue
        items.sort(key=_novel_rank_key, reverse=True)
        out[slug] = {
            "c": len(items),
            "t": [
                [
                    str(n["slug"]),
                    _str(n.get("title"), 160),
                    _str(n.get("author"), 80),
                    _int(n.get("chapter_count")),
                ]
                for n in items[:top_k]
            ],
        }
    return out


def build_authors_index(
    novels: list[dict],
    version: str,
    generated_at: str,
    top_k: int = SEO_TOP_PER_BUCKET,
) -> dict:
    """Xuất file catalog/authors-<version>.json nhẹ cho /tac-gia/:author và /sitemaps/authors-*.xml."""
    grouped: dict[str, dict] = {}
    for n in novels:
        slug = str(n.get("slug") or "")
        if not SLUG_RE.match(slug):
            continue
        raw = re.sub(r"\s+", " ", str(n.get("author") or "")).strip()
        if len(raw) < 2 or len(raw) > 120:
            continue
        key = raw.lower()
        if key in JUNK_AUTHORS:
            continue
        epoch = to_epoch(n.get("updated_at"))
        entry = grouped.get(key)
        if entry is None:
            grouped[key] = {"n": raw, "e": epoch, "items": [n]}
        else:
            if epoch > entry["e"]:
                entry["e"] = epoch
            entry["items"].append(n)
    authors: dict[str, dict] = {}
    for key in sorted(grouped):
        g = grouped[key]
        items = g["items"]
        items.sort(key=_novel_rank_key, reverse=True)
        authors[key] = {
            "n": g["n"],
            "c": len(items),
            "e": g["e"],
            "t": [
                [str(n["slug"]), _str(n.get("title"), 160), _int(n.get("chapter_count"))]
                for n in items[:top_k]
            ],
        }
    return {
        "v": FORMAT_VERSION,
        "version": version,
        "generated_at": generated_at,
        "authors": authors,
    }


def count_sitemap_authors(novels: list[dict], min_novels: int = MIN_SITEMAP_AUTHOR_NOVELS) -> int:
    """Đếm số tác giả sạch có ít nhất min_novels truyện published (phục vụ Sitemap Index)."""
    counts: dict[str, int] = {}
    for n in novels:
        raw = re.sub(r"\s+", " ", str(n.get("author") or "")).strip()
        if len(raw) < 2 or len(raw) > 120:
            continue
        key = raw.lower()
        if key in JUNK_AUTHORS:
            continue
        counts[key] = counts.get(key, 0) + 1
    return sum(1 for c in counts.values() if c >= min_novels)


# ── wrangler ───────────────────────────────────────────────────────────────────

def wrangler_cmd() -> list[str]:
    ext = ".cmd" if os.name == "nt" else ""
    root = Path(__file__).resolve().parent.parent
    local = root / "node_modules" / ".bin" / f"wrangler{ext}"
    if local.exists():
        return [str(local)]
    return [f"npx{ext}", "-y", "wrangler"]


def run(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8")


def parse_wrangler_json(stdout: str):
    """wrangler có thể in log trước JSON → tìm dòng đầu tiên parse được."""
    lines = (stdout or "").strip().splitlines()
    for i, line in enumerate(lines):
        if line.strip().startswith(("[", "{")):
            try:
                return json.loads("\n".join(lines[i:]))
            except json.JSONDecodeError:
                continue
    raise ValueError(f"Không đọc được JSON từ wrangler: {(stdout or '')[:300]}")


def rows_from_wrangler(data) -> list[dict]:
    if isinstance(data, list) and data and isinstance(data[0], dict) and "results" in data[0]:
        return list(data[0].get("results") or [])
    if isinstance(data, dict) and "results" in data:
        return list(data.get("results") or [])
    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict)]
    raise ValueError("Định dạng kết quả D1 không hợp lệ")


def d1_select(sql: str, runner=run) -> list[dict]:
    r = runner(wrangler_cmd() + ["d1", "execute", D1_DB_NAME, "--remote", f"--command={sql}", "--json"])
    if r.returncode != 0:
        raise RuntimeError(f"D1 lỗi: {(r.stderr or r.stdout or '')[-400:].strip()}")
    return rows_from_wrangler(parse_wrangler_json(r.stdout))


def r2_get_text(key: str, runner=run) -> str | None:
    with tempfile.TemporaryDirectory() as d:
        out = Path(d) / "obj"
        r = runner(wrangler_cmd() + ["r2", "object", "get", f"{R2_BUCKET}/{key}", f"--file={out}", "--remote"])
        if r.returncode != 0 or not out.exists():
            return None
        return out.read_text(encoding="utf-8")


def r2_put_file(path: Path, key: str, runner=run) -> None:
    r = runner(wrangler_cmd() + ["r2", "object", "put", f"{R2_BUCKET}/{key}", "--file", str(path),
                                 "--content-type", "application/json; charset=utf-8", "--remote"])
    if r.returncode != 0:
        raise RuntimeError(f"R2 put {key} lỗi: {(r.stderr or r.stdout or '')[-400:].strip()}")


# ── Đọc D1 ─────────────────────────────────────────────────────────────────────

NOVEL_COLS = ("slug, title, original_title, author, genre, status, total_chapters, {cc} AS chapter_count, "
              "views, updated_at, has_epub, rating_sum, rating_count, glossary_count, {tg} AS tags")


def fetch_published_novels(runner=run, page_size: int = PAGE_SIZE) -> list[dict]:
    """Đọc mọi truyện published theo keyset (slug) — mỗi trang dùng PK index,
    tổng rows_read ≈ số truyện. Cột chapter_count (migration 014) có thể chưa
    có trên production → thử lại với 0."""
    cc = "chapter_count"
    tg = "tags"  # migration 020 — chưa có cột thì lùi về ''
    rows: list[dict] = []
    last = ""
    while True:
        if last and not SLUG_RE.match(last):
            raise ValueError(f"slug bất thường khi phân trang: {last!r}")
        # `+published = 1` ngăn SQLite chọn index (published, ...) rồi sort tạm;
        # buộc đi thẳng theo PK `slug > ? ORDER BY slug` (1 lượt ~28,5k rows).
        sql = (f"SELECT {NOVEL_COLS.format(cc=cc, tg=tg)} FROM novels "
               f"WHERE +published = 1 AND slug > '{last}' ORDER BY slug LIMIT {int(page_size)};")
        try:
            batch = d1_select(sql, runner)
        except RuntimeError as e:
            if cc == "chapter_count" and "chapter_count" in str(e):
                cc = "0"
                continue
            if tg == "tags" and "tags" in str(e):
                tg = "''"
                continue
            raise
        rows.extend(batch)
        if len(batch) < page_size:
            return rows
        last = str(batch[-1]["slug"])


def fetch_translated_counts(runner=run) -> dict:
    rows = d1_select("SELECT COUNT(*) AS n, COUNT(DISTINCT novel_slug) AS novels "
                     "FROM chapters WHERE chapter_number > 0;", runner)
    row = rows[0] if rows else {}
    return {"chapters": int(row.get("n") or 0), "novels": int(row.get("novels") or 0)}


# ── Dựng snapshot ──────────────────────────────────────────────────────────────

def to_epoch(value) -> int:
    """D1 lưu 'YYYY-MM-DD HH:MM:SS' (UTC) hoặc ISO → epoch giây; lỗi → 0."""
    if not value:
        return 0
    text = str(value).strip().replace(" ", "T")
    if not re.search(r"(Z|[+-]\d{2}:\d{2})$", text):
        text += "+00:00"
    try:
        return int(datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp())
    except ValueError:
        return 0


def _int(value) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _str(value, limit: int = 300) -> str:
    return str(value or "").strip()[:limit]


def rating_of(row: dict) -> float:
    count = _int(row.get("rating_count"))
    return round(_int(row.get("rating_sum")) / count, 1) if count > 0 else 0.0


def build_snapshot(novels: list[dict], translated: dict, now: datetime | None = None) -> tuple[dict, dict]:
    """Trả (index, manifest). Thuần — test được không cần mạng."""
    now = now or datetime.now(timezone.utc)
    clean = [n for n in novels if SLUG_RE.match(str(n.get("slug") or ""))]
    clean.sort(key=lambda n: n["slug"])
    rows = []
    counts: dict[str, int] = {f"{s or 'all'}|{e}": 0 for s in STATUSES for e in (0, 1)}
    genres_raw: set[str] = set()
    total_chapters = total_glossary = 0
    for n in clean:
        status = _str(n.get("status"), 20) or "ongoing"
        has_epub = 1 if _int(n.get("has_epub")) else 0
        rows.append([
            n["slug"], _str(n.get("title")), _str(n.get("original_title")), _str(n.get("author"), 120),
            _str(n.get("genre"), 200), status, _int(n.get("total_chapters")), _int(n.get("chapter_count")),
            _int(n.get("views")), to_epoch(n.get("updated_at")), has_epub,
            rating_of(n), _int(n.get("rating_count")), _str(n.get("tags"), 300),
        ])
        for s in ("", status):
            if s in STATUSES:
                counts[f"{s or 'all'}|0"] += 1
                if has_epub:
                    counts[f"{s or 'all'}|1"] += 1
        g = _str(n.get("genre"), 200)
        if g:
            genres_raw.add(g)
        total_chapters += _int(n.get("total_chapters"))
        total_glossary += _int(n.get("glossary_count"))

    body = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
    version = hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]
    generated_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    index = {"v": FORMAT_VERSION, "version": version, "generated_at": generated_at,
             "fields": INDEX_FIELDS, "rows": rows}
    manifest = {
        "v": FORMAT_VERSION,
        "version": version,
        "generated_at": generated_at,
        "index_key": f"catalog/index-{version}.json",
        "authors_key": f"catalog/authors-{version}.json",
        "total_novels": len(rows),
        "total_authors": count_sitemap_authors(clean),
        "counts": counts,
        "stats": {
            "total_novels": len(rows),
            "total_chapters": total_chapters,
            "total_glossary": total_glossary,
            "translated_chapters": int(translated.get("chapters") or 0),
            "translated_novels": int(translated.get("novels") or 0),
        },
        "genres_raw": sorted(genres_raw),
        "genre_seo": build_genre_seo(clean),
    }
    return index, manifest


def dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--dry-run", action="store_true", help="Không ghi R2, chỉ ghi file ra --out-dir")
    ap.add_argument("--from-json", type=Path, help="Đọc danh sách truyện từ file thay vì D1")
    ap.add_argument("--out-dir", type=Path, default=Path("catalog_snapshot"))
    ap.add_argument("--force", action="store_true", help="Ghi R2 kể cả khi phiên bản không đổi")
    args = ap.parse_args(argv)

    if args.from_json:
        novels = rows_from_wrangler(json.loads(args.from_json.read_text(encoding="utf-8")))
        novels = [n for n in novels if _int(n.get("published", 1)) == 1]
        translated = {"chapters": 0, "novels": 0}
    else:
        novels = fetch_published_novels()
        translated = fetch_translated_counts()

    index, manifest = build_snapshot(novels, translated)
    authors_index = build_authors_index(novels, manifest["version"], manifest["generated_at"])
    args.out_dir.mkdir(parents=True, exist_ok=True)
    index_path = args.out_dir / f"index-{manifest['version']}.json"
    authors_path = args.out_dir / f"authors-{manifest['version']}.json"
    manifest_path = args.out_dir / "manifest.json"
    index_path.write_text(dumps(index), encoding="utf-8")
    authors_path.write_text(dumps(authors_index), encoding="utf-8")
    manifest_path.write_text(dumps(manifest), encoding="utf-8")
    size_kb = index_path.stat().st_size / 1024
    authors_kb = authors_path.stat().st_size / 1024
    print(
        f"[catalog] {manifest['total_novels']} truyện, {len(authors_index['authors'])} tác giả, "
        f"version {manifest['version']}, index {size_kb:.0f} KB, authors {authors_kb:.0f} KB"
    )

    if args.dry_run:
        print(f"[catalog] dry-run: đã ghi {index_path}, {authors_path} và {manifest_path}, KHÔNG đẩy R2")
        return 0

    if os.getenv("HACDAO_ALLOW_CLOUD_WRITES", "").lower() != "true":
        print("[catalog] Ghi cloud đang tắt (HACDAO_ALLOW_CLOUD_WRITES != true) — dừng.", file=sys.stderr)
        return 2

    if not args.force:
        current = r2_get_text(MANIFEST_KEY)
        if current:
            try:
                if json.loads(current).get("version") == manifest["version"]:
                    print("[catalog] Không đổi so với R2 → bỏ qua (0 lượt ghi).")
                    return 0
            except json.JSONDecodeError:
                pass

    # Index & Authors TRƯỚC, manifest SAU: người đọc chỉ thấy phiên bản mới khi file đã có.
    r2_put_file(index_path, manifest["index_key"])
    r2_put_file(authors_path, manifest["authors_key"])
    r2_put_file(manifest_path, MANIFEST_KEY)
    print(f"[catalog] Đã đẩy {manifest['index_key']} + {manifest['authors_key']} + {MANIFEST_KEY}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
