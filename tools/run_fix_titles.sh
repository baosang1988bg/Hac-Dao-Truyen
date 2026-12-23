#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PYTHON_BIN="${PYTHON_BIN:-.venv/bin/python}"
if [ ! -x "$PYTHON_BIN" ]; then
  PYTHON_BIN="python3"
fi

OUT_DIR="${1:-out/fix_titles}"

echo "============================================================"
echo "  [1/3] Quét tiêu đề tiếng Việt có dấu cho toàn bộ 15 bộ"
echo "        (tự điều tốc 100 req/phút + tự động resume)"
echo "============================================================"
"$PYTHON_BIN" -u tools/fix_chapter_titles_from_r2.py \
  --all-online \
  --extra-slugs cuc-pham-tien-y-hon-son-thon \
  --batch-size 500 --workers 4 --rpm 100 --resume \
  --out-dir "$OUT_DIR"

echo ""
echo "============================================================"
echo "  [2/3] Áp từng lô SQL (500 dòng/lô) lên D1 production"
echo "============================================================"
BATCH_FILES=("$OUT_DIR"/batch_*.sql)
TOTAL="${#BATCH_FILES[@]}"
IDX=0
for f in "${BATCH_FILES[@]}"; do
  [ -f "$f" ] || continue
  IDX=$((IDX + 1))
  echo "▶ [$IDX/$TOTAL] Applying $f"
  npx wrangler d1 execute hacdao-db --file="$f" --remote
done

echo ""
echo "============================================================"
echo "  [3/3] Đồng bộ lại cột novels.chapter_count cho cả 15 bộ"
echo "============================================================"
npx wrangler d1 execute hacdao-db --file="$OUT_DIR/refresh_chapter_counts.sql" --remote

echo ""
echo "✅ HOÀN TẤT CHUẨN HOÁ TIÊU ĐỀ & CHAPTER_COUNT CHO TOÀN BỘ 15 BỘ!"
