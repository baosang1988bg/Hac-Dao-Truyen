"""Khởi chạy Web Local theo dõi tiến trình SEO, Marketing & Vận hành Hắc Đạo Truyện.

Ví dụ:
    python3 -m tools.progress_hub
    python3 -m tools.progress_hub --port 8777 --no-open
"""
from __future__ import annotations

import argparse
import sys
import threading
import webbrowser
from pathlib import Path

from tools.progress_hub.collectors import DEFAULT_SITE_ORIGIN
from tools.progress_hub.server import create_server


def _default_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python3 -m tools.progress_hub",
        description="Web Local theo dõi tiến trình SEO, Marketing & Vận hành Hắc Đạo Truyện",
    )
    parser.add_argument("--port", type=int, default=8777, help="Cổng localhost (mặc định 8777)")
    parser.add_argument("--repo-root", type=Path, default=_default_repo_root(), help="Thư mục gốc repo HacDaoTruyen")
    parser.add_argument("--state-file", type=Path, default=None, help="File lưu trạng thái tiến độ local (.progress_hub/state.json)")
    parser.add_argument("--origin", type=str, default=DEFAULT_SITE_ORIGIN, help="Domain production để kiểm tra read-only")
    parser.add_argument("--no-open", action="store_true", help="Không tự mở trình duyệt")
    args = parser.parse_args(argv)

    server = create_server(
        repo_root=args.repo_root,
        port=args.port,
        state_path=args.state_file,
        origin=args.origin,
    )
    actual_port = server.server_address[1]
    url = f"http://127.0.0.1:{actual_port}/"

    print(f"\n  Hắc Đạo Progress Hub (Local Only)")
    print(f"  → URL:   {url}")
    print(f"  → State: {server.store.state_path}")
    print(f"  → Live:  {args.origin} (chỉ đọc, timeout 8s, cache 60s)")
    print("  Nhấn Ctrl+C để dừng.\n", flush=True)

    if not args.no_open:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nĐã dừng Hắc Đạo Progress Hub.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
