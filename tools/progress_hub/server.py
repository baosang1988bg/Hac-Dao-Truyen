"""HTTP Server thuần stdlib cho Web Local Progress Hub (`127.0.0.1:8777`).

Bảo mật (đồng bộ chuẩn của `tools/swarm/server.py`):
- Chỉ bind `127.0.0.1`.
- Kiểm tra `Host` header (chống DNS rebinding).
- Mọi endpoint `/api/*` bắt buộc có `X-Hub-Token` khớp token phiên ngẫu nhiên
  (chống CSRF từ tab trình duyệt lạ).
- Giới hạn kích thước body + header bảo mật (`no-store`, `nosniff`, `DENY`).
"""
from __future__ import annotations

import json
import secrets
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from tools.progress_hub.collectors import (
    DEFAULT_SITE_ORIGIN,
    LiveProbeCache,
    analyze_gsc_csv_texts,
    build_smart_alerts,
    collect_budget,
    collect_git_status,
    collect_novels_metadata,
    collect_worklog,
    sample_gsc_csvs,
    update_novel_metadata,
)
from tools.progress_hub.store import ProgressStore

STATIC_INDEX = Path(__file__).resolve().parent / "static" / "index.html"
MAX_JSON_BODY_BYTES = 256 * 1024
MAX_GSC_BODY_BYTES = 10 * 1024 * 1024


class ProgressHubServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        repo_root: Path,
        store: ProgressStore,
        live_probe: LiveProbeCache | None = None,
        token: str | None = None,
    ) -> None:
        self.repo_root = Path(repo_root).resolve()
        self.store = store
        self.live_probe = live_probe or LiveProbeCache(origin=DEFAULT_SITE_ORIGIN)
        self.token = token or secrets.token_urlsafe(24)
        super().__init__(server_address, ProgressHubHandler)
        bound_port = self.server_address[1]
        self.allowed_hosts = {
            f"127.0.0.1:{bound_port}",
            f"localhost:{bound_port}",
            "127.0.0.1",
            "localhost",
        }


class ProgressHubHandler(BaseHTTPRequestHandler):
    server: ProgressHubServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Giữ console gọn khi chạy nền hoặc test.
        return

    def _send_security_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")

    def _send_json(self, data: Any, status: int = 200) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, raw: bytes, content_type: str, status: int = 200, extra_headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self._send_security_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def _check_guard(self, path: str) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in self.server.allowed_hosts:
            self._send_json({"error": "Host header không hợp lệ"}, status=HTTPStatus.FORBIDDEN)
            return False
        if path.startswith("/api/"):
            given = (self.headers.get("X-Hub-Token") or "").strip()
            if not given or not secrets.compare_digest(given, self.server.token):
                self._send_json({"error": "Thiếu hoặc sai X-Hub-Token"}, status=HTTPStatus.UNAUTHORIZED)
                return False
        return True

    def _read_json_body(self, max_bytes: int = MAX_JSON_BODY_BYTES) -> dict[str, Any]:
        length_str = self.headers.get("Content-Length") or "0"
        try:
            length = int(length_str)
        except ValueError as exc:
            raise ValueError("Content-Length không hợp lệ") from exc
        if length < 0 or length > max_bytes:
            raise OverflowError(f"Body vượt giới hạn cho phép ({max_bytes} bytes)")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("JSON body không hợp lệ") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON body phải là object")
        return parsed

    def _dispatch(self, method: str) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if not self._check_guard(path):
            return

        try:
            if method == "GET":
                self._handle_get(path, qs)
            elif method == "POST":
                self._handle_post(path)
            elif method == "PATCH":
                self._handle_patch(path)
            elif method == "DELETE":
                self._handle_delete(path)
            else:
                self._send_json({"error": "Method not allowed"}, status=HTTPStatus.METHOD_NOT_ALLOWED)
        except OverflowError as exc:
            self._send_json({"error": str(exc)}, status=HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        except FileNotFoundError as exc:
            self._send_json({"error": str(exc)}, status=HTTPStatus.NOT_FOUND)
        except KeyError as exc:
            self._send_json({"error": str(exc.args[0] if exc.args else exc)}, status=HTTPStatus.NOT_FOUND)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
        except Exception as exc:  # pragma: no cover - lưới an toàn
            self._send_json({"error": f"Lỗi nội bộ: {exc}"}, status=HTTPStatus.INTERNAL_SERVER_ERROR)

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")

    def do_PATCH(self) -> None:  # noqa: N802
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:  # noqa: N802
        self._dispatch("DELETE")

    # ── GET routes ───────────────────────────────────────────────────────────

    def _handle_get(self, path: str, qs: dict[str, list[str]]) -> None:
        if path in ("/", "/index.html"):
            if not STATIC_INDEX.exists():
                self._send_json({"error": "Thiếu giao diện static/index.html"}, status=500)
                return
            html = STATIC_INDEX.read_text(encoding="utf-8").replace("__HUB_TOKEN__", self.server.token)
            self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")
            return

        if path == "/api/overview":
            roadmap = self.server.store.get_roadmap()
            git_info = collect_git_status(self.server.repo_root)
            budget_info = collect_budget(self.server.repo_root)
            novels_data = collect_novels_metadata(self.server.repo_root)
            campaigns = self.server.store.list_campaigns()
            snaps = self.server.store.list_gsc_snapshots()
            cached_live = self.server.live_probe._cached  # chỉ trả cache nếu đã probe trước đó
            alerts = build_smart_alerts(git_info, cached_live, novels_data["summary"], budget_info)
            self._send_json({
                "roadmap": {
                    "plan_title": roadmap["plan_title"],
                    "summary": roadmap["summary"],
                    "pillar_stats": roadmap["pillar_stats"],
                    "week_stats": roadmap["week_stats"],
                    "next_priorities": roadmap["next_priorities"],
                },
                "git": git_info,
                "budget": budget_info,
                "novels_summary": novels_data["summary"],
                "campaigns_weekly": {
                    "current_week": campaigns["current_week"],
                    "weekly_targets": campaigns["weekly_targets"],
                    "weekly_done": campaigns["weekly_done"],
                    "total_campaigns": len(campaigns["items"]),
                },
                "latest_gsc": snaps[0] if snaps else None,
                "live": cached_live,
                "alerts": alerts,
            })
            return

        if path == "/api/live-check":
            refresh = (qs.get("refresh", ["0"])[0] in ("1", "true", "yes"))
            live_info = self.server.live_probe.get(refresh=refresh)
            git_info = collect_git_status(self.server.repo_root)
            novels_summary = collect_novels_metadata(self.server.repo_root)["summary"]
            budget_info = collect_budget(self.server.repo_root)
            alerts = build_smart_alerts(git_info, live_info, novels_summary, budget_info)
            self._send_json({"live": live_info, "alerts": alerts})
            return

        if path == "/api/roadmap":
            self._send_json(self.server.store.get_roadmap())
            return

        if path == "/api/novels":
            self._send_json(collect_novels_metadata(self.server.repo_root))
            return

        if path == "/api/gsc/history":
            self._send_json({
                "snapshots": self.server.store.list_gsc_snapshots(),
                "sample": sample_gsc_csvs(),
            })
            return

        if path == "/api/campaigns":
            self._send_json(self.server.store.list_campaigns())
            return

        if path == "/api/worklog":
            self._send_json({
                "worklog": collect_worklog(self.server.repo_root),
                "git": collect_git_status(self.server.repo_root),
            })
            return

        if path == "/api/export/markdown":
            git_info = collect_git_status(self.server.repo_root)
            novels_summary = collect_novels_metadata(self.server.repo_root)["summary"]
            md = self.server.store.export_markdown_report(
                git_info=git_info,
                live_info=self.server.live_probe._cached,
                novels_summary=novels_summary,
            )
            if qs.get("download", ["0"])[0] in ("1", "true"):
                self._send_bytes(
                    md.encode("utf-8"),
                    "text/markdown; charset=utf-8",
                    extra_headers={"Content-Disposition": 'attachment; filename="hacdao-progress-report.md"'},
                )
            else:
                self._send_json({"markdown": md})
            return

        if path == "/api/export/state":
            self._send_json(self.server.store.export_state())
            return

        self._send_json({"error": "Không tìm thấy endpoint"}, status=HTTPStatus.NOT_FOUND)

    # ── POST routes ──────────────────────────────────────────────────────────

    def _handle_post(self, path: str) -> None:
        if path == "/api/roadmap":
            body = self._read_json_body()
            task = self.server.store.add_task(body)
            self._send_json(task, status=HTTPStatus.CREATED)
            return

        if path == "/api/gsc/analyze":
            body = self._read_json_body(max_bytes=MAX_GSC_BODY_BYTES)
            report = analyze_gsc_csv_texts(
                queries_csv=str(body.get("queries_csv") or ""),
                pages_csv=str(body.get("pages_csv") or ""),
                label=str(body.get("label") or ""),
            )
            if body.get("save", True):
                saved = self.server.store.save_gsc_snapshot(report)
                self._send_json(saved, status=HTTPStatus.CREATED)
            else:
                self._send_json(report, status=HTTPStatus.OK)
            return

        if path == "/api/campaigns":
            body = self._read_json_body()
            item = self.server.store.add_campaign(body)
            self._send_json(item, status=HTTPStatus.CREATED)
            return

        if path == "/api/import/state":
            body = self._read_json_body(max_bytes=MAX_GSC_BODY_BYTES)
            imported = self.server.store.import_state(body)
            self._send_json({"ok": True, "tasks": len(imported.get("tasks", [])), "campaigns": len(imported.get("campaigns", []))})
            return

        self._send_json({"error": "Không tìm thấy endpoint"}, status=HTTPStatus.NOT_FOUND)

    # ── PATCH routes ─────────────────────────────────────────────────────────

    def _handle_patch(self, path: str) -> None:
        if path.startswith("/api/roadmap/"):
            task_id = unquote(path[len("/api/roadmap/"):]).strip("/")
            body = self._read_json_body()
            updated = self.server.store.update_task(task_id, body)
            self._send_json(updated)
            return

        if path.startswith("/api/novels/") and path.endswith("/meta"):
            slug = unquote(path[len("/api/novels/"):-len("/meta")]).strip("/")
            body = self._read_json_body()
            updated = update_novel_metadata(self.server.repo_root, slug, body)
            self._send_json(updated)
            return

        if path.startswith("/api/campaigns/"):
            cmp_id = unquote(path[len("/api/campaigns/"):]).strip("/")
            body = self._read_json_body()
            updated = self.server.store.update_campaign(cmp_id, body)
            self._send_json(updated)
            return

        self._send_json({"error": "Không tìm thấy endpoint"}, status=HTTPStatus.NOT_FOUND)

    # ── DELETE routes ────────────────────────────────────────────────────────

    def _handle_delete(self, path: str) -> None:
        if path.startswith("/api/roadmap/"):
            task_id = unquote(path[len("/api/roadmap/"):]).strip("/")
            ok = self.server.store.delete_task(task_id)
            if not ok:
                raise KeyError(f"Không tìm thấy task '{task_id}'")
            self._send_json({"ok": True, "id": task_id})
            return

        if path.startswith("/api/gsc/history/"):
            snap_id = unquote(path[len("/api/gsc/history/"):]).strip("/")
            ok = self.server.store.delete_gsc_snapshot(snap_id)
            if not ok:
                raise KeyError(f"Không tìm thấy snapshot '{snap_id}'")
            self._send_json({"ok": True, "id": snap_id})
            return

        if path.startswith("/api/campaigns/"):
            cmp_id = unquote(path[len("/api/campaigns/"):]).strip("/")
            ok = self.server.store.delete_campaign(cmp_id)
            if not ok:
                raise KeyError(f"Không tìm thấy chiến dịch '{cmp_id}'")
            self._send_json({"ok": True, "id": cmp_id})
            return

        self._send_json({"error": "Không tìm thấy endpoint"}, status=HTTPStatus.NOT_FOUND)


def create_server(
    *,
    repo_root: Path,
    port: int = 8777,
    state_path: Path | None = None,
    origin: str = DEFAULT_SITE_ORIGIN,
    live_probe: LiveProbeCache | None = None,
    token: str | None = None,
) -> ProgressHubServer:
    root = Path(repo_root).resolve()
    sp = Path(state_path) if state_path else (root / ".progress_hub" / "state.json")
    store = ProgressStore(sp)
    probe = live_probe or LiveProbeCache(origin=origin)
    return ProgressHubServer(
        ("127.0.0.1", port),
        repo_root=root,
        store=store,
        live_probe=probe,
        token=token,
    )
