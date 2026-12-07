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
#   bash tools/publish_pd_batch.sh --local [--slug tat-den] [--with-en-edition]
#
#   # Xem trước danh sách lệnh sẽ chạy (không ghi production):
#   bash tools/publish_pd_batch.sh --dry-run [--with-en-edition]
set -euo pipefail

MODE="dry-run"
REF="prod"
ONLY_SLUG=""
WITH_EN=0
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
    --with-en-edition) WITH_EN=1 ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *) echo "Tham số không hợp lệ: $1" >&2; exit 2 ;;
  esac
  shift
done

# Đọc danh sách slug + số chương đã có bản dịch tiếng Việt từ novels/<slug>/translated/
ROWS=$("$PYTHON_BIN" - "$ONLY_SLUG" <<'PY'
import json, re, sys
from pathlib import Path

only = sys.argv[1].strip()
num_re = re.compile(r"^Chương (\d+)\b")
sources = json.loads(Path("tools/pd_sources.json").read_text(encoding="utf-8"))
for bucket in ("wikisource", "gutenberg"):
    for item in sources.get(bucket, []):
        slug = item["slug"]
        if only and slug != only:
            continue
        tdir = Path("novels") / slug / "translated"
        if not tdir.is_dir():
            continue
        nums = sorted({int(m.group(1)) for fp in tdir.glob("*.md") if (m := num_re.match(fp.name))})
        if not nums:
            continue
        has_en = "1" if (Path("novels") / slug / "raw_en").is_dir() else "0"
        print(f"{slug}\t{nums[0]}\t{nums[-1]}\t{has_en}\t{item['title']}")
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

while IFS=$'\t' read -r SLUG FROM_CH TO_CH HAS_EN TITLE; do
  [ -z "$SLUG" ] && continue
  echo "→ [$SLUG] $TITLE (Chương $FROM_CH → $TO_CH)"
  case "$MODE" in
    dry-run)
      echo "  [gh]    gh workflow run publish_range.yml --ref $REF -f slug=$SLUG -f from=$FROM_CH -f to=$TO_CH"
      echo "  [local] $PYTHON_BIN tools/publish_range.py --slug $SLUG --from $FROM_CH --to $TO_CH"
      if [ "$WITH_EN" = "1" ] && [ "$HAS_EN" = "1" ]; then
        echo "  [en]    $PYTHON_BIN tools/publish_en_edition.py --slug $SLUG --from $FROM_CH --to $TO_CH"
      fi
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
      if [ "$WITH_EN" = "1" ] && [ "$HAS_EN" = "1" ]; then
        "$PYTHON_BIN" tools/publish_en_edition.py --slug "$SLUG" --from "$FROM_CH" --to "$TO_CH"
      fi
      ;;
  esac
done <<< "$ROWS"

if [ "$MODE" = "gh" ]; then
  echo ""
  echo "=== Kích hoạt build_catalog.yml để làm mới Catalog Snapshot R2 ==="
  gh workflow run build_catalog.yml --ref "$REF" -f force=true || true
fi

echo "Hoàn tất ($MODE)."
