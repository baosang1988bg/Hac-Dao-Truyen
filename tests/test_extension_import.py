"""Unit tests cho routers/extension_import.py — xác thực admin, bảo toàn tên Việt, nhập mục lục & chương."""

import json
import os
from fastapi.testclient import TestClient

import api
import auth
import routers.extension_import as ext_mod
import security_utils


def _admin_headers(monkeypatch) -> dict[str, str]:
    monkeypatch.setattr(auth, "ADMIN_PASSWORD", "test-secret-pass")
    client = TestClient(api.app)
    resp = client.post("/api/auth/login", json={"password": "test-secret-pass"})
    assert resp.status_code == 200
    token = resp.json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_extension_endpoints_require_admin_auth():
    client = TestClient(api.app)
    assert client.get("/api/import/extension/status").status_code == 401
    assert client.post("/api/import/extension/catalog", json={
        "source_url": "https://example.com/book/1/",
        "original_title": "测试小说",
    }).status_code == 401
    assert client.post("/api/import/extension/chapter", json={
        "slug": "demo",
        "chapter_number": 1,
        "content_raw": "测试内容",
    }).status_code == 401


def test_extension_import_catalog_preserves_vietnamese_title_and_merges_chapters(tmp_path, monkeypatch):
    novels_root = tmp_path / "novels"
    monkeypatch.setattr(ext_mod, "validate_source_url", lambda url: None)

    headers = _admin_headers(monkeypatch)
    client = TestClient(api.app)

    # 1. Tạo mới truyện từ trang Trung có chỉ định tên Việt
    resp1 = client.post("/api/import/extension/catalog", headers=headers, json={
        "title_vi": "Vạn Giới Kiếm Tôn",
        "original_title": "万界剑尊",
        "author": "青莲剑客",
        "source_url": "https://twkan.com/book/99/index.html",
        "chapters": [
            {"number": 1, "original_title": "第1章 初入宗门", "url": "https://twkan.com/txt/99/1"},
            {"number": 2, "original_title": "第2章 觉醒剑体", "url": "https://twkan.com/txt/99/2"},
        ],
    })
    assert resp1.status_code == 200
    body1 = resp1.json()
    assert body1["created"] is True
    assert body1["slug"] == "van-gioi-kiem-ton"
    assert body1["title"] == "Vạn Giới Kiếm Tôn"
    assert body1["total_chapters"] == 2

    # 2. Gửi cập nhật thêm chương mới KHÔNG truyền title_vi → PHẢI giữ nguyên tên tiếng Việt
    resp2 = client.post("/api/import/extension/catalog", headers=headers, json={
        "slug": "van-gioi-kiem-ton",
        "original_title": "万界剑尊",
        "source_url": "https://twkan.com/book/99/index.html",
        "chapters": [
            {"number": 2, "original_title": "第2章 觉醒剑体", "url": "https://twkan.com/txt/99/2"},
            {"number": 3, "original_title": "第3章 剑气纵横", "url": "https://twkan.com/txt/99/3"},
        ],
    })
    assert resp2.status_code == 200
    body2 = resp2.json()
    assert body2["created"] is False
    assert body2["title"] == "Vạn Giới Kiếm Tôn"
    assert body2["total_chapters"] == 3
    assert body2["added_chapters"] == 1

    saved_profile = json.loads((novels_root / "van-gioi-kiem-ton" / "novel.json").read_text(encoding="utf-8"))
    assert saved_profile["title"] == "Vạn Giới Kiếm Tôn"
    assert saved_profile["original_title"] == "万界剑尊"

    # 3. Nhập 1 chương + auto_convert sang editions/convert
    resp3 = client.post("/api/import/extension/chapter", headers=headers, json={
        "slug": "van-gioi-kiem-ton",
        "chapter_number": 1,
        "original_title": "第1章 初入宗门",
        "content_raw": "林渊踏入青云宗，山风拂面。",
        "source_url": "https://twkan.com/txt/99/1",
        "auto_convert": True,
    })
    assert resp3.status_code == 200
    body3 = resp3.json()
    assert body3["converted_file"] == "0001_chuong-1_VI.md"
    assert (novels_root / "van-gioi-kiem-ton" / "text_raw" / body3["raw_file"]).is_file()
    ed_dir = novels_root / "van-gioi-kiem-ton" / "editions" / "convert"
    assert (ed_dir / "edition.json").is_file()
    assert (ed_dir / "translated" / "0001_chuong-1_VI.md").is_file()

    # 4. Status trả về truyện vừa tạo
    resp4 = client.get("/api/import/extension/status", headers=headers)
    assert resp4.status_code == 200
    slugs = [n["slug"] for n in resp4.json()["novels"]]
    assert "van-gioi-kiem-ton" in slugs


def test_extension_import_rejects_bad_slug_and_ssrf(tmp_path, monkeypatch):
    headers = _admin_headers(monkeypatch)
    client = TestClient(api.app)

    # SSRF internal URL bị chặn
    resp_ssrf = client.post("/api/import/extension/catalog", headers=headers, json={
        "title_vi": "Test",
        "source_url": "http://127.0.0.1:8080/internal",
    })
    assert resp_ssrf.status_code == 400

    # Path traversal slug bị chặn
    resp_slug = client.post("/api/import/extension/chapter", headers=headers, json={
        "slug": "../evil",
        "chapter_number": 1,
        "content_raw": "abc",
    })
    assert resp_slug.status_code == 400
