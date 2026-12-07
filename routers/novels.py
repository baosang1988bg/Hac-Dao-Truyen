"""
routers/novels.py
-----------------
Endpoint quản lý truyện: danh sách, chi tiết, catalog, glossary.
"""

import os
import re
import json
import math
import importlib.util
from datetime import datetime, timezone
from typing import Dict

from fastapi import APIRouter, HTTPException, Depends, Header
from fastapi.responses import FileResponse
from pydantic import BaseModel

from novel_manager import load_novel
from auth import require_admin, _is_valid as _is_valid_token
from security_utils import validate_slug, safe_novel_dir
from publish_status import is_published

router = APIRouter()

NOVELS_DIR = "novels"

# Các field công khai của novel.json — KHÔNG trả glossary (nặng hàng trăm KB)
# và KHÔNG trả source_url/last_translated_url (lộ nguồn crawl) cho guest.
_PUBLIC_FIELDS = (
    "slug", "title", "original_title", "author", "genre", "notes",
    "total_chapters", "cover_url", "translation_style",
)

_SPLIT_PART_RE = re.compile(r'^(.+)-(\d+)_VI\.md$')


def _is_admin_request(authorization: str) -> bool:
    """Kiểm tra header Authorization có phải token admin hợp lệ (không raise)."""
    if not authorization.startswith("Bearer "):
        return False
    return _is_valid_token(authorization[len("Bearer "):].strip())


def _public_view(data: dict) -> dict:
    """Lọc novel.json về whitelist field công khai."""
    return {k: data.get(k) for k in _PUBLIC_FIELDS if k in data}


def _translated_stats(slug: str) -> dict:
    """
    Thống kê thư mục translated/ của 1 truyện (1 lần listdir):
    - chapter_count: số chương đã dịch (lọc file phần split khi bản merge đã tồn tại)
    - last_translated_at: mtime file mới nhất (epoch, None nếu chưa có)
    - latest_chapter_title: tiêu đề (dòng '# ...') của file mới nhất
    """
    trans_dir = os.path.join(NOVELS_DIR, slug, "translated")
    if not os.path.isdir(trans_dir):
        return {"chapter_count": 0, "last_translated_at": None, "latest_chapter_title": None}

    all_md = set(f for f in os.listdir(trans_dir) if f.endswith("_VI.md"))
    filtered = []
    for f in all_md:
        m = _SPLIT_PART_RE.match(f)
        if m and f"{m.group(1)}_VI.md" in all_md:
            continue  # phần split đã có bản merge → bỏ
        filtered.append(f)

    if not filtered:
        return {"chapter_count": 0, "last_translated_at": None, "latest_chapter_title": None}

    newest, newest_mtime = None, 0.0
    for f in filtered:
        try:
            mt = os.path.getmtime(os.path.join(trans_dir, f))
        except OSError:
            continue
        if mt > newest_mtime:
            newest, newest_mtime = f, mt

    latest_title = None
    if newest:
        latest_title = newest.replace("_VI.md", "")
        try:
            with open(os.path.join(trans_dir, newest), encoding="utf-8") as fh:
                for line in fh.readlines()[:10]:
                    if line.startswith("# "):
                        latest_title = line[2:].strip()
                        break
        except Exception:
            pass

    return {
        "chapter_count": len(filtered),
        "last_translated_at": newest_mtime or None,
        "latest_chapter_title": latest_title,
    }


class GlossaryUpdateRequest(BaseModel):
    glossary: Dict[str, str]


# B01/B02: contract phải khớp Worker Cloudflare (src/index.js getNovels) —
# cùng envelope {novels,total,page,limit,pages} và cùng bộ tham số query, để
# frontend dùng chung 1 adapter cho cả 2 backend thay vì .find()/mảng trần
# (bug cũ: AccountPage.jsx .find() trên object cloud → mất bookmark trang sau).
_SORT_KEYS = {
    # Local không có 'views'/'rating' (khái niệm engagement chỉ tồn tại ở D1
    # Cloudflare) — fallback về 'updated_at' (last_translated_at), ghi rõ giới
    # hạn này thay vì giả lập số liệu không có thật.
    'updated_at': 'last_translated_at',
    'chapter_count': 'chapter_count',
    'title': 'title',
    'views': 'last_translated_at',
    'rating': 'last_translated_at',
}


@router.get("/api/novels")
def list_novels(
    q: str = "", sort: str = "updated_at", order: str = "desc",
    genre: str = "", status: str = "", has_epub: str = "",
    page: int = 1, limit: int = 48,
):
    """
    Danh sách truyện (public, gọn nhẹ):
    chỉ field whitelist + số liệu thật (chapter_count, last_translated_at,
    latest_chapter_title, glossary_count). KHÔNG trả glossary/source_url.

    Hỗ trợ q/sort/order/genre/status/has_epub/page/limit — cùng tham số với
    Worker Cloudflare, trả cùng envelope {novels,total,page,limit,pages}.
    """
    page = max(1, page)
    limit = min(200, max(1, limit))

    if not os.path.exists(NOVELS_DIR):
        return {"novels": [], "total": 0, "page": page, "limit": limit, "pages": 0}

    novels = []
    for slug in sorted(os.listdir(NOVELS_DIR)):
        json_path = os.path.join(NOVELS_DIR, slug, "novel.json")
        if not os.path.isfile(json_path):
            continue
        try:
            with open(json_path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except json.JSONDecodeError:
            continue
        # F03: truyện bị gỡ (takedown) không xuất hiện trong danh sách công
        # khai — không xóa dữ liệu, chỉ ẩn. Đây là bộ lọc SỚM NHẤT có thể
        # (trước cả whitelist field) để không lộ dù chỉ 1 field qua leak khác.
        if not data.get("published", True):
            continue
        item = _public_view(data)
        item["slug"] = item.get("slug") or slug
        item["glossary_count"] = len(data.get("glossary", {}) or {})
        item.update(_translated_stats(slug))
        novels.append(item)

    q_norm = q.strip().lower()
    if q_norm:
        def _match(n):
            haystacks = (n.get("title"), n.get("slug"), n.get("author"), n.get("original_title"))
            return any(q_norm in str(h or "").lower() for h in haystacks)
        novels = [n for n in novels if _match(n)]

    genre_norm = genre.strip().lower()
    if genre_norm:
        novels = [n for n in novels if genre_norm in str(n.get("genre") or "").lower()]

    if status in ("ongoing", "completed"):
        novels = [n for n in novels if n.get("status") == status]

    if has_epub in ("1", "true"):
        # Local không có cờ has_epub lưu sẵn — EPUB được build on-demand từ
        # translated/ (xem download_epub), nên "có epub" ~ "đã có ít nhất 1
        # chương dịch". Đây là xấp xỉ hợp lý, không phải field lưu trữ thật.
        novels = [n for n in novels if (n.get("chapter_count") or 0) > 0]

    sort_key = _SORT_KEYS.get(sort, 'last_translated_at')
    reverse = order.lower() != 'asc'
    novels.sort(key=lambda n: (n.get(sort_key) is None, n.get(sort_key) or ''), reverse=reverse)

    total = len(novels)
    pages = math.ceil(total / limit) if total else 0
    start = (page - 1) * limit
    page_items = novels[start:start + limit]

    return {"novels": page_items, "total": total, "page": page, "limit": limit, "pages": pages}


_EDITION_CODE_RE = re.compile(r"^[a-z0-9-]{1,40}$")
_EDITION_KINDS = frozenset({"ai", "human", "convert"})


def _list_local_editions(slug: str) -> list[dict]:
    """Đọc các bản dịch phụ đang `published=True` trong `novels/<slug>/editions/<code>/`."""
    ed_root = os.path.join(NOVELS_DIR, slug, "editions")
    if not os.path.isdir(ed_root):
        return []
    result = []
    for code in sorted(os.listdir(ed_root)):
        if code == "he-thong" or not _EDITION_CODE_RE.match(code):
            continue
        ed_dir = os.path.join(ed_root, code)
        meta_path = os.path.join(ed_dir, "edition.json")
        trans_dir = os.path.join(ed_dir, "translated")
        if not os.path.isfile(meta_path) or not os.path.isdir(trans_dir):
            continue
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            continue
        if not isinstance(meta, dict) or not meta.get("published", False):
            continue
        ch_files = [fn for fn in os.listdir(trans_dir) if fn.endswith("_VI.md")]
        if not ch_files:
            continue
        kind = meta.get("kind") if meta.get("kind") in _EDITION_KINDS else "human"
        result.append({
            "code": code,
            "name": meta.get("name") or code,
            "translator": meta.get("translator") or "",
            "kind": kind,
            "license_note": meta.get("license_note") or "",
            "chapter_count": len(ch_files),
            "updated_at": None,
            "default": False,
        })
    return result


@router.get("/api/novels/{slug}")
def get_novel(slug: str, authorization: str = Header(default="")):
    """
    Chi tiết truyện.
    Guest: chỉ field công khai + thống kê. Admin (Bearer hợp lệ): full novel.json
    (gồm glossary — cần cho trang quản trị).
    """
    validate_slug(slug)
    json_path = os.path.join(NOVELS_DIR, slug, "novel.json")
    if not os.path.isfile(json_path):
        raise HTTPException(status_code=404, detail="Novel not found")
    with open(json_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    edition_count = len(_list_local_editions(slug))
    if _is_admin_request(authorization):
        # Admin vẫn xem được truyện đã gỡ (để quản lý/restore) — field
        # `published` nằm sẵn trong `data` (novel.json), không cần thêm gì.
        data.setdefault("slug", slug)
        data.update(_translated_stats(slug))
        data["glossary_count"] = len(data.get("glossary", {}) or {})
        data["edition_count"] = edition_count
        return data

    if not data.get("published", True):
        # F03: guest coi truyện bị gỡ như KHÔNG tồn tại — không phân biệt với
        # 404 thật để tránh xác nhận sự tồn tại của nội dung đã bị gỡ.
        raise HTTPException(status_code=404, detail="Novel not found")

    item = _public_view(data)
    item["slug"] = item.get("slug") or slug
    item["glossary_count"] = len(data.get("glossary", {}) or {})
    item["edition_count"] = edition_count
    item.update(_translated_stats(slug))
    return item


@router.get("/api/novels/{slug}/editions")
def get_novel_editions(slug: str):
    """Danh sách bản dịch của truyện (khớp contract Cloudflare Worker `GET /api/novels/:slug/editions`)."""
    validate_slug(slug)
    if not is_published(slug):
        raise HTTPException(status_code=404, detail="Novel not found")
    default_stats = _translated_stats(slug)
    editions = [
        {
            "code": "he-thong",
            "name": "Bản dịch hệ thống",
            "translator": "Hắc Đạo Truyện",
            "kind": "ai",
            "license_note": "",
            "chapter_count": default_stats["chapter_count"],
            "updated_at": None,
            "default": True,
        }
    ]
    editions.extend(_list_local_editions(slug))
    return {"slug": slug, "default": "he-thong", "editions": editions}


@router.post("/api/novels/{slug}/glossary", dependencies=[Depends(require_admin)])
def update_glossary(slug: str, req: GlossaryUpdateRequest):
    """Cập nhật từ điển. (admin)"""
    validate_slug(slug)
    try:
        profile = load_novel(slug)
        profile.glossary = req.glossary
        profile.save()
        return {"status": "success", "message": "Glossary updated"}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Novel not found")


# ── F03: Takedown / restore ─────────────────────────────────────────────────
# Nhật ký thao tác admin — append-only, KHÔNG có API sửa/xóa dòng đã ghi.
_ADMIN_ACTIONS_LOG = os.path.join("data", "admin_actions.log")


class TakedownRequest(BaseModel):
    reason: str = ""
    license_note: str = ""


def _log_admin_action(action: str, slug: str, note: str) -> None:
    os.makedirs(os.path.dirname(_ADMIN_ACTIONS_LOG), exist_ok=True)
    entry = {
        "action": action, "slug": slug, "note": note,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    with open(_ADMIN_ACTIONS_LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


@router.post("/api/admin/novels/{slug}/takedown", dependencies=[Depends(require_admin)])
def takedown_novel(slug: str, req: TakedownRequest):
    """Gỡ xuất bản 1 truyện (khỏi mọi đường đọc công khai) — KHÔNG xóa dữ liệu.
    Tách biệt hoàn toàn khỏi status ongoing/completed."""
    validate_slug(slug)
    try:
        profile = load_novel(slug)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Novel not found")
    profile.published = False
    profile.takedown_reason = req.reason
    profile.takedown_at = datetime.now(timezone.utc).isoformat()
    if req.license_note:
        profile.license_note = req.license_note
    profile.save()
    _log_admin_action("takedown", slug, req.reason)
    return {"status": "success", "published": False}


@router.post("/api/admin/novels/{slug}/restore", dependencies=[Depends(require_admin)])
def restore_novel(slug: str):
    """Khôi phục xuất bản 1 truyện đã bị gỡ."""
    validate_slug(slug)
    try:
        profile = load_novel(slug)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Novel not found")
    profile.published = True
    profile.takedown_reason = ""
    profile.takedown_at = ""
    profile.save()
    _log_admin_action("restore", slug, "")
    return {"status": "success", "published": True}


@router.get("/api/config")
def get_public_config():
    """Cấu hình public cho frontend — hiện chỉ kênh liên hệ (vd cho form báo
    cáo bản quyền/takedown). Không bịa địa chỉ liên hệ: rỗng nếu chưa cấu
    hình qua env, frontend tự ẩn phần liên hệ khi rỗng."""
    return {"contact_email": os.getenv("CONTACT_EMAIL", "")}


@router.get("/api/novels/{slug}/epub")
def download_epub(slug: str):
    """
    Tải EPUB của truyện (public) — roadmap 2.2.

    Cache tại novels/<slug>/book.epub; tự build lại (ebooklib) khi chưa có
    hoặc khi translated/ có file mới hơn file EPUB đã build.
    """
    validate_slug(slug)
    novel_dir = os.path.join(NOVELS_DIR, slug)
    if not os.path.isfile(os.path.join(novel_dir, "novel.json")):
        raise HTTPException(status_code=404, detail="Novel not found")
    if not is_published(slug):
        raise HTTPException(status_code=404, detail="Novel not found")

    trans_dir = os.path.join(novel_dir, "translated")
    md_files = (
        [os.path.join(trans_dir, f) for f in os.listdir(trans_dir) if f.endswith(".md")]
        if os.path.isdir(trans_dir) else []
    )
    if not md_files:
        raise HTTPException(status_code=404, detail="Truyện chưa có chương dịch nào")

    newest_mtime = 0.0
    for p in md_files:
        try:
            newest_mtime = max(newest_mtime, os.path.getmtime(p))
        except OSError:
            continue

    epub_path = os.path.join(novel_dir, "book.epub")
    stale = (not os.path.isfile(epub_path)) or os.path.getmtime(epub_path) < newest_mtime
    if stale:
        if importlib.util.find_spec("ebooklib") is None:
            raise HTTPException(
                status_code=503,
                detail="Chưa cài ebooklib nên không build được EPUB — chạy `pip install ebooklib` rồi thử lại.",
            )
        try:
            from tools.build_epub import build_novel_epub
            build_novel_epub(slug, novels_dir=NOVELS_DIR, out_path=epub_path,
                             prefer_ebooklib=True, quiet=True)
        except (FileNotFoundError, RuntimeError) as e:
            raise HTTPException(status_code=404, detail=f"Không build được EPUB: {e}")
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Build EPUB lỗi: {e}")

    # Filename đẹp: "<Title> (<N> chuong).epub"
    title = slug
    try:
        with open(os.path.join(novel_dir, "novel.json"), encoding="utf-8") as f:
            title = json.load(f).get("title") or slug
    except Exception:
        pass
    n_chapters = _translated_stats(slug)["chapter_count"]
    filename = f"{title} ({n_chapters} chuong).epub"

    return FileResponse(epub_path, media_type="application/epub+zip", filename=filename)


@router.get("/api/novels/{slug}/qa", dependencies=[Depends(require_admin)])
def get_qa_report(slug: str, refresh: int = 0):
    """
    Báo cáo QA chất lượng dịch của truyện (admin) — roadmap 3.5.

    Đọc novels/<slug>/qa_report.json (do tools/qa_check.py sinh ra).
    Query `?refresh=1` → chạy lại qa_check cho truyện này (import hàm,
    không subprocess) rồi trả kết quả mới.
    """
    validate_slug(slug)
    novel_dir = os.path.join(NOVELS_DIR, slug)
    if not os.path.isfile(os.path.join(novel_dir, "novel.json")):
        raise HTTPException(status_code=404, detail="Novel not found")

    if refresh:
        try:
            from tools.qa_check import run_qa
            return run_qa(slug)
        except FileNotFoundError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"QA check lỗi: {e}")

    report_path = os.path.join(novel_dir, "qa_report.json")
    if not os.path.isfile(report_path):
        raise HTTPException(
            status_code=404,
            detail=(
                "Chưa có qa_report.json — chạy "
                f"`python3 tools/qa_check.py --slug {slug}` hoặc gọi lại với ?refresh=1"
            ),
        )
    try:
        with open(report_path, encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Không đọc được qa_report.json: {e}")


@router.get("/api/novels/{slug}/catalog")
def get_novel_catalog(slug: str):
    """Lấy danh sách catalog chương của truyện từ catalog.json."""
    if not is_published(slug):
        raise HTTPException(status_code=404, detail="Novel not found")
    catalog_path = os.path.join(safe_novel_dir(slug), "catalog.json")
    if not os.path.exists(catalog_path):
        return []
    try:
        with open(catalog_path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error reading catalog: {e}")
