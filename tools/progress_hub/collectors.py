"""Collectors cho Web Local Progress Hub — Git, WORKLOG, Budget, Novels, GSC & Live Probe.

Mọi kiểm tra tới production (`hacdaotruyen.com`) đều 100% CHỈ ĐỌC (HTTP GET),
có timeout cứng 8 giây và cache 60 giây trong bộ nhớ để không tạo tải thừa.
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from tools.genre_taxonomy import ALL_MAIN_GENRES, BOOK_GENRES, MAIN_GENRES
from tools.progress_hub.store import atomic_write_json
from tools.seo_gsc_striking import (
    find_cannibalization,
    find_low_ctr,
    find_striking_distance,
    load_gsc_csv,
)

DEFAULT_SITE_ORIGIN = "https://hacdaotruyen.com"
LIVE_PROBE_TIMEOUT_S = 8.0
LIVE_PROBE_CACHE_TTL_S = 60.0

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,199}$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
VIET_DIACRITIC_RE = re.compile(r"[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]")
JUNK_SYN_WORDS = ("IMPRIMERIE", "WIKISOURCE", "PHẦN(KHÔNG ĐƯỢC LIỆT KÊ")


def _run_git(repo_root: Path, args: list[str], timeout: float = 5.0) -> str:
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def collect_git_status(repo_root: Path) -> dict[str, Any]:
    branch = _run_git(repo_root, ["rev-parse", "--abbrev-ref", "HEAD"]) or "unknown"
    head_sha = _run_git(repo_root, ["rev-parse", "--short=8", "HEAD"]) or ""
    dev_sha = _run_git(repo_root, ["rev-parse", "--short=8", "dev"]) or head_sha
    prod_sha = _run_git(repo_root, ["rev-parse", "--short=8", "origin/prod"]) or _run_git(repo_root, ["rev-parse", "--short=8", "prod"])
    dirty_lines = [ln for ln in _run_git(repo_root, ["status", "--porcelain"]).splitlines() if ln.strip()]

    dev_ahead_of_prod = 0
    prod_ahead_of_dev = 0
    if dev_sha and prod_sha:
        counts = _run_git(repo_root, ["rev-list", "--left-right", "--count", f"{prod_sha}...{dev_sha}"])
        parts = counts.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            prod_ahead_of_dev = int(parts[0])
            dev_ahead_of_prod = int(parts[1])

    def _recent_commits(ref: str, limit: int = 12) -> list[dict[str, str]]:
        raw = _run_git(repo_root, ["log", ref, f"-n{limit}", "--format=%h\t%cs\t%s"])
        out = []
        for ln in raw.splitlines():
            cols = ln.split("\t", 2)
            if len(cols) == 3:
                out.append({"sha": cols[0], "date": cols[1], "subject": cols[2]})
        return out

    return {
        "branch": branch,
        "head_sha": head_sha,
        "dev_sha": dev_sha,
        "prod_sha": prod_sha,
        "dirty_count": len(dirty_lines),
        "dev_ahead_of_prod": dev_ahead_of_prod,
        "prod_ahead_of_dev": prod_ahead_of_dev,
        "recent_dev": _recent_commits("dev" if dev_sha else "HEAD", 12),
        "recent_prod": _recent_commits("origin/prod" if prod_sha else "HEAD", 8) if prod_sha else [],
    }


def collect_worklog(repo_root: Path, limit: int = 35) -> dict[str, Any]:
    wl_path = repo_root / ".agents" / "WORKLOG.md"
    entries: list[dict[str, str]] = []
    if wl_path.exists():
        for raw in wl_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw.strip()
            if not re.match(r"^\d{4}-\d{2}-\d{2}\b", line):
                continue
            parts = [p.strip() for p in line.split("|")]
            entries.append({
                "time": parts[0] if len(parts) > 0 else "",
                "agent": parts[1] if len(parts) > 1 else "",
                "work": parts[2] if len(parts) > 2 else line,
                "impact": parts[3] if len(parts) > 3 else "",
            })
    entries.reverse()

    tasks_dir = repo_root / ".agents" / "tasks"
    task_files: list[dict[str, str]] = []
    if tasks_dir.is_dir():
        for f in sorted(tasks_dir.glob("*.md"), reverse=True):
            first_heading = f.stem
            try:
                for ln in f.read_text(encoding="utf-8", errors="ignore").splitlines()[:8]:
                    if ln.strip().startswith("#"):
                        first_heading = ln.lstrip("#").strip()
                        break
            except OSError:
                pass
            task_files.append({"filename": f.name, "title": first_heading})

    return {
        "entries": entries[:limit],
        "total_entries": len(entries),
        "task_files": task_files,
    }


def collect_budget(repo_root: Path) -> dict[str, Any]:
    path = repo_root / "tools" / ".cloud_sync_budget.json"
    if not path.exists():
        return {"available": False, "r2_month": "", "r2_ops": 0, "d1_day": "", "d1_ops": 0}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return {
            "available": True,
            "r2_month": str(data.get("r2_month") or ""),
            "r2_ops": int(data.get("r2_ops") or 0),
            "r2_budget": 2000,
            "d1_day": str(data.get("d1_day") or ""),
            "d1_ops": int(data.get("d1_ops") or 0),
            "d1_budget": 6000,
        }
    except (OSError, ValueError, TypeError):
        return {"available": False, "r2_month": "", "r2_ops": 0, "d1_day": "", "d1_ops": 0}


def _evaluate_novel_meta(slug: str, data: dict[str, Any]) -> dict[str, Any]:
    title = str(data.get("title") or "").strip()
    original_title = str(data.get("original_title") or "").strip()
    author = str(data.get("author") or "").strip()
    genre = str(data.get("genre") or "").strip()
    tags = str(data.get("tags") or "").strip()
    synopsis = str(data.get("synopsis") or "").strip()
    cover_url = str(data.get("cover_url") or "").strip()
    notes = str(data.get("notes") or "")
    auto_check = bool(isinstance(data.get("auto_check"), dict) and data["auto_check"].get("enabled"))
    is_public_domain = "phạm vi công cộng" in notes.lower() or "gutenberg" in str(data.get("source_url") or "").lower() or "wikisource" in str(data.get("source_url") or "").lower()

    issues: list[str] = []
    score = 100

    if not title or CJK_RE.search(title):
        issues.append("title_cjk_or_empty")
        score -= 35

    raw_genre = False
    if not genre:
        raw_genre = True
    else:
        parts = [p.strip() for p in re.split(r"[,，、;；|/]+", genre) if p.strip()]
        canonical_set = set(ALL_MAIN_GENRES)
        for p in parts:
            if p not in canonical_set:
                if re.search(r"[a-z]{3,}", p) and not VIET_DIACRITIC_RE.search(p.lower()):
                    raw_genre = True
                    break
    if raw_genre:
        issues.append("raw_genre")
        score -= 20

    if len(synopsis) < 140:
        issues.append("short_synopsis")
        score -= 30
    elif any(w in synopsis.upper() for w in JUNK_SYN_WORDS):
        issues.append("junk_synopsis")
        score -= 25

    if not author or author.lower() in ("unknown", "chưa rõ", "không rõ"):
        issues.append("no_author")
        score -= 10

    if not cover_url:
        # Không phạt nặng vì Worker đã có fallback og-banner.jpg, nhưng vẫn ghi nhận để cải thiện CTR.
        issues.append("no_cover")
        score -= 5

    critical_issues = [i for i in issues if i != "no_cover"]
    return {
        "slug": slug,
        "title": title,
        "original_title": original_title,
        "author": author,
        "genre": genre,
        "tags": tags,
        "synopsis": synopsis,
        "synopsis_len": len(synopsis),
        "cover_url": cover_url,
        "last_chapter_number": int(data.get("last_chapter_number") or 0),
        "total_chapters": int(data.get("total_chapters") or 0),
        "last_updated_at": str(data.get("last_updated_at") or ""),
        "auto_check": auto_check,
        "public_domain": is_public_domain,
        "seo_score": max(0, score),
        "issues": issues,
        "healthy": len(critical_issues) == 0,
    }


def collect_novels_metadata(repo_root: Path) -> dict[str, Any]:
    novels_dir = repo_root / "novels"
    items: list[dict[str, Any]] = []
    if novels_dir.is_dir():
        for path in sorted(novels_dir.glob("*/novel.json")):
            slug = path.parent.name
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    items.append(_evaluate_novel_meta(slug, data))
            except (OSError, json.JSONDecodeError):
                items.append({
                    "slug": slug,
                    "title": slug,
                    "original_title": "",
                    "author": "",
                    "genre": "",
                    "tags": "",
                    "synopsis": "",
                    "synopsis_len": 0,
                    "cover_url": "",
                    "last_chapter_number": 0,
                    "total_chapters": 0,
                    "last_updated_at": "",
                    "auto_check": False,
                    "public_domain": False,
                    "seo_score": 0,
                    "issues": ["invalid_json"],
                    "healthy": False,
                })

    items.sort(key=lambda n: (not n["auto_check"], n["healthy"], -n["last_chapter_number"], n["slug"]))
    total = len(items)
    healthy = sum(1 for n in items if n["healthy"])
    auto_count = sum(1 for n in items if n["auto_check"])
    pd_count = sum(1 for n in items if n["public_domain"])
    avg_score = round(sum(n["seo_score"] for n in items) / total, 1) if total else 0.0

    return {
        "summary": {
            "total": total,
            "healthy": healthy,
            "needs_fix": total - healthy,
            "health_pct": round((healthy / total) * 100, 1) if total else 0.0,
            "avg_seo_score": avg_score,
            "auto_check_count": auto_count,
            "public_domain_count": pd_count,
        },
        "canonical_genres": {
            "webnovel": list(MAIN_GENRES),
            "books": list(BOOK_GENRES),
        },
        "novels": items,
    }


def update_novel_metadata(repo_root: Path, slug: str, patch: dict[str, Any]) -> dict[str, Any]:
    if not SLUG_RE.match(slug or ""):
        raise ValueError("Slug truyện không hợp lệ")

    novels_root = (repo_root / "novels").resolve()
    target_path = (novels_root / slug / "novel.json").resolve()
    if novels_root not in target_path.parents or not target_path.exists():
        raise FileNotFoundError(f"Không tìm thấy novels/{slug}/novel.json")

    data = json.loads(target_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("File novel.json không hợp lệ")

    # Cấm tuyệt đối ghi đè title sang tiếng Trung (kể cả nếu caller gửi nhầm trường title).
    if "title" in patch:
        new_title = str(patch["title"] or "").strip()
        if CJK_RE.search(new_title):
            raise ValueError("Cấm đổi 'title' sang tiếng Trung (tên gốc chỉ để ở 'original_title')")

    if "genre" in patch:
        genre = str(patch["genre"] or "").strip()
        if not genre:
            raise ValueError("Thể loại (genre) không được để trống")
        data["genre"] = genre[:160]

    if "tags" in patch:
        data["tags"] = str(patch["tags"] or "").strip()[:300]

    if "synopsis" in patch:
        syn = str(patch["synopsis"] or "").strip()
        if len(syn) < 40:
            raise ValueError("Tóm tắt (synopsis) cần ít nhất 40 ký tự (khuyến nghị 140–300 ký tự)")
        data["synopsis"] = syn[:2000]

    atomic_write_json(target_path, data)
    return _evaluate_novel_meta(slug, data)


# ── Live Read-Only Probe (có timeout 8s + cache 60s) ─────────────────────────

def _http_get_probe(url: str, timeout: float = LIVE_PROBE_TIMEOUT_S) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        method="GET",
        headers={"User-Agent": "HacDaoProgressHub/1.0 (Local Read-Only Audit)"},
    )
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read(256 * 1024).decode("utf-8", errors="ignore")
            return {
                "ok": True,
                "status": int(resp.status),
                "ms": int((time.monotonic() - t0) * 1000),
                "body": body,
                "error": None,
            }
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read(64 * 1024).decode("utf-8", errors="ignore")
        except Exception:
            body = ""
        return {
            "ok": False,
            "status": int(exc.code),
            "ms": int((time.monotonic() - t0) * 1000),
            "body": body,
            "error": f"HTTP {exc.code}",
        }
    except Exception as exc:
        return {
            "ok": False,
            "status": 0,
            "ms": int((time.monotonic() - t0) * 1000),
            "body": "",
            "error": str(exc),
        }


class LiveProbeCache:
    def __init__(self, origin: str = DEFAULT_SITE_ORIGIN, ttl_s: float = LIVE_PROBE_CACHE_TTL_S, fetcher=_http_get_probe) -> None:
        self.origin = origin.rstrip("/")
        self.ttl_s = ttl_s
        self.fetcher = fetcher
        self._lock = threading.Lock()
        self._cached: dict[str, Any] | None = None
        self._cached_at: float = 0.0

    def get(self, *, refresh: bool = False) -> dict[str, Any]:
        with self._lock:
            if not refresh and self._cached is not None and (time.monotonic() - self._cached_at) < self.ttl_s:
                return dict(self._cached, from_cache=True)

        result = self._run_probes()
        with self._lock:
            self._cached = result
            self._cached_at = time.monotonic()
        return dict(result, from_cache=False)

    def _run_probes(self) -> dict[str, Any]:
        ts = int(time.time())
        ver_res = self.fetcher(f"{self.origin}/api/version?t={ts}")
        man_res = self.fetcher(f"{self.origin}/api/catalog/manifest")
        sm_res = self.fetcher(f"{self.origin}/sitemap.xml")
        genre_res = self.fetcher(f"{self.origin}/the-loai/tien-hiep")
        nf_res = self.fetcher(f"{self.origin}/__seo_404_probe_local__")
        rob_res = self.fetcher(f"{self.origin}/robots.txt")

        version_data: dict[str, Any] = {}
        if ver_res["ok"]:
            try:
                version_data = json.loads(ver_res["body"])
            except json.JSONDecodeError:
                pass

        manifest_data: dict[str, Any] = {}
        if man_res["ok"]:
            try:
                manifest_data = json.loads(man_res["body"])
            except json.JSONDecodeError:
                pass

        sm_body = sm_res["body"] if sm_res["ok"] else ""
        sitemap_info = {
            "ok": sm_res["ok"],
            "status": sm_res["status"],
            "ms": sm_res["ms"],
            "static": len(re.findall(r"/sitemaps/static\.xml", sm_body)),
            "novels": len(re.findall(r"/sitemaps/novels-\d+\.xml", sm_body)),
            "authors": len(re.findall(r"/sitemaps/authors-\d+\.xml", sm_body)),
        }

        genre_title_match = re.search(r"<title[^>]*>([^<]+)</title>", genre_res["body"], re.IGNORECASE)
        genre_ok = genre_res["status"] == 200 and bool(genre_title_match) and "tiên hiệp" in genre_title_match.group(1).lower()

        nf_noindex = bool(re.search(r'name=["\']robots["\'][^>]*noindex', nf_res["body"], re.IGNORECASE))
        anti_soft404_ok = nf_res["status"] == 404 and nf_noindex

        robots_ok = rob_res["status"] == 200 and "sitemap:" in rob_res["body"].lower() and "disallow: /library" in rob_res["body"].lower()

        return {
            "origin": self.origin,
            "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "version": {
                "ok": ver_res["ok"],
                "status": ver_res["status"],
                "ms": ver_res["ms"],
                "commit_sha": version_data.get("commit_sha"),
                "build_time": version_data.get("build_time"),
                "cf_deployed_at": version_data.get("cf_deployed_at"),
                "error": ver_res["error"],
            },
            "manifest": {
                "ok": man_res["ok"],
                "status": man_res["status"],
                "ms": man_res["ms"],
                "version": manifest_data.get("version"),
                "generated_at": manifest_data.get("generated_at"),
                "total_novels": manifest_data.get("total_novels"),
                "total_authors": manifest_data.get("total_authors"),
                "error": man_res["error"],
            },
            "sitemap": sitemap_info,
            "checks": {
                "genre_landing": {
                    "ok": genre_ok,
                    "status": genre_res["status"],
                    "ms": genre_res["ms"],
                    "title": genre_title_match.group(1).strip() if genre_title_match else "",
                },
                "anti_soft404": {
                    "ok": anti_soft404_ok,
                    "status": nf_res["status"],
                    "ms": nf_res["ms"],
                    "has_noindex": nf_noindex,
                },
                "robots": {
                    "ok": robots_ok,
                    "status": rob_res["status"],
                    "ms": rob_res["ms"],
                },
            },
        }


# ── GSC CSV Analysis (tái dùng trực tiếp tools/seo_gsc_striking.py) ──────────

def analyze_gsc_csv_texts(
    *,
    queries_csv: str = "",
    pages_csv: str = "",
    label: str = "",
) -> dict[str, Any]:
    if not queries_csv.strip() and not pages_csv.strip():
        raise ValueError("Cần cung cấp ít nhất Queries.csv hoặc Pages.csv")

    query_rows = []
    page_rows = []
    with tempfile.TemporaryDirectory(prefix="hd_gsc_") as tmpdir:
        tmp = Path(tmpdir)
        if queries_csv.strip():
            qp = tmp / "Queries.csv"
            qp.write_text(queries_csv, encoding="utf-8")
            query_rows = load_gsc_csv(qp)
        if pages_csv.strip():
            pp = tmp / "Pages.csv"
            pp.write_text(pages_csv, encoding="utf-8")
            page_rows = load_gsc_csv(pp)

    primary_rows = query_rows or page_rows
    striking = find_striking_distance(primary_rows, top=25)
    low_ctr = find_low_ctr(primary_rows, top=25)
    cannibal = find_cannibalization(page_rows, top=20) if page_rows else []

    total_clicks = sum(r.clicks for r in primary_rows)
    total_impressions = sum(r.impressions for r in primary_rows)
    avg_ctr_pct = round((total_clicks / total_impressions) * 100, 2) if total_impressions else 0.0
    top10_count = sum(1 for r in primary_rows if 0 < r.position <= 10.0)

    def _row_dict(r) -> dict[str, Any]:
        return {
            "key": r.key,
            "clicks": r.clicks,
            "impressions": r.impressions,
            "ctr_pct": round(r.ctr * 100, 2),
            "position": r.position,
            "click_upside": r.click_upside,
        }

    return {
        "label": label.strip() or f"Đợt GSC ({datetime.now().strftime('%d/%m/%Y')})",
        "date": datetime.now().strftime("%Y-%m-%d"),
        "summary": {
            "query_count": len(query_rows),
            "page_count": len(page_rows),
            "total_clicks": total_clicks,
            "total_impressions": total_impressions,
            "avg_ctr_pct": avg_ctr_pct,
            "top10_count": top10_count,
            "striking_count": len(striking),
            "low_ctr_count": len(low_ctr),
            "cannibalization_count": len(cannibal),
        },
        "striking": [_row_dict(r) for r in striking],
        "low_ctr": [_row_dict(r) for r in low_ctr],
        "cannibalization": [
            {**asdict(c), "chapter_share_pct": round(c.chapter_share * 100, 1)}
            for c in cannibal
        ],
    }


def sample_gsc_csvs() -> dict[str, str]:
    """Dữ liệu mẫu chuẩn GSC để người dùng thử giao diện trước khi xuất CSV thật."""
    queries = "\n".join([
        "Top queries,Clicks,Impressions,CTR,Position",
        "sớm đăng lục thế giới trò chơi,124,1420,8.73%,4.2",
        "lãnh chúa cầu sinh thiên phú hợp thành,42,1850,2.27%,6.8",
        "truyện tiên hiệp hay,18,2100,0.86%,12.4",
        "đại việt sử ký toàn thư online,31,1120,2.77%,9.6",
        "tải epub truyện tiên hiệp full,12,960,1.25%,14.1",
        "bá tước monte cristo full,9,640,1.41%,15.8",
        "tam quốc diễn nghĩa phan kế bính,28,1340,2.09%,7.1",
        "truyện hệ thống không quảng cáo,6,480,1.25%,11.2",
    ])
    pages = "\n".join([
        "Top pages,Clicks,Impressions,CTR,Position",
        "https://hacdaotruyen.com/novel/som-dang-luc-the-gioi-tro-choi-bat-dau-thong-gia-nu-de,65,800,8.13%,4.5",
        "https://hacdaotruyen.com/novel/som-dang-luc-the-gioi-tro-choi-bat-dau-thong-gia-nu-de/read/1,59,1100,5.36%,5.1",
        "https://hacdaotruyen.com/novel/lanh-chua-cau-sinh-thien-phu-hop-thanh,42,1850,2.27%,6.8",
        "https://hacdaotruyen.com/the-loai/tien-hiep,18,2100,0.86%,12.4",
    ])
    return {"queries_csv": queries, "pages_csv": pages}


def build_smart_alerts(
    git_info: dict[str, Any],
    live_info: dict[str, Any] | None,
    novels_summary: dict[str, Any],
    budget_info: dict[str, Any],
) -> list[dict[str, str]]:
    alerts: list[dict[str, str]] = []
    if git_info.get("dev_ahead_of_prod", 0) > 0:
        alerts.append({
            "level": "warn",
            "title": f"Nhánh dev đang đi trước prod {git_info['dev_ahead_of_prod']} commit",
            "detail": f"dev={git_info.get('dev_sha')} vs prod={git_info.get('prod_sha')}. Merge dev → prod khi sẵn sàng deploy.",
        })
    if live_info:
        sm = live_info.get("sitemap") or {}
        if sm.get("ok") and sm.get("authors", 0) == 0:
            alerts.append({
                "level": "warn",
                "title": "Sitemap tác giả (/sitemaps/authors-*.xml) chưa bật trên live",
                "detail": "Chạy GitHub Actions 'Build Catalog Snapshot (R2)' với force=true để ghi total_authors vào manifest.json.",
            })
        checks = live_info.get("checks") or {}
        if checks.get("anti_soft404") and not checks["anti_soft404"].get("ok"):
            alerts.append({
                "level": "error",
                "title": "Kiểm tra chống Soft-404 chưa đạt trên live",
                "detail": f"Status={checks['anti_soft404'].get('status')}, noindex={checks['anti_soft404'].get('has_noindex')}.",
            })
    if novels_summary.get("needs_fix", 0) > 0:
        alerts.append({
            "level": "info",
            "title": f"Còn {novels_summary['needs_fix']} truyện local cần chuẩn hóa metadata",
            "detail": "Mở Tab Metadata & SERP Preview để lọc và sửa trực tiếp.",
        })
    if budget_info.get("available"):
        r2_pct = round((budget_info["r2_ops"] / max(budget_info.get("r2_budget", 2000), 1)) * 100)
        if r2_pct >= 80:
            alerts.append({
                "level": "warn",
                "title": f"Ngân sách ghi R2 tháng {budget_info['r2_month']} đã chạm {r2_pct}%",
                "detail": f"{budget_info['r2_ops']}/{budget_info['r2_budget']} ops. Kiểm tra tools/budget_status.py trước đợt sync lớn.",
            })
    if not alerts:
        alerts.append({
            "level": "ok",
            "title": "Hệ thống sạch và đồng bộ",
            "detail": "Không phát hiện cảnh báo kỹ thuật hay metadata nào cần xử lý gấp.",
        })
    return alerts
