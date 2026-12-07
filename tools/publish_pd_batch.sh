#!/usr/bin/env bash
# tools/publish_pd_batch.sh — Công bố tuần tự các tác phẩm Phạm vi Công cộng trong
# tools/pd_sources.json lên HacDaoTruyen (tuân thủ concurrency group cloud-sync:
# chạy TỪNG bộ một, chờ xong mới sang bộ tiếp theo).
#
# Cách dùng:
#   # Khuyến nghị (qua GitHub Actions — cần `gh auth login` và đã push nhánh lên prod):
#   bash tools/publish_pd_batch.sh --gh [--ref prod] [--slug tat-den]
#
#   # Hoặc chạy local trực tiếp qua Worker API (cần export HACDAO_SYNC_KEY=...):
#   bash tools/publish_pd_batch.sh --local [--slug tat-den]
#
#   # Xem trước danh sách lệnh sẽ chạy (không ghi production):
#   bash tools/publish_pd_batch.sh --dry-run
set -euo pipefail

MODE="dry-run"
REF="prod"
ONLY_SLUG=""
PYTHON_BIN="${PYTHON_BIN:-.venv/bin/python}"
if [ ! -x "$PYTHON_BIN" ]; then
  PYTHON_BIN="python3"
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --gh) MODE="gh" ;;
    --local) MODE="local" ;;
    --dry-run) MODE="dry-run" ;;
    --ref) REF="${2:?thiếu nhánh sau --ref}"; shift ;;
    --slug) ONLY_SLUG="${2:?thiếu slug sau --slug}"; shift ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *) echo "Tham số không hợp lệ: $1" >&2; exit 2 ;;
  esac
  shift
done

# Đọc danh sách slug + số chương thật từ novels/<slug>/catalog.json
ROWS=$("$PYTHON_BIN" - "$ONLY_SLUG" <<'PY'
import json, sys
from pathlib import Path

only = sys.argv[1].strip()
sources = json.loads(Path("tools/pd_sources.json").read_text(encoding="utf-8"))
for item in sources.get("wikisource", []):
    slug = item["slug"]
    if only and slug != only:
        continue
    cat_path = Path("novels") / slug / "catalog.json"
    if not cat_path.is_file():
        print(f"# SKIP {slug} (chưa có {cat_path})", file=sys.stderr)
        continue
    cats = json.loads(cat_path.read_text(encoding="utf-8"))
    if not cats:
        continue
    nums = [int(c["number"]) for c in cats if "number" in c]
    if nums:
        print(f"{slug}\t{min(nums)}\t{max(nums)}\t{item['title']}")
PY
)

if [ -z "$ROWS" ]; then
  echo "Không có tác phẩm nào sẵn sàng để công bố."
  exit 1
fi

echo "=== Kiểm tra ngân sách D1/R2 hiện tại ==="
"$PYTHON_BIN" tools/budget_status.py || true
echo ""

if [ "$MODE" = "local" ] && [ -z "${HACDAO_SYNC_KEY:-}" ]; then
  echo "Lỗi: chế độ --local yêu cầu biến môi trường HACDAO_SYNC_KEY." >&2
  exit 2
fi

while IFS=$'\t' read -r SLUG FROM_CH TO_CH TITLE; do
  [ -z "$SLUG" ] && continue
  echo "→ [$SLUG] $TITLE (Chương $FROM_CH → $TO_CH)"
  case "$MODE" in
    dry-run)
      echo "  [gh]    gh workflow run publish_range.yml --ref $REF -f slug=$SLUG -f from=$FROM_CH -f to=$TO_CH"
      echo "  [local] $PYTHON_BIN tools/publish_range.py --slug $SLUG --from $FROM_CH --to $TO_CH"
      ;;
    gh)
      gh workflow run publish_range.yml --ref "$REF" -f "slug=$SLUG" -f "from=$FROM_CH" -f "to=$TO_CH"
      sleep 4
      RUN_ID=$(gh run list --workflow=publish_range.yml --limit 1 --json databaseId --jq '.[0].databaseId')
      echo "  Đang chờ GitHub Actions run #$RUN_ID hoàn tất..."
      gh run watch "$RUN_ID" --exit-status
      ;;
    local)
      "$PYTHON_BIN" tools/publish_range.py --slug "$SLUG" --from "$FROM_CH" --to "$TO_CH"
      ;;
  esac
done <<< "$ROWS"

if [ "$MODE" = "gh" ]; then
  echo ""
  echo "=== Kích hoạt build_catalog.yml để làm mới Catalog Snapshot R2 ==="
  gh workflow run build_catalog.yml --ref "$REF" -f force=true || true
fi

echo "Hoàn tất ($MODE)."
