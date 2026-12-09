"""Lưu trữ cục bộ (atomic JSON) cho Web Local theo dõi tiến trình SEO & MKT.

- Dữ liệu cá nhân mặc định lưu tại `<repo>/.progress_hub/state.json` (đã gitignore).
- Khung roadmap mặc định nạp từ `roadmap_seed.json`; các task seed mới sẽ được tự động
  bổ sung mà KHÔNG ghi đè trạng thái/ghi chú người dùng đã lưu.
"""
from __future__ import annotations

import json
import os
import secrets
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SEED_PATH = Path(__file__).resolve().parent / "roadmap_seed.json"
VALID_STATUSES = ("todo", "doing", "blocked", "done")
VALID_PRIORITIES = ("P0", "P1", "P2")
VALID_CHANNELS = (
    "facebook_group",
    "facebook_page",
    "telegram",
    "discord",
    "tiktok",
    "youtube_shorts",
    "facebook_reels",
    "threads",
    "reddit",
    "other",
)
VALID_CAMPAIGN_TYPES = ("review_group", "short_video", "vote_campaign", "announcement", "other")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _iso_week_key(date_str: str | None = None) -> str:
    if date_str:
        try:
            dt = datetime.strptime(date_str[:10], "%Y-%m-%d")
        except ValueError:
            dt = datetime.now()
    else:
        dt = datetime.now()
    iso = dt.isocalendar()
    return f"{iso.year}-W{iso.week:02d}"


def atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


class ProgressStore:
    def __init__(self, state_path: Path, seed_path: Path = SEED_PATH) -> None:
        self.state_path = Path(state_path)
        self.seed_path = Path(seed_path)
        self._lock = threading.RLock()
        self._seed = self._load_seed()
        self._ensure_initialized()

    def _load_seed(self) -> dict[str, Any]:
        return json.loads(self.seed_path.read_text(encoding="utf-8"))

    def _default_state(self) -> dict[str, Any]:
        tasks = [dict(t, custom=False) for t in self._seed.get("tasks", [])]
        return {
            "version": 1,
            "updated_at": _utc_now_iso(),
            "weekly_targets": dict(self._seed.get("weekly_targets", {"review_group": 3, "short_video": 4, "vote_campaign": 1})),
            "tasks": tasks,
            "gsc_snapshots": [],
            "campaigns": [],
        }

    def _ensure_initialized(self) -> None:
        with self._lock:
            if not self.state_path.exists():
                atomic_write_json(self.state_path, self._default_state())
                return
            state = self._read_unlocked()
            changed = self._merge_seed_tasks(state)
            if changed:
                state["updated_at"] = _utc_now_iso()
                atomic_write_json(self.state_path, state)

    def _merge_seed_tasks(self, state: dict[str, Any]) -> bool:
        existing_ids = {t.get("id") for t in state.get("tasks", []) if isinstance(t, dict)}
        changed = False
        if "tasks" not in state or not isinstance(state["tasks"], list):
            state["tasks"] = []
            changed = True
        for seed_task in self._seed.get("tasks", []):
            if seed_task["id"] not in existing_ids:
                state["tasks"].append(dict(seed_task, custom=False))
                changed = True
        if "gsc_snapshots" not in state or not isinstance(state["gsc_snapshots"], list):
            state["gsc_snapshots"] = []
            changed = True
        if "campaigns" not in state or not isinstance(state["campaigns"], list):
            state["campaigns"] = []
            changed = True
        if "weekly_targets" not in state or not isinstance(state["weekly_targets"], dict):
            state["weekly_targets"] = dict(self._seed.get("weekly_targets", {}))
            changed = True
        return changed

    def _read_unlocked(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw
        except (OSError, json.JSONDecodeError):
            pass
        return self._default_state()

    def _write_unlocked(self, state: dict[str, Any]) -> None:
        state["updated_at"] = _utc_now_iso()
        atomic_write_json(self.state_path, state)

    # ── Roadmap & Tasks ──────────────────────────────────────────────────────

    def get_roadmap(self) -> dict[str, Any]:
        with self._lock:
            state = self._read_unlocked()
            tasks = list(state.get("tasks", []))
            pillars = list(self._seed.get("pillars", []))

        total = len(tasks)
        counts = {s: 0 for s in VALID_STATUSES}
        for t in tasks:
            st = t.get("status", "todo")
            counts[st] = counts.get(st, 0) + 1

        overall_pct = round((counts["done"] / total) * 100, 1) if total else 0.0

        pillar_stats = []
        for p in pillars:
            pid = p["id"]
            ptasks = [t for t in tasks if t.get("pillar") == pid]
            pdone = sum(1 for t in ptasks if t.get("status") == "done")
            ptotal = len(ptasks)
            pillar_stats.append({
                "id": pid,
                "label": p["label"],
                "color": p["color"],
                "total": ptotal,
                "done": pdone,
                "percent": round((pdone / ptotal) * 100, 1) if ptotal else 0.0,
            })

        week_order = ["Tuần 1", "Tuần 2–4", "Tuần 5–8", "Tuần 9–12"]
        week_groups_seen = list(week_order)
        for t in tasks:
            wg = t.get("week_group") or "Khác"
            if wg not in week_groups_seen:
                week_groups_seen.append(wg)

        week_stats = []
        for wg in week_groups_seen:
            wtasks = [t for t in tasks if (t.get("week_group") or "Khác") == wg]
            if not wtasks:
                continue
            wdone = sum(1 for t in wtasks if t.get("status") == "done")
            week_stats.append({
                "week_group": wg,
                "total": len(wtasks),
                "done": wdone,
                "percent": round((wdone / len(wtasks)) * 100, 1),
            })

        prio_rank = {"P0": 0, "P1": 1, "P2": 2}
        status_rank = {"doing": 0, "blocked": 1, "todo": 2}
        pending = [t for t in tasks if t.get("status") != "done"]
        pending.sort(
            key=lambda t: (
                status_rank.get(t.get("status", "todo"), 3),
                int(t.get("week_num", 99)),
                prio_rank.get(t.get("priority", "P2"), 9),
                t.get("id", ""),
            )
        )

        return {
            "plan_title": self._seed.get("plan_title", "Kế hoạch SEO & Marketing"),
            "pillars": pillars,
            "summary": {
                "total": total,
                "done": counts["done"],
                "doing": counts["doing"],
                "blocked": counts["blocked"],
                "todo": counts["todo"],
                "percent": overall_pct,
            },
            "pillar_stats": pillar_stats,
            "week_stats": week_stats,
            "next_priorities": pending[:3],
            "tasks": tasks,
        }

    def update_task(self, task_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            state = self._read_unlocked()
            target = next((t for t in state.get("tasks", []) if t.get("id") == task_id), None)
            if target is None:
                raise KeyError(f"Không tìm thấy task '{task_id}'")

            if "status" in patch:
                status = str(patch["status"]).strip()
                if status not in VALID_STATUSES:
                    raise ValueError(f"Trạng thái không hợp lệ: {status}")
                target["status"] = status
                if status == "done" and not target.get("completed_at"):
                    target["completed_at"] = _today_str()
                elif status != "done":
                    target["completed_at"] = None

            if "notes" in patch:
                target["notes"] = str(patch["notes"] or "")[:2000]

            if "title" in patch:
                title = str(patch["title"] or "").strip()
                if len(title) < 3:
                    raise ValueError("Tiêu đề task cần tối thiểu 3 ký tự")
                target["title"] = title[:200]

            if "description" in patch:
                target["description"] = str(patch["description"] or "")[:2000]

            if "priority" in patch:
                prio = str(patch["priority"]).strip().upper()
                if prio not in VALID_PRIORITIES:
                    raise ValueError(f"Độ ưu tiên không hợp lệ: {prio}")
                target["priority"] = prio

            target["updated_at"] = _utc_now_iso()
            self._write_unlocked(state)
            return dict(target)

    def add_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        title = str(payload.get("title") or "").strip()
        if len(title) < 3:
            raise ValueError("Tiêu đề task cần tối thiểu 3 ký tự")
        pillar = str(payload.get("pillar") or "seo_tech").strip()
        valid_pillars = {p["id"] for p in self._seed.get("pillars", [])}
        if pillar not in valid_pillars:
            pillar = "seo_tech"
        priority = str(payload.get("priority") or "P1").strip().upper()
        if priority not in VALID_PRIORITIES:
            priority = "P1"
        week_group = str(payload.get("week_group") or "Tuần 1").strip()[:40]
        week_map = {"Tuần 1": 1, "Tuần 2–4": 2, "Tuần 5–8": 5, "Tuần 9–12": 9}
        week_num = int(payload.get("week_num") or week_map.get(week_group, 12))

        task = {
            "id": f"custom-{secrets.token_hex(4)}",
            "week_group": week_group,
            "week_num": max(1, min(52, week_num)),
            "pillar": pillar,
            "priority": priority,
            "title": title[:200],
            "description": str(payload.get("description") or "").strip()[:2000],
            "status": "todo",
            "notes": str(payload.get("notes") or "").strip()[:2000],
            "custom": True,
            "created_at": _utc_now_iso(),
        }
        with self._lock:
            state = self._read_unlocked()
            state.setdefault("tasks", []).append(task)
            self._write_unlocked(state)
        return task

    def delete_task(self, task_id: str) -> bool:
        with self._lock:
            state = self._read_unlocked()
            tasks = state.get("tasks", [])
            new_tasks = [t for t in tasks if t.get("id") != task_id]
            if len(new_tasks) == len(tasks):
                return False
            state["tasks"] = new_tasks
            self._write_unlocked(state)
            return True

    # ── GSC Snapshots ────────────────────────────────────────────────────────

    def list_gsc_snapshots(self) -> list[dict[str, Any]]:
        with self._lock:
            state = self._read_unlocked()
            snaps = list(state.get("gsc_snapshots", []))
        snaps.sort(key=lambda s: (s.get("date", ""), s.get("created_at", "")), reverse=True)
        return snaps

    def save_gsc_snapshot(self, snapshot: dict[str, Any]) -> dict[str, Any]:
        item = dict(snapshot)
        item.setdefault("id", f"gsc-{secrets.token_hex(4)}")
        item.setdefault("date", _today_str())
        item["created_at"] = _utc_now_iso()
        with self._lock:
            state = self._read_unlocked()
            snaps = state.setdefault("gsc_snapshots", [])
            snaps.append(item)
            # Giữ tối đa 52 snapshot gần nhất (~2 năm nếu chạy 2 tuần/lần).
            if len(snaps) > 52:
                state["gsc_snapshots"] = snaps[-52:]
            self._write_unlocked(state)
        return item

    def delete_gsc_snapshot(self, snap_id: str) -> bool:
        with self._lock:
            state = self._read_unlocked()
            snaps = state.get("gsc_snapshots", [])
            kept = [s for s in snaps if s.get("id") != snap_id]
            if len(kept) == len(snaps):
                return False
            state["gsc_snapshots"] = kept
            self._write_unlocked(state)
            return True

    # ── Marketing Campaigns & Weekly Cadence ─────────────────────────────────

    def list_campaigns(self) -> dict[str, Any]:
        with self._lock:
            state = self._read_unlocked()
            items = list(state.get("campaigns", []))
            targets = dict(state.get("weekly_targets", {"review_group": 3, "short_video": 4, "vote_campaign": 1}))

        items.sort(key=lambda c: (c.get("date", ""), c.get("created_at", "")), reverse=True)
        cur_week = _iso_week_key()
        week_counts = {k: 0 for k in targets}
        for c in items:
            if c.get("status") == "done" and _iso_week_key(c.get("date")) == cur_week:
                ctype = c.get("type", "other")
                if ctype in week_counts:
                    week_counts[ctype] += 1

        return {
            "current_week": cur_week,
            "weekly_targets": targets,
            "weekly_done": week_counts,
            "items": items,
        }

    def add_campaign(self, payload: dict[str, Any]) -> dict[str, Any]:
        title = str(payload.get("title") or "").strip()
        if len(title) < 2:
            raise ValueError("Tên chiến dịch/bài đăng cần tối thiểu 2 ký tự")
        channel = str(payload.get("channel") or "facebook_group").strip()
        if channel not in VALID_CHANNELS:
            channel = "other"
        ctype = str(payload.get("type") or "review_group").strip()
        if ctype not in VALID_CAMPAIGN_TYPES:
            ctype = "other"
        status = str(payload.get("status") or "done").strip()
        if status not in ("planned", "done"):
            status = "done"

        item = {
            "id": f"cmp-{secrets.token_hex(4)}",
            "date": str(payload.get("date") or _today_str())[:10],
            "title": title[:200],
            "channel": channel,
            "type": ctype,
            "status": status,
            "target_path": str(payload.get("target_path") or "/")[:240],
            "utm_url": str(payload.get("utm_url") or "")[:600],
            "notes": str(payload.get("notes") or "")[:1000],
            "created_at": _utc_now_iso(),
        }
        with self._lock:
            state = self._read_unlocked()
            state.setdefault("campaigns", []).append(item)
            self._write_unlocked(state)
        return item

    def update_campaign(self, campaign_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            state = self._read_unlocked()
            target = next((c for c in state.get("campaigns", []) if c.get("id") == campaign_id), None)
            if target is None:
                raise KeyError(f"Không tìm thấy chiến dịch '{campaign_id}'")
            if "status" in patch and patch["status"] in ("planned", "done"):
                target["status"] = patch["status"]
            if "notes" in patch:
                target["notes"] = str(patch["notes"] or "")[:1000]
            if "title" in patch and str(patch["title"] or "").strip():
                target["title"] = str(patch["title"]).strip()[:200]
            self._write_unlocked(state)
            return dict(target)

    def delete_campaign(self, campaign_id: str) -> bool:
        with self._lock:
            state = self._read_unlocked()
            items = state.get("campaigns", [])
            kept = [c for c in items if c.get("id") != campaign_id]
            if len(kept) == len(items):
                return False
            state["campaigns"] = kept
            self._write_unlocked(state)
            return True

    # ── Export / Import ──────────────────────────────────────────────────────

    def export_state(self) -> dict[str, Any]:
        with self._lock:
            return self._read_unlocked()

    def import_state(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict) or not isinstance(payload.get("tasks"), list):
            raise ValueError("File state JSON không hợp lệ (thiếu danh sách 'tasks')")
        cleaned = {
            "version": 1,
            "updated_at": _utc_now_iso(),
            "weekly_targets": payload.get("weekly_targets") if isinstance(payload.get("weekly_targets"), dict) else dict(self._seed.get("weekly_targets", {})),
            "tasks": [t for t in payload.get("tasks", []) if isinstance(t, dict) and t.get("id") and t.get("title")],
            "gsc_snapshots": [s for s in payload.get("gsc_snapshots", []) if isinstance(s, dict)],
            "campaigns": [c for c in payload.get("campaigns", []) if isinstance(c, dict) and c.get("title")],
        }
        self._merge_seed_tasks(cleaned)
        with self._lock:
            self._write_unlocked(cleaned)
        return cleaned

    def export_markdown_report(self, *, git_info: dict[str, Any], live_info: dict[str, Any] | None, novels_summary: dict[str, Any]) -> str:
        rm = self.get_roadmap()
        cmp_data = self.list_campaigns()
        snaps = self.list_gsc_snapshots()
        lines = [
            f"# Báo cáo Tiến độ SEO & Marketing — Hắc Đạo Truyện ({_today_str()})",
            "",
            "## 1. Tiến độ tổng thể 90 ngày",
            f"- Hoàn thành: **{rm['summary']['done']}/{rm['summary']['total']}** hạng mục (**{rm['summary']['percent']}%**)",
            f"- Đang làm: {rm['summary']['doing']} · Bị chặn: {rm['summary']['blocked']} · Chưa làm: {rm['summary']['todo']}",
            "",
            "| Trụ cột | Tiến độ |",
            "|---|---|",
        ]
        for p in rm["pillar_stats"]:
            lines.append(f"| {p['label']} | {p['done']}/{p['total']} ({p['percent']}%) |")

        lines.extend([
            "",
            "## 2. Trạng thái Hạ tầng & Metadata",
            f"- Git nhánh hiện tại: `{git_info.get('branch')}` (`dev`: `{git_info.get('dev_sha')}`, `origin/prod`: `{git_info.get('prod_sha')}`)",
            f"- Kho local `novels/`: **{novels_summary.get('total', 0)}** bộ · Đạt chuẩn SEO: **{novels_summary.get('healthy', 0)}/{novels_summary.get('total', 0)}** ({novels_summary.get('health_pct', 0)}%)",
        ])
        if live_info and live_info.get("checked_at"):
            ver = live_info.get("version") or {}
            sm = live_info.get("sitemap") or {}
            lines.append(f"- Live production (`hacdaotruyen.com`): commit `{ver.get('commit_sha', '?')}` · Sitemap shards: static={sm.get('static', 0)}, novels={sm.get('novels', 0)}, authors={sm.get('authors', 0)}")

        if snaps:
            latest = snaps[0]
            s = latest.get("summary") or {}
            lines.extend([
                "",
                f"## 3. Google Search Console gần nhất ({latest.get('date')})",
                f"- Clicks: **{s.get('total_clicks', 0)}** · Impressions: **{s.get('total_impressions', 0)}** · CTR TB: **{s.get('avg_ctr_pct', 0)}%**",
                f"- Cơ hội Striking Distance (Top 8–20): **{s.get('striking_count', 0)}** · CTR thấp: **{s.get('low_ctr_count', 0)}** · Cannibalization: **{s.get('cannibalization_count', 0)}**",
            ])

        lines.extend([
            "",
            f"## 4. Nhịp Marketing tuần {cmp_data['current_week']}",
            f"- Bài review cộng đồng: **{cmp_data['weekly_done'].get('review_group', 0)}/{cmp_data['weekly_targets'].get('review_group', 3)}**",
            f"- Video ngắn (TikTok/Shorts/Reels): **{cmp_data['weekly_done'].get('short_video', 0)}/{cmp_data['weekly_targets'].get('short_video', 4)}**",
            f"- Chiến dịch vote `/cho-dich`: **{cmp_data['weekly_done'].get('vote_campaign', 0)}/{cmp_data['weekly_targets'].get('vote_campaign', 1)}**",
            "",
            "## 5. 3 việc ưu tiên tiếp theo",
        ])
        for idx, t in enumerate(rm["next_priorities"], start=1):
            lines.append(f"{idx}. **[{t.get('priority')}] [{t.get('week_group')}]** {t.get('title')} (`{t.get('status')}`)")
        return "\n".join(lines) + "\n"
