#!/usr/bin/env bash
# tools/publish_pd_batch.sh — Công bố tuần tự các tác phẩm Phạm vi Công cộng trong
# tools/pd_sources.json lên HacDaoTruyen (tuân thủ concurrency group cloud-sync:
# chạy TỪNG bộ một, chờ xong mới sang bộ tiếp theo).
#
# Cách dùng:
#   # Khuyến nghị (qua GitHub Actions — cần `gh auth login` và đã push nhánh lên prod):
#   bash tools/publish_pd_batch.sh --gh [--ref prod] [--slug tat-den] [--batch-limit 25]
#
#   # Hoặc chạy local trực tiếp qua Worker API (cần export HACDAO_SYNC_KEY=...):
#   bash tools/publish_pd_batch.sh --local [--slug tat-den] [--with-en-edition] [--batch-limit 25]
#
#   # Xem trước danh sách lệnh sẽ chạy (không ghi production):
#   bash tools/publish_pd_batch.sh --dry-run [--with-en-edition] [--batch-limit 25]
set -euo pipefail

MODE="dry-run"
REF="prod"
ONLY_SLUG=""
WITH_EN=0
BATCH_LIMIT=0
BATCH_OFFSET=0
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
    --batch-limit) BATCH_LIMIT="${2:?thiếu số lượng sau --batch-limit}"; shift ;;
    --batch-offset) BATCH_OFFSET="${2:?thiếu vị trí bắt đầu sau --batch-offset}"; shift ;;
    --with-en-edition) WITH_EN=1 ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *) echo "Tham số không hợp lệ: $1" >&2; exit 2 ;;
  esac
  shift
done

echo "=== 1. Cổng kiểm toán Pháp lý & Bản quyền (bắt buộc 100% đạt) ==="
"$PYTHON_BIN" tools/legal_audit_pd.py
echo ""

# Đọc danh sách slug + số chương đã có bản dịch tiếng Việt từ novels/<slug>/translated/
ROWS=$("$PYTHON_BIN" - "$ONLY_SLUG" "$BATCH_LIMIT" "$BATCH_OFFSET" <<'PY'
import json, re, sys
from pathlib import Path

only = sys.argv[1].strip()
limit = int(sys.argv[2] or 0)
offset = max(0, int(sys.argv[3] or 0))
num_re = re.compile(r"^Chương (\d+)\b")
sources = json.loads(Path("tools/pd_sources.json").read_text(encoding="utf-8"))
rows = []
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
        rows.append((slug, nums[0], nums[-1], len(nums), has_en, item["title"]))
if offset > 0:
    rows = rows[offset:]
if limit > 0:
    rows = rows[:limit]
for r in rows:
    print(f"{r[0]}\t{r[1]}\t{r[2]}\t{r[3]}\t{r[4]}\t{r[5]}")
PY
)

if [ -z "$ROWS" ]; then
  echo "Không có tác phẩm nào sẵn sàng để công bố."
  exit 1
fi

TOTAL_BOOKS=$(printf '%s\n' "$ROWS" | wc -l | tr -d ' ')
TOTAL_CHAPS=$(printf '%s\n' "$ROWS" | awk -F'\t' '{s+=$4} END {print s+0}')
EST_D1=$((TOTAL_CHAPS * 4 + TOTAL_BOOKS * 5))
EST_R2=$((TOTAL_CHAPS + TOTAL_BOOKS))
echo "=== 2. Ước lượng tài nguyên Free Tier cho lô này ==="
echo "  • Quy mô lô      : $TOTAL_BOOKS tác phẩm ($TOTAL_CHAPS chương)"
echo "  • Ước tính D1 ghi: ~$EST_D1 dòng (hạn mức Free: 100.000/ngày)"
echo "  • Ước tính R2 ghi: ~$EST_R2 ops (hạn mức Free: 1.000.000/tháng; CHỈ đẩy .md nhẹ, không đẩy .epub)"
echo ""

echo "=== 3. Kiểm tra ngân sách D1/R2 thực tế hiện tại ==="
"$PYTHON_BIN" tools/budget_status.py || true
echo ""

if [ "$MODE" = "local" ] && [ -z "${HACDAO_SYNC_KEY:-}" ]; then
  echo "Lỗi: chế độ --local yêu cầu biến môi trường HACDAO_SYNC_KEY." >&2
  exit 2
fi

while IFS=$'\t' read -r SLUG FROM_CH TO_CH CHAP_CNT HAS_EN TITLE; do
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
