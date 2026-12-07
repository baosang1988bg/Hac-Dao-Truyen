"""Unit tests cho tools/rolling_translator.py và POST /api/novels/{slug}/prefetch-ai."""

import asyncio
import json
from fastapi.testclient import TestClient

import api
import auth
import state
from tools.rolling_translator import plan_rolling_window, run_rolling_prefetch


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_plan_and_run_rolling_prefetch_skips_existing_and_passes_summary(tmp_path):
    # ci-demo đã có sẵn chương 1, 2 trong translated/ (do conftest tạo)
    novel_dir = tmp_path / "novels" / "ci-demo"
    (novel_dir / "text_raw").mkdir(exist_ok=True)
    (novel_dir / "text_raw" / "0003_chuong-3.txt").write_text("第3章 试炼\n\n林渊踏入试炼场。", encoding="utf-8")
    (novel_dir / "text_raw" / "0004_chuong-4.txt").write_text("第4章 突破\n\n剑气冲霄。", encoding="utf-8")

    plan = plan_rolling_window("ci-demo", from_chapter=1, window=5, novels_base=tmp_path / "novels")
    assert [p["number"] for p in plan] == [3, 4]

    seen_summaries = []

    class _FakeTranslator:
        def translate_chapter(self, title, content, glossary=None, translation_style="", previous_summary=""):
            seen_summaries.append(previous_summary)
            return f"# {title}\n\nBản dịch AI: {content}", f"Tóm tắt {title}", {"cost_usd": 0.0}

    stats = _run(
        run_rolling_prefetch(
            slug="ci-demo",
            from_chapter=1,
            window=5,
            novels_base=tmp_path / "novels",
            translator=_FakeTranslator(),
        )
    )
    assert stats["planned"] == 2
    assert stats["translated"] == 2
    assert stats["from_raw"] == 2
    assert stats["crawled"] == 0
    assert seen_summaries == ["", "Tóm tắt 第3章 试炼"]
    assert (novel_dir / "translated" / "0003_chuong-3_VI.md").is_file()
    assert (novel_dir / "translated" / "0004_chuong-4_VI.md").is_file()


def test_prefetch_ai_endpoint_auth_and_conflict_guard(tmp_path, monkeypatch):
    client = TestClient(api.app)
    assert client.post("/api/novels/ci-demo/prefetch-ai", json={"from_chapter": 1, "window": 5}).status_code == 401

    monkeypatch.setattr(auth, "ADMIN_PASSWORD", "pw-test")
    token = client.post("/api/auth/login", json={"password": "pw-test"}).json()["token"]
    headers = {"Authorization": f"Bearer {token}"}

    # Không có raw chương 3+ → already_done
    r_done = client.post("/api/novels/ci-demo/prefetch-ai", headers=headers, json={"from_chapter": 1, "window": 2})
    assert r_done.status_code == 200
    assert r_done.json()["status"] == "already_done"

    # Thêm raw chương 3 nhưng giả lập có task đang chạy → 409 Conflict
    raw_dir = tmp_path / "novels" / "ci-demo" / "text_raw"
    raw_dir.mkdir(exist_ok=True)
    (raw_dir / "0003_ch3.txt").write_text("第3章\n\nNội dung raw.", encoding="utf-8")
    state.translation_tasks["ci-demo"] = {"status": "running"}
    r_conflict = client.post("/api/novels/ci-demo/prefetch-ai", headers=headers, json={"from_chapter": 3, "window": 5})
    assert r_conflict.status_code == 409
