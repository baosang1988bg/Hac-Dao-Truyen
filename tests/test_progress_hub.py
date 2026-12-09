"""Unit & integration tests cho Web Local Progress Hub (`tools/progress_hub`).

Chạy được bằng cả `python3 -m unittest tests/test_progress_hub.py` lẫn `pytest`.
"""
from __future__ import annotations

import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path

from tools.progress_hub.collectors import (
    LiveProbeCache,
    analyze_gsc_csv_texts,
    build_smart_alerts,
    collect_novels_metadata,
    sample_gsc_csvs,
    update_novel_metadata,
)
from tools.progress_hub.server import create_server
from tools.progress_hub.store import ProgressStore


def _make_fake_repo(root: Path) -> None:
    (root / ".agents" / "tasks").mkdir(parents=True, exist_ok=True)
    (root / ".agents" / "WORKLOG.md").write_text(
        "# WORKLOG\n\n2026-12-09 09:00 | antigravity@mac | Test work | Không chạm production\n",
        encoding="utf-8",
    )
    (root / ".agents" / "tasks" / "2026-12-09-sample.md").write_text("# Task mẫu\nChi tiết\n", encoding="utf-8")
    (root / "tools").mkdir(parents=True, exist_ok=True)
    (root / "tools" / ".cloud_sync_budget.json").write_text(
        json.dumps({"r2_month": "2026-12", "r2_ops": 150, "d1_day": "2026-12-09", "d1_ops": 500}),
        encoding="utf-8",
    )
    novel_dir = root / "novels" / "truyen-thu-nghiem"
    novel_dir.mkdir(parents=True, exist_ok=True)
    (novel_dir / "novel.json").write_text(
        json.dumps(
            {
                "slug": "truyen-thu-nghiem",
                "title": "Truyện Thử Nghiệm",
                "original_title": "测试小说",
                "author": "Tác Giả A",
                "genre": "cultivation",
                "synopsis": "Ngắn",
                "last_chapter_number": 120,
                "total_chapters": 120,
                "auto_check": {"enabled": True},
                "glossary": {"夏辰": "Hạ Thần"},
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )


def _mock_live_fetcher(url: str, timeout: float = 8.0) -> dict:
    if "/api/version" in url:
        return {"ok": True, "status": 200, "ms": 40, "body": json.dumps({"commit_sha": "59d39a76"}), "error": None}
    if "/api/catalog/manifest" in url:
        return {
            "ok": True,
            "status": 200,
            "ms": 35,
            "body": json.dumps({"version": "abc", "generated_at": "2026-12-08T16:04:27Z", "total_novels": 28500}),
            "error": None,
        }
    if "/sitemap.xml" in url:
        xml = "<sitemapindex><sitemap><loc>https://hacdaotruyen.com/sitemaps/static.xml</loc></sitemap><sitemap><loc>https://hacdaotruyen.com/sitemaps/novels-0.xml</loc></sitemap></sitemapindex>"
        return {"ok": True, "status": 200, "ms": 30, "body": xml, "error": None}
    if "/the-loai/tien-hiep" in url:
        return {"ok": True, "status": 200, "ms": 25, "body": "<html><head><title>Truyện Tiên Hiệp – Hắc Đạo Truyện</title></head></html>", "error": None}
    if "__seo_404_probe" in url:
        return {"ok": False, "status": 404, "ms": 20, "body": '<html><head><meta name="robots" content="noindex, nofollow" /></head></html>', "error": "HTTP 404"}
    if "/robots.txt" in url:
        return {"ok": True, "status": 200, "ms": 15, "body": "User-agent: *\nDisallow: /library\nSitemap: https://hacdaotruyen.com/sitemap.xml\n", "error": None}
    return {"ok": False, "status": 404, "ms": 10, "body": "", "error": "HTTP 404"}


class ProgressStoreTests(unittest.TestCase):
    def test_seed_crud_and_export(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            store = ProgressStore(Path(td) / "state.json")
            rm = store.get_roadmap()
            self.assertGreaterEqual(rm["summary"]["total"], 20)
            self.assertGreater(rm["summary"]["done"], 0)
            self.assertEqual(len(rm["next_priorities"]), 3)

            # Thêm, cập nhật, xóa task tùy chỉnh
            created = store.add_task({"title": "Viết bài review Reddit", "pillar": "marketing", "week_group": "Tuần 1", "priority": "P1"})
            self.assertTrue(created["custom"])
            updated = store.update_task(created["id"], {"status": "done", "notes": "Đã đăng 50 upvote"})
            self.assertEqual(updated["status"], "done")
            self.assertEqual(updated["notes"], "Đã đăng 50 upvote")
            self.assertTrue(updated["completed_at"])

            with self.assertRaises(ValueError):
                store.update_task(created["id"], {"status": "invalid_state"})

            self.assertTrue(store.delete_task(created["id"]))
            self.assertFalse(store.delete_task("khong-ton-tai"))

            # Campaigns & đếm tuần
            cmp_item = store.add_campaign({
                "title": "Video demo EPUB 1s",
                "type": "short_video",
                "channel": "tiktok",
                "status": "done",
                "utm_url": "https://hacdaotruyen.com/epub?utm_source=tiktok",
            })
            cmps = store.list_campaigns()
            self.assertEqual(cmps["weekly_done"]["short_video"], 1)
            self.assertEqual(len(cmps["items"]), 1)
            store.update_campaign(cmp_item["id"], {"status": "planned"})
            self.assertEqual(store.list_campaigns()["weekly_done"]["short_video"], 0)
            self.assertTrue(store.delete_campaign(cmp_item["id"]))

            # Export / Import JSON & Markdown
            exported = store.export_state()
            store.import_state(exported)
            md = store.export_markdown_report(
                git_info={"branch": "dev", "dev_sha": "aaaa1111", "prod_sha": "bbbb2222"},
                live_info=None,
                novels_summary={"total": 81, "healthy": 81, "health_pct": 100.0},
            )
            self.assertIn("Báo cáo Tiến độ SEO & Marketing", md)
            self.assertIn("81/81", md)


class CollectorsTests(unittest.TestCase):
    def test_novels_metadata_audit_and_safe_update(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _make_fake_repo(root)

            res = collect_novels_metadata(root)
            self.assertEqual(res["summary"]["total"], 1)
            self.assertEqual(res["summary"]["needs_fix"], 1)
            n = res["novels"][0]
            self.assertIn("raw_genre", n["issues"])
            self.assertIn("short_synopsis", n["issues"])

            # Chặn title CJK và path traversal
            with self.assertRaises(ValueError):
                update_novel_metadata(root, "truyen-thu-nghiem", {"title": "测试小说"})
            with self.assertRaises(ValueError):
                update_novel_metadata(root, "../etc/passwd", {"genre": "Tiên Hiệp"})
            with self.assertRaises(ValueError):
                update_novel_metadata(root, "truyen-thu-nghiem", {"synopsis": "Quá ngắn"})

            # Sửa hợp lệ giữ nguyên glossary & title tiếng Việt
            syn = "Truyện Thử Nghiệm là tác phẩm tiên hiệp – huyền huyễn đặc sắc, kể hành trình tu luyện nghịch thiên của Hạ Thần từ một thiếu niên vô danh vươn lên đỉnh phong chư thiên vạn giới."
            updated = update_novel_metadata(root, "truyen-thu-nghiem", {
                "genre": "Tiên Hiệp, Huyền Huyễn",
                "tags": "Hệ Thống, Sảng Văn",
                "synopsis": syn,
            })
            self.assertTrue(updated["healthy"])
            raw = json.loads((root / "novels" / "truyen-thu-nghiem" / "novel.json").read_text(encoding="utf-8"))
            self.assertEqual(raw["title"], "Truyện Thử Nghiệm")
            self.assertEqual(raw["glossary"], {"夏辰": "Hạ Thần"})

    def test_gsc_analysis_and_live_probe_cache(self) -> None:
        sample = sample_gsc_csvs()
        report = analyze_gsc_csv_texts(
            queries_csv=sample["queries_csv"],
            pages_csv=sample["pages_csv"],
            label="Test đợt 1",
        )
        self.assertGreater(report["summary"]["total_clicks"], 0)
        self.assertGreater(report["summary"]["striking_count"], 0)
        self.assertGreater(report["summary"]["low_ctr_count"], 0)
        self.assertEqual(report["summary"]["cannibalization_count"], 1)

        calls = []

        def counting_fetch(url: str, timeout: float = 8.0) -> dict:
            calls.append(url)
            return _mock_live_fetcher(url, timeout)

        probe = LiveProbeCache(ttl_s=60.0, fetcher=counting_fetch)
        first = probe.get(refresh=False)
        self.assertFalse(first["from_cache"])
        self.assertTrue(first["checks"]["genre_landing"]["ok"])
        self.assertTrue(first["checks"]["anti_soft404"]["ok"])
        self.assertEqual(first["sitemap"]["authors"], 0)
        n_first = len(calls)

        second = probe.get(refresh=False)
        self.assertTrue(second["from_cache"])
        self.assertEqual(len(calls), n_first)

        alerts = build_smart_alerts(
            {"dev_ahead_of_prod": 2, "dev_sha": "1111", "prod_sha": "2222"},
            first,
            {"needs_fix": 0},
            {"available": True, "r2_month": "2026-12", "r2_ops": 100, "r2_budget": 2000},
        )
        titles = " | ".join(a["title"] for a in alerts)
        self.assertIn("dev đang đi trước prod", titles)
        self.assertIn("Sitemap tác giả", titles)


class HttpServerIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        _make_fake_repo(self.root)
        self.probe = LiveProbeCache(ttl_s=60.0, fetcher=_mock_live_fetcher)
        self.server = create_server(
            repo_root=self.root,
            port=0,
            state_path=self.root / ".progress_hub" / "state.json",
            live_probe=self.probe,
            token="test-secret-token",
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self._td.cleanup()

    def _req(self, method: str, path: str, *, body: dict | None = None, token: str | None = "test-secret-token", host: str | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {"Host": host or f"127.0.0.1:{self.port}"}
        if token is not None:
            headers["X-Hub-Token"] = token
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=raw_body, headers=headers)
        resp = conn.getresponse()
        data = resp.read().decode("utf-8")
        hdrs = dict(resp.getheaders())
        conn.close()
        return resp.status, hdrs, data

    def test_security_guards_host_and_token(self) -> None:
        # DNS rebinding bị chặn 403
        st, _, _ = self._req("GET", "/", token=None, host="evil.example.com")
        self.assertEqual(st, 403)

        # Thiếu hoặc sai token bị chặn 401
        st, _, _ = self._req("GET", "/api/overview", token=None)
        self.assertEqual(st, 401)
        st, _, _ = self._req("GET", "/api/overview", token="wrong-token")
        self.assertEqual(st, 401)

        # Trang chủ trả HTML có token + security headers
        st, hdrs, html = self._req("GET", "/", token=None)
        self.assertEqual(st, 200)
        self.assertIn("test-secret-token", html)
        self.assertEqual(hdrs.get("X-Frame-Options"), "DENY")
        self.assertEqual(hdrs.get("X-Content-Type-Options"), "nosniff")

    def test_full_rest_workflow(self) -> None:
        # Overview & Live probe
        st, _, txt = self._req("GET", "/api/overview")
        self.assertEqual(st, 200)
        ov = json.loads(txt)
        self.assertEqual(ov["novels_summary"]["total"], 1)

        st, _, txt = self._req("GET", "/api/live-check?refresh=1")
        self.assertEqual(st, 200)
        live = json.loads(txt)
        self.assertEqual(live["live"]["version"]["commit_sha"], "59d39a76")

        # Roadmap POST / PATCH / DELETE
        st, _, txt = self._req("POST", "/api/roadmap", body={"title": "Test task E2E", "pillar": "seo_tech", "week_group": "Tuần 1"})
        self.assertEqual(st, 201)
        tid = json.loads(txt)["id"]
        st, _, _ = self._req("PATCH", f"/api/roadmap/{tid}", body={"status": "done", "notes": "OK"})
        self.assertEqual(st, 200)
        st, _, _ = self._req("DELETE", f"/api/roadmap/{tid}")
        self.assertEqual(st, 200)

        # Metadata PATCH
        syn = "Mô tả thử nghiệm chuẩn SEO dài trên một trăm bốn mươi ký tự để kiểm tra endpoint lưu metadata cục bộ mà không ảnh hưởng tới glossary và tiêu đề gốc tiếng Việt."
        st, _, txt = self._req("PATCH", "/api/novels/truyen-thu-nghiem/meta", body={"genre": "Tiên Hiệp", "synopsis": syn})
        self.assertEqual(st, 200)
        self.assertTrue(json.loads(txt)["healthy"])

        # GSC analyze & history
        sample = sample_gsc_csvs()
        st, _, txt = self._req("POST", "/api/gsc/analyze", body={"label": "Đợt test", **sample})
        self.assertEqual(st, 201)
        snap_id = json.loads(txt)["id"]
        st, _, txt = self._req("GET", "/api/gsc/history")
        self.assertEqual(st, 200)
        self.assertEqual(len(json.loads(txt)["snapshots"]), 1)
        st, _, _ = self._req("DELETE", f"/api/gsc/history/{snap_id}")
        self.assertEqual(st, 200)

        # Campaigns & Worklog & Markdown export
        st, _, txt = self._req("POST", "/api/campaigns", body={"title": "Post FB #1", "type": "review_group", "channel": "facebook_group"})
        self.assertEqual(st, 201)
        cid = json.loads(txt)["id"]
        st, _, _ = self._req("DELETE", f"/api/campaigns/{cid}")
        self.assertEqual(st, 200)

        st, _, txt = self._req("GET", "/api/worklog")
        self.assertEqual(st, 200)
        self.assertEqual(len(json.loads(txt)["worklog"]["entries"]), 1)

        st, _, txt = self._req("GET", "/api/export/markdown")
        self.assertEqual(st, 200)
        self.assertIn("Hắc Đạo Truyện", json.loads(txt)["markdown"])


if __name__ == "__main__":
    unittest.main()
