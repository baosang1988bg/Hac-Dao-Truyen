"""
routers/extension_import.py
---------------------------
Endpoint local cho Chrome Extension "1-Click Import":
- `GET  /api/import/extension/status`   — Kiểm tra kết nối + danh sách truyện hiện có (admin)
- `POST /api/import/extension/catalog`  — Tạo/cập nhật novel.json + catalog.json từ DOM tab Chrome (admin)
- `POST /api/import/extension/chapter`  — Lưu chương raw vào text_raw/ (+ tùy chọn convert ngay sang ?ban=convert) (admin)

Bảo mật:
- Mọi endpoint đều bắt buộc `Depends(require_admin)` (Bearer token từ `/api/auth/login`).
- Kiểm tra `validate_slug`, `safe_join`, `validate_source_url`.
- Tuyệt đối không ghi đè `title` tiếng Việt đã có bằng tiếng Trung.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from slugify import slugify

from auth import require_admin
from chapter_utils import safe_filename
from novel_manager import _atomic_write_json, _profile_lock
from security_utils import safe_join, safe_novel_dir, validate_slug, validate_source_url

router = APIRouter()

NOVELS_DIR = "novels"
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")

DEFAULT_CONVERT_EDITION_META = {
    "name": "Bản Convert nhanh (VietPhrase)",
    "translator": "Hắc Đạo Convert",
    "kind": "convert",
    "license_note": "Tự động chuyển ngữ VietPhrase cục bộ từ nguồn công khai",
    "published": True,
}


def _suggest_vi_title(raw_title: str) -> str:
    raw_title = (raw_title or "").strip()
    if not raw_title or not _CJK_RE.search(raw_title):
        return raw_title
    try:
        from tools.converter.vietphrase import VietphraseConverter

        conv = VietphraseConverter()
        vi = conv.convert_paragraph(raw_title).strip()
        if vi:
            return " ".join(w.capitalize() for w in vi.split())
    except Exception:
        pass
    return raw_title


class ExtensionChapterLink(BaseModel):
    number: int = Field(..., ge=0)
    title: str = ""
    original_title: str = ""
    url: str


class ExtensionCatalogRequest(BaseModel):
    slug: str = ""
    title_vi: str = ""
    original_title: str = ""
    author: str = ""
    cover_url: str = ""
    genre: str = ""
    synopsis: str = ""
    source_url: str
    chapters: List[ExtensionChapterLink] = Field(default_factory=list)


class ExtensionChapterRequest(BaseModel):
    slug: str
    chapter_number: int = Field(..., ge=0)
    original_title: str = ""
    content_raw: str
    source_url: str = ""
    auto_convert: bool = True


@router.get("/api/import/extension/status", dependencies=[Depends(require_admin)])
def extension_status():
    """Kiểm tra backend local đang chạy và trả danh sách truyện gần nhất để Extension chọn đích."""
    novels = []
    if os.path.isdir(NOVELS_DIR):
        entries = []
        for slug in os.listdir(NOVELS_DIR):
            json_path = os.path.join(NOVELS_DIR, slug, "novel.json")
            if not os.path.isfile(json_path):
                continue
            try:
                mtime = os.path.getmtime(json_path)
                with open(json_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
            except Exception:
                continue
            entries.append((
                mtime,
                {
                    "slug": data.get("slug") or slug,
                    "title": data.get("title") or slug,
                    "original_title": data.get("original_title") or "",
                    "total_chapters": int(data.get("total_chapters") or 0),
                    "last_chapter_number": int(data.get("last_chapter_number") or 0),
                },
            ))
        entries.sort(key=lambda item: item[0], reverse=True)
        novels = [item[1] for item in entries[:200]]
    return {"ok": True, "novels": novels}


@router.post("/api/import/extension/catalog", dependencies=[Depends(require_admin)])
def import_extension_catalog(req: ExtensionCatalogRequest):
    """Tạo hoặc cập nhật novel.json + catalog.json từ dữ liệu DOM gửi lên bởi Chrome Extension."""
    validate_source_url(req.source_url)

    suggested_vi = _suggest_vi_title(req.original_title)
    display_title = req.title_vi.strip() or suggested_vi or req.slug.strip()
    if not display_title:
        raise HTTPException(status_code=400, detail="Cần cung cấp tên truyện (title_vi hoặc original_title)")

    target_slug = req.slug.strip() or slugify(display_title) or slugify(req.original_title)
    if not target_slug:
        raise HTTPException(status_code=400, detail="Không thể tạo slug hợp lệ từ tên truyện")
    validate_slug(target_slug)

    novel_dir = safe_novel_dir(target_slug)
    os.makedirs(os.path.join(novel_dir, "text_raw"), exist_ok=True)
    os.makedirs(os.path.join(novel_dir, "translated"), exist_ok=True)

    novel_json_path = os.path.join(novel_dir, "novel.json")
    catalog_json_path = os.path.join(novel_dir, "catalog.json")

    created = not os.path.exists(novel_json_path)
    with _profile_lock(novel_json_path):
        existing: dict = {}
        if os.path.isfile(novel_json_path):
            try:
                with open(novel_json_path, "r", encoding="utf-8") as f:
                    existing = json.load(f)
            except Exception:
                existing = {}

        # Hợp nhất catalog cũ + mới (khử trùng lặp theo URL, giữ thứ tự)
        existing_catalog: list[dict] = []
        if os.path.isfile(catalog_json_path):
            try:
                with open(catalog_json_path, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                    if isinstance(loaded, list):
                        existing_catalog = loaded
            except Exception:
                existing_catalog = []

        seen_urls = {c.get("url") for c in existing_catalog if c.get("url")}
        added_count = 0
        for ch in req.chapters:
            ch_url = (ch.url or "").strip()
            if not ch_url or ch_url in seen_urls:
                continue
            try:
                validate_source_url(ch_url)
            except HTTPException:
                continue
            seen_urls.add(ch_url)
            ch_num = int(ch.number)
            orig_t = (ch.original_title or ch.title or f"第{ch_num}章").strip()
            existing_catalog.append({
                "number": ch_num,
                "title": f"Chương {ch_num}",
                "original_title": orig_t,
                "url": ch_url,
                "original_chapter_number": ch_num,
            })
            added_count += 1

        existing_catalog.sort(key=lambda item: (int(item.get("number") or 0), item.get("url") or ""))
        _atomic_write_json(catalog_json_path, existing_catalog)

        # Bảo toàn title tiếng Việt đã có — KHÔNG ghi đè bằng tiếng Trung
        existing_title = (existing.get("title") or "").strip()
        if req.title_vi.strip():
            final_title = req.title_vi.strip()
        elif existing_title and not _CJK_RE.search(existing_title):
            final_title = existing_title
        else:
            final_title = display_title

        first_ch_url = existing_catalog[0]["url"] if existing_catalog else req.source_url
        merged_profile = {
            **existing,
            "slug": target_slug,
            "title": final_title,
            "original_title": req.original_title.strip() or existing.get("original_title", ""),
            "author": req.author.strip() or existing.get("author", ""),
            "source_url": existing.get("source_url") or req.source_url,
            "genre": req.genre.strip() or existing.get("genre", "cultivation"),
            "last_translated_url": existing.get("last_translated_url") or first_ch_url,
            "last_chapter_number": int(existing.get("last_chapter_number") or 0),
            "total_chapters": len(existing_catalog),
            "glossary": existing.get("glossary", {}),
            "last_updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        }
        if req.cover_url.strip():
            merged_profile["cover_url"] = req.cover_url.strip()
        _atomic_write_json(novel_json_path, merged_profile)

    if req.synopsis.strip():
        syn_path = safe_join(novel_dir, "synopsis.md")
        if not os.path.exists(syn_path):
            with open(syn_path, "w", encoding="utf-8") as f:
                f.write(req.synopsis.strip() + "\n")

    return {
        "status": "ok",
        "slug": target_slug,
        "title": final_title,
        "created": created,
        "total_chapters": len(existing_catalog),
        "added_chapters": added_count,
    }


def _convert_raw_to_convert_edition(
    slug: str,
    chapter_number: int,
    original_title: str,
    content_raw: str,
    glossary: dict,
) -> str:
    """Chuyển đổi nhanh 1 chương raw sang bản `?ban=convert` chuẩn `editions/convert/`."""
    from tools.converter.vietphrase import VietphraseConverter

    ed_dir = safe_novel_dir(slug, os.path.join("editions", "convert"))
    trans_dir = os.path.join(ed_dir, "translated")
    os.makedirs(trans_dir, exist_ok=True)

    ed_json_path = os.path.join(ed_dir, "edition.json")
    if not os.path.exists(ed_json_path):
        _atomic_write_json(ed_json_path, dict(DEFAULT_CONVERT_EDITION_META))

    converter = VietphraseConverter(glossary or None)
    clean_orig = (original_title or f"Chương {chapter_number}").strip()
    vi_title = converter.convert_paragraph(clean_orig).strip() if _CJK_RE.search(clean_orig) else clean_orig
    if not vi_title.lower().startswith("chương "):
        vi_title = f"Chương {chapter_number}: {vi_title}"

    md_body = converter.convert_chapter(content_raw, chapter_title=vi_title)
    filename = f"{chapter_number:04d}_chuong-{chapter_number}_VI.md"
    out_path = safe_join(trans_dir, filename)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(md_body)
    return filename


@router.post("/api/import/extension/chapter", dependencies=[Depends(require_admin)])
def import_extension_chapter(req: ExtensionChapterRequest):
    """Lưu nội dung thô 1 chương từ tab Chrome vào text_raw/ và tùy chọn convert ngay sang ?ban=convert."""
    validate_slug(req.slug)
    if req.source_url:
        validate_source_url(req.source_url)

    content = (req.content_raw or "").strip()
    if not content:
        raise HTTPException(status_code=400, detail="Nội dung chương (content_raw) không được rỗng")

    novel_dir = safe_novel_dir(req.slug)
    novel_json_path = os.path.join(novel_dir, "novel.json")
    if not os.path.isfile(novel_json_path):
        raise HTTPException(status_code=404, detail=f"Không tìm thấy truyện '{req.slug}' — hãy nhập mục lục trước")

    raw_dir = os.path.join(novel_dir, "text_raw")
    os.makedirs(raw_dir, exist_ok=True)

    title_part = safe_filename(req.original_title or f"chuong-{req.chapter_number}")
    raw_filename = f"{req.chapter_number:04d}_{title_part}.txt"
    raw_path = safe_join(raw_dir, raw_filename)
    with open(raw_path, "w", encoding="utf-8") as f:
        if req.original_title.strip():
            f.write(req.original_title.strip() + "\n\n")
        f.write(content + "\n")

    glossary: dict = {}
    try:
        with open(novel_json_path, "r", encoding="utf-8") as f:
            glossary = (json.load(f) or {}).get("glossary") or {}
    except Exception:
        glossary = {}

    converted_file: Optional[str] = None
    if req.auto_convert:
        converted_file = _convert_raw_to_convert_edition(
            slug=req.slug,
            chapter_number=req.chapter_number,
            original_title=req.original_title,
            content_raw=content,
            glossary=glossary,
        )

    return {
        "status": "ok",
        "slug": req.slug,
        "chapter_number": req.chapter_number,
        "raw_file": raw_filename,
        "converted_file": converted_file,
        "chars": len(content),
    }
