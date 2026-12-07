import json

from tools import auto_check_novel


class _FakeResponse:
    def __init__(self, body: str):
        self._body = body.encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self):
        return self._body


def test_fetch_latest_chapters_parses_links(monkeypatch):
    def fake_urlopen(request, timeout):
        assert request.get_header("X-no-cache") == "true"
        assert timeout == 30
        return _FakeResponse(
            "* [第1512章 跨界征軍](https://www.novel543.com/0606657941/8096_1512.html)\n"
            "* [第1513章 一戰功成](https://www.novel543.com/0606657941/8096_1513.html)"
        )

    monkeypatch.setattr(auto_check_novel.urllib.request, "urlopen", fake_urlopen)

    chapters = auto_check_novel.fetch_latest_chapters("https://r.jina.ai/https://example.com/novel/")

    assert [c["number"] for c in chapters] == [1512, 1513]
    assert chapters[0]["url"] == "https://www.novel543.com/0606657941/8096_1512.html"


def test_fetch_latest_chapters_retries_without_nocache_on_401(monkeypatch):
    calls = []

    def fake_urlopen(request, timeout):
        calls.append(request)
        if len(calls) == 1:
            import urllib.error
            raise urllib.error.HTTPError(
                request.full_url, 401, "Unauthorized", {}, None
            )
        assert request.get_header("X-no-cache") is None
        assert request.get_header("X-cache-tolerance") is None
        return _FakeResponse(
            "* [第1512章 跨界征軍](https://www.novel543.com/0606657941/8096_1512.html)"
        )

    monkeypatch.setattr(auto_check_novel.urllib.request, "urlopen", fake_urlopen)

    chapters = auto_check_novel.fetch_latest_chapters("https://r.jina.ai/https://example.com/novel/")

    assert len(calls) == 2
    assert [c["number"] for c in chapters] == [1512]


def test_fetch_latest_chapters_uses_jina_api_key_when_configured(monkeypatch):
    seen = {}

    def fake_urlopen(request, timeout):
        seen["auth"] = request.get_header("Authorization")
        seen["nocache"] = request.get_header("X-no-cache")
        return _FakeResponse(
            "* [第1512章 跨界征軍](https://www.novel543.com/0606657941/8096_1512.html)"
        )

    monkeypatch.setenv("JINA_API_KEY", "jina_test_key_123")
    monkeypatch.setattr(auto_check_novel.urllib.request, "urlopen", fake_urlopen)

    chapters = auto_check_novel.fetch_latest_chapters("https://r.jina.ai/https://example.com/novel/")

    assert seen["auth"] == "Bearer jina_test_key_123"
    assert seen["nocache"] == "true"
    assert len(chapters) == 1


def test_discover_auto_check_slugs_reads_novel_json_flag(tmp_path, monkeypatch):
    novels_dir = tmp_path / "novels"
    (novels_dir / "truyen-bat").mkdir(parents=True)
    (novels_dir / "truyen-tat").mkdir(parents=True)
    (novels_dir / "truyen-khong-cau-hinh").mkdir(parents=True)

    (novels_dir / "truyen-bat" / "novel.json").write_text(
        json.dumps({"slug": "truyen-bat", "auto_check": {"enabled": True, "source_index_url": "https://x/"}}),
        encoding="utf-8",
    )
    (novels_dir / "truyen-tat" / "novel.json").write_text(
        json.dumps({"slug": "truyen-tat", "auto_check": {"enabled": False}}),
        encoding="utf-8",
    )
    (novels_dir / "truyen-khong-cau-hinh" / "novel.json").write_text(
        json.dumps({"slug": "truyen-khong-cau-hinh"}),
        encoding="utf-8",
    )

    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)

    assert auto_check_novel.discover_auto_check_slugs() == ["truyen-bat"]


def test_check_and_translate_novel_skips_when_auto_check_config_missing(tmp_path, monkeypatch):
    novels_dir = tmp_path / "novels"
    novel_dir = novels_dir / "truyen-thieu-cau-hinh"
    novel_dir.mkdir(parents=True)
    (novel_dir / "novel.json").write_text(
        json.dumps({"slug": "truyen-thieu-cau-hinh", "last_chapter_number": 5}),
        encoding="utf-8",
    )

    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)

    # Không có auto_check.source_index_url → bỏ qua êm, KHÔNG raise, KHÔNG
    # gọi mạng/dịch — đây là hành vi "cấu hình thiếu" khác với "lỗi hạ tầng".
    assert auto_check_novel.check_and_translate_novel("truyen-thieu-cau-hinh") is True


def test_check_and_translate_novel_reports_no_new_chapters(tmp_path, monkeypatch):
    novels_dir = tmp_path / "novels"
    novel_dir = novels_dir / "truyen-da-cap-nhat"
    novel_dir.mkdir(parents=True)
    (novel_dir / "novel.json").write_text(
        json.dumps({
            "slug": "truyen-da-cap-nhat",
            "last_chapter_number": 10,
            "auto_check": {"enabled": True, "source_index_url": "https://example.com/novel/"},
        }),
        encoding="utf-8",
    )

    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)
    monkeypatch.setattr(auto_check_novel, "fetch_latest_chapters", lambda url: [
        {"number": 9, "original_title": "第9章 x", "raw_title": "x", "url": "https://x/9"},
        {"number": 10, "original_title": "第10章 y", "raw_title": "y", "url": "https://x/10"},
    ])

    assert auto_check_novel.check_and_translate_novel("truyen-da-cap-nhat") is True


FAILED_BODY = "# Chương 1522: 局勢和種樹\n[Translation failed]\nError: No backend available\n"


def _make_novel_with_failed_chapter(tmp_path):
    novels_dir = tmp_path / "novels"
    novel_dir = novels_dir / "truyen-loi"
    trans_dir = novel_dir / "translated"
    trans_dir.mkdir(parents=True)
    (novel_dir / "novel.json").write_text(json.dumps({
        "slug": "truyen-loi",
        "last_translated_url": "https://x/1524",
        "last_chapter_number": 1524,
        "total_chapters": 1524,
        "auto_check": {"enabled": True, "source_index_url": "https://x/"},
    }), encoding="utf-8")
    (novel_dir / "catalog.json").write_text(json.dumps([
        {"number": 1522, "url": "https://x/1522"},
        {"number": 1523, "url": "https://x/1523"},
    ]), encoding="utf-8")
    (novel_dir / "failed_chapters.json").write_text(json.dumps([
        {"url": "https://x/1522", "title": "第1522章 局勢和種樹", "error": "x", "ts": "t"},
    ]), encoding="utf-8")
    failed_file = trans_dir / "Chương 1522 - 局勢和種樹_VI.md"
    failed_file.write_text(FAILED_BODY, encoding="utf-8")
    (trans_dir / "Chương 1523 - Hữu Bằng_VI.md").write_text("# Chương 1523: Hữu Bằng\nNội dung tốt\n", encoding="utf-8")
    return novels_dir, novel_dir, failed_file


def test_find_failed_chapters_detects_failure_marker(tmp_path):
    _, novel_dir, failed_file = _make_novel_with_failed_chapter(tmp_path)

    assert auto_check_novel.find_failed_chapters(novel_dir / "translated") == {1522: failed_file}


def test_retry_failed_chapters_overwrites_original_file_and_restores_progress(tmp_path, monkeypatch):
    novels_dir, novel_dir, failed_file = _make_novel_with_failed_chapter(tmp_path)
    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        # Pipeline thật ghi file theo tên tiêu đề TIẾNG VIỆT và kéo tiến độ
        # novel.json lùi về chương vừa dịch lại.
        (novel_dir / "translated" / "Chương 1522 - Thế Cục Và Trồng Cây_VI.md").write_text(
            "# Chương 1522: Thế Cục Và Trồng Cây\nBản dịch mới\n", encoding="utf-8")
        meta = json.loads((novel_dir / "novel.json").read_text(encoding="utf-8"))
        meta.update(last_translated_url="https://x/1522", last_chapter_number=1522)
        (novel_dir / "novel.json").write_text(json.dumps(meta), encoding="utf-8")

        class R:
            returncode = 0
        return R()

    monkeypatch.setattr(auto_check_novel.subprocess, "run", fake_run)

    fixed, still_failed = auto_check_novel.retry_failed_chapters("truyen-loi")

    assert fixed == [1522] and still_failed == []
    assert "--url" in calls[0] and "https://x/1522" in calls[0]
    # Giữ đúng tên file cũ → Worker upsert đè dòng D1 cũ, không tạo chương 1522 trùng.
    assert sorted(p.name for p in (novel_dir / "translated").glob("Chương 1522*")) == [failed_file.name]
    assert "Bản dịch mới" in failed_file.read_text(encoding="utf-8")
    meta = json.loads((novel_dir / "novel.json").read_text(encoding="utf-8"))
    assert meta["last_chapter_number"] == 1524 and meta["last_translated_url"] == "https://x/1524"
    assert not (novel_dir / "failed_chapters.json").exists()
    # Key R2 của bản lỗi đang trên site được xếp hàng để lượt sync thay thế
    # (Worker chỉ cho đè khi expected_r2_key khớp).
    import hashlib
    queue = json.loads((novel_dir / "republish_pending.json").read_text(encoding="utf-8"))
    assert queue == {"1522": "truyen-loi/content/" + hashlib.sha256(FAILED_BODY.encode()).hexdigest() + ".md"}


def test_retry_failed_chapters_reports_still_failed(tmp_path, monkeypatch):
    novels_dir, novel_dir, failed_file = _make_novel_with_failed_chapter(tmp_path)
    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)

    class R:
        returncode = 0
    monkeypatch.setattr(auto_check_novel.subprocess, "run", lambda cmd, **kw: R())

    fixed, still_failed = auto_check_novel.retry_failed_chapters("truyen-loi")

    assert fixed == [] and still_failed == [1522]
    assert failed_file.read_text(encoding="utf-8") == FAILED_BODY
    assert (novel_dir / "failed_chapters.json").exists()


def test_sync_via_worker_api_never_publishes_failed_translation(tmp_path, monkeypatch):
    _, novel_dir, _ = _make_novel_with_failed_chapter(tmp_path)
    monkeypatch.setenv("HACDAO_SYNC_KEY", "k")
    sent = []

    def fake_send_chunk(conn, payload, **kw):
        sent.extend(c["number"] for c in payload["chapters"])
        return {"success": True}, None

    import tools.sync_transport as st
    monkeypatch.setattr(st, "send_chunk", fake_send_chunk)

    result = auto_check_novel.sync_via_worker_api(
        "truyen-loi", {"title": "T"}, [{"number": 1522}, {"number": 1523}], tmp_path)

    assert result is False
    assert sent == [1523]


def test_publish_republish_queue_sends_expected_key_and_clears_on_success(tmp_path, monkeypatch):
    novels_dir, novel_dir, failed_file = _make_novel_with_failed_chapter(tmp_path)
    failed_file.write_text("# Chương 1522: Thế Cục\nBản dịch mới\n", encoding="utf-8")
    (novel_dir / "republish_pending.json").write_text(json.dumps({"1522": "truyen-loi/content/old.md"}), encoding="utf-8")
    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)
    monkeypatch.setattr(auto_check_novel, "BASE_DIR", tmp_path)
    monkeypatch.setenv("HACDAO_SYNC_KEY", "k")
    sent = []

    def fake_send_chunk(conn, payload, **kw):
        sent.extend(payload["chapters"])
        return {"success": True}, None

    import tools.sync_transport as st
    monkeypatch.setattr(st, "send_chunk", fake_send_chunk)

    assert auto_check_novel.publish_republish_queue("truyen-loi", {"title": "T"}) is True
    assert [(c["number"], c["expected_r2_key"]) for c in sent] == [(1522, "truyen-loi/content/old.md")]
    assert not (novel_dir / "republish_pending.json").exists()


def test_publish_republish_queue_keeps_queue_on_failure(tmp_path, monkeypatch):
    novels_dir, novel_dir, failed_file = _make_novel_with_failed_chapter(tmp_path)
    failed_file.write_text("# Chương 1522: Thế Cục\nBản dịch mới\n", encoding="utf-8")
    (novel_dir / "republish_pending.json").write_text(json.dumps({"1522": "k"}), encoding="utf-8")
    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)
    monkeypatch.setattr(auto_check_novel, "BASE_DIR", tmp_path)
    monkeypatch.setenv("HACDAO_SYNC_KEY", "k")

    import tools.sync_transport as st
    monkeypatch.setattr(st, "send_chunk", lambda conn, payload, **kw: ({"success": False, "error": "409"}, None))

    assert auto_check_novel.publish_republish_queue("truyen-loi", {"title": "T"}) is False
    assert (novel_dir / "republish_pending.json").exists()


class _Proc:
    def __init__(self, stdout=""):
        self.stdout = stdout
        self.returncode = 0


def _fake_git(monkeypatch, *, dirty="", head="abc", origin="abc"):
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        if cmd[:2] == ["git", "status"]:
            return _Proc(dirty)
        if cmd[:2] == ["git", "rev-parse"]:
            return _Proc((origin if any(ref in cmd for ref in ("origin/prod", "origin/main")) else head) + "\n")
        return _Proc()
    monkeypatch.setattr(auto_check_novel.subprocess, "run", fake_run)
    return calls


def _deployed(calls):
    return any("deploy" in " ".join(c) and c[0] != "git" for c in calls)


def test_deploy_skipped_by_default(monkeypatch):
    # Cập nhật chương là dữ liệu D1/R2 → mặc định KHÔNG deploy.
    monkeypatch.delenv("HACDAO_AUTO_DEPLOY", raising=False)
    calls = _fake_git(monkeypatch)
    assert auto_check_novel.deploy_to_cloudflare() is False
    assert not _deployed(calls)


def test_deploy_refused_when_code_dirty(monkeypatch):
    # Hai agent/máy khác working tree → deploy bản đang sửa dở sẽ đè production của nhau.
    monkeypatch.setenv("HACDAO_AUTO_DEPLOY", "1")
    calls = _fake_git(monkeypatch, dirty=" M src/index.js\n")
    assert auto_check_novel.deploy_to_cloudflare() is False
    assert not _deployed(calls)


def test_deploy_refused_when_not_on_origin_main(monkeypatch):
    monkeypatch.setenv("HACDAO_AUTO_DEPLOY", "1")
    calls = _fake_git(monkeypatch, head="abc", origin="def")
    assert auto_check_novel.deploy_to_cloudflare() is False
    assert not _deployed(calls)


def test_deploy_runs_when_enabled_clean_and_synced(monkeypatch):
    monkeypatch.setenv("HACDAO_AUTO_DEPLOY", "1")
    calls = _fake_git(monkeypatch)
    assert auto_check_novel.deploy_to_cloudflare() is True
    assert _deployed(calls)


def test_check_and_translate_skips_wrangler_when_cloud_writes_disabled(tmp_path, monkeypatch):
    novels_dir = tmp_path / "novels"
    novel_dir = novels_dir / "truyen-ci"
    (novel_dir / "translated").mkdir(parents=True)
    (novel_dir / "novel.json").write_text(json.dumps({
        "slug": "truyen-ci",
        "title": "Truyện CI",
        "last_chapter_number": 10,
        "total_chapters": 10,
        "auto_check": {"enabled": True, "source_index_url": "https://example.com/novel/"},
    }), encoding="utf-8")
    (novel_dir / "catalog.json").write_text(json.dumps([]), encoding="utf-8")

    monkeypatch.setattr(auto_check_novel, "BASE_DIR", tmp_path)
    monkeypatch.setattr(auto_check_novel, "NOVELS_DIR", novels_dir)
    monkeypatch.setattr(auto_check_novel, "fetch_latest_chapters", lambda url: [
        {"number": 11, "original_title": "第11章 mới", "raw_title": "mới", "url": "https://example.com/11"},
    ])
    monkeypatch.setattr(auto_check_novel, "deploy_to_cloudflare", lambda: False)
    monkeypatch.setattr(auto_check_novel, "_append_announcement", lambda *a, **kw: None)

    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "cf_secret_token")
    monkeypatch.setenv("HACDAO_ALLOW_CLOUD_WRITES", "false")

    subproc_cmds = []

    def fake_run(cmd, **kw):
        subproc_cmds.append(cmd)
        return _Proc()

    worker_sync_calls = []

    def fake_worker_sync(slug, novel_meta, pending, base_dir):
        worker_sync_calls.append((slug, [c["number"] for c in pending]))
        return True

    monkeypatch.setattr(auto_check_novel.subprocess, "run", fake_run)
    monkeypatch.setattr(auto_check_novel, "sync_via_worker_api", fake_worker_sync)

    assert auto_check_novel.check_and_translate_novel("truyen-ci") is True
    assert not any("migrate_to_cloudflare.py" in " ".join(c) for c in subproc_cmds)
    assert worker_sync_calls == [("truyen-ci", [11])]
