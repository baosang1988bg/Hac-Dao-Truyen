#!/usr/bin/env python3
"""
tools/preflight_check.py
------------------------
Tự kiểm tra cục bộ TRƯỚC khi push lên GitHub (dùng trực tiếp qua `npm run preflight`
hoặc tự động chạy khi `git push` sau khi bật `npm run hooks:install`).

Nguyên tắc:
  1. Tự quét các file thay đổi so với `origin/<branch>` (hoặc chạy toàn bộ với `--all`).
  2. Chỉ chạy đúng nhóm kiểm tra bị ảnh hưởng (nhanh, không dư thừa):
     - Luôn kiểm tra không lọt secret (`.env`, `.dev.vars`, `key_status.json`).
     - Đổi `frontend/` hoặc `tests/browser/` → chạy `npm run lint`, `npm run test:frontend`,
       `npm run build --prefix frontend` và `tests/browser/smoke.py` (bắt lỗi console/React
       ngay trên máy trong vài giây trước khi đẩy lên CI!).
     - Đổi `src/`, `migrations/`, `schema.sql`, `wrangler.jsonc`, `tests/worker/` →
       chạy `node --check src/index.js` + `npm run test:worker`.
     - Đổi `*.py`, `crawlers/`, `routers/`, `tools/`, `tests/test_*` → chạy `pytest -q`.
  3. Nếu bất kỳ bước nào lỗi → thoát mã 1 (chặn `git push` để tránh CI fail & spam mail).
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SECRET_PATTERN = re.compile(r"^(?:\.env|\.dev\.vars|key_status\.json)$")


def _python_bin() -> str:
    venv_py = ROOT / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    if venv_py.is_file():
        return str(venv_py)
    return sys.executable


def _git_output(args: list[str]) -> str:
    res = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
    return res.stdout.strip() if res.returncode == 0 else ""


def get_changed_files(base_ref: str = "") -> list[str]:
    """Lấy danh sách file đã thay đổi (so với upstream/origin hoặc commit gần nhất + working tree)."""
    files: set[str] = set()
    ref = base_ref
    if not ref:
        branch = _git_output(["rev-parse", "--abbrev-ref", "HEAD"])
        if branch and _git_output(["rev-parse", "--verify", f"origin/{branch}"]):
            ref = f"origin/{branch}"
        elif _git_output(["rev-parse", "--verify", "HEAD~1"]):
            ref = "HEAD~1"
    if ref:
        out = _git_output(["diff", "--name-only", f"{ref}...HEAD"])
        files.update(line.strip() for line in out.splitlines() if line.strip())
    # Cộng thêm file đang staged/modified chưa commit khi chạy tay `npm run preflight`
    dirty = _git_output(["diff", "--name-only", "HEAD"])
    files.update(line.strip() for line in dirty.splitlines() if line.strip())
    return sorted(files)


def classify_changed_files(files: list[str]) -> dict[str, bool]:
    """Phân loại vùng cần kiểm tra từ danh sách file thay đổi."""
    if not files:
        return {"backend": False, "worker": False, "frontend": False}

    run_all = any(
        f.startswith(".github/workflows/")
        or f in ("package.json", "package-lock.json")
        or f.startswith("requirements")
        for f in files
    )
    if run_all:
        return {"backend": True, "worker": True, "frontend": True}

    backend = any(
        f.endswith(".py")
        or f.startswith(("crawlers/", "routers/", "tools/", "tests/test_"))
        or f in ("pytest.ini", "conftest.py")
        for f in files
    )
    worker = any(
        f.startswith(("src/", "migrations/", "tests/worker/"))
        or f in ("schema.sql", "wrangler.jsonc")
        for f in files
    )
    frontend = any(
        f.startswith(("frontend/", "tests/browser/"))
        for f in files
    )
    return {"backend": backend, "worker": worker, "frontend": frontend}


def check_no_tracked_secrets() -> tuple[bool, str]:
    tracked = _git_output(["ls-files"]).splitlines()
    leaked = [f for f in tracked if SECRET_PATTERN.match(f.strip())]
    if leaked:
        return False, f"Phát hiện file secret đang bị git track: {leaked}"
    return True, "Không có secret bị theo dõi"


def _run_step(label: str, cmd: list[str]) -> bool:
    t0 = time.monotonic()
    print(f"\n▶ [preflight] {label} ({' '.join(cmd)})")
    res = subprocess.run(cmd, cwd=ROOT)
    elapsed = time.monotonic() - t0
    if res.returncode != 0:
        print(f"❌ [preflight] THẤT BẠI ở bước '{label}' ({elapsed:.1f}s) — hãy sửa trước khi push!")
        return False
    print(f"✅ [preflight] Đạt '{label}' ({elapsed:.1f}s)")
    return True


def run_preflight(run_all: bool = False, skip_smoke: bool = False, base_ref: str = "") -> bool:
    ok_sec, msg_sec = check_no_tracked_secrets()
    if not ok_sec:
        print(f"❌ [preflight] {msg_sec}")
        return False

    if run_all:
        targets = {"backend": True, "worker": True, "frontend": True}
        changed = []
    else:
        changed = get_changed_files(base_ref=base_ref)
        targets = classify_changed_files(changed)

    if not any(targets.values()):
        print(f"✅ [preflight] Chỉ thay đổi tài liệu/dữ liệu ({len(changed)} file) — bỏ qua build/test nặng.")
        return True

    print(
        f"🔍 [preflight] Phạm vi kiểm tra: "
        f"backend={targets['backend']}, worker={targets['worker']}, frontend={targets['frontend']}"
    )
    py = _python_bin()
    npm_cmd = "npm.cmd" if sys.platform == "win32" else "npm"
    steps: list[tuple[str, list[str]]] = []

    if targets["frontend"]:
        steps.append(("ESLint + check Worker syntax", [npm_cmd, "run", "lint"]))
        steps.append(("Frontend unit tests", [npm_cmd, "run", "test:frontend"]))
        steps.append(("Vite production build", [npm_cmd, "run", "build", "--prefix", "frontend"]))
        if not skip_smoke:
            steps.append(("Browser smoke test (bắt lỗi console/React)", [py, "tests/browser/smoke.py"]))

    if targets["worker"]:
        if not targets["frontend"]:
            steps.append(("Worker JS syntax", ["node", "--check", "src/index.js"]))
        steps.append(("Worker tests", [npm_cmd, "run", "test:worker"]))

    if targets["backend"]:
        steps.append(("Python pytest", [py, "-m", "pytest", "-q"]))

    for label, cmd in steps:
        if not _run_step(label, cmd):
            return False

    print("\n🎉 [preflight] Toàn bộ kiểm tra đều XANH — an toàn để push lên GitHub!")
    return True


def main():
    ap = argparse.ArgumentParser(description="Kiểm tra nhanh trước khi push (chặn lỗi trước khi lên CI)")
    ap.add_argument("--all", action="store_true", dest="run_all", help="Chạy đầy đủ cả backend, worker, frontend")
    ap.add_argument("--skip-smoke", action="store_true", help="Bỏ qua tests/browser/smoke.py")
    ap.add_argument("--base", type=str, default="", help="Git ref gốc để so diff (mặc định: origin/<branch>)")
    args = ap.parse_args()

    ok = run_preflight(run_all=args.run_all, skip_smoke=args.skip_smoke, base_ref=args.base)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
