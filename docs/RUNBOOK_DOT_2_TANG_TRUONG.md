# Runbook Đợt 2: Công Bố 46 Bộ Sách Sạch Bản Quyền, Chuẩn Hoá 13.486 Tiêu Đề & Tối Ưu SEO

> **Lưu ý hạn mức D1 Free Tier (`5.000.000 rows_read/ngày`, reset 07:00 giờ VN):**
> Kiểm tra nhanh trước khi chạy các đợt ghi/quét lớn:
> ```bash
> .venv/bin/python tools/budget_status.py
> ```

---

## 1. Đưa bản nâng cấp lên `prod`
Merge `dev` → `prod` (nếu đã gắn 2 GitHub Secrets theo `docs/HUONG_DAN_CI_CD_CLOUDFLARE.md`, chỉ cần tạo & Merge PR trên GitHub là tự deploy):
```bash
git checkout prod && git pull --ff-only origin prod && git merge --ff-only dev && git push origin prod && git checkout dev
```

---

## 2. Công bố 46 bộ sách Wikisource tiếng Việt (0đ, 100% sạch bản quyền)
Toàn bộ 48 bộ Wikisource đã đạt `100% PASS` ở `tools/legal_audit_pd.py` (2 bộ đã online, còn 46 bộ ~1.255 chương).
Vào **GitHub → Actions → Publish Public Domain Books (0đ — chạy tay) → Run workflow** trên nhánh **`prod`**:
1. **Lô 1 (25 bộ đầu)**: `batch_limit = 25`, `batch_offset = 0`, `with_en_edition = false` → chờ xong (~5–10 phút).
2. **Lô 2 (23 bộ còn lại)**: `batch_limit = 25`, `batch_offset = 25`, `with_en_edition = false` → chờ xong.
3. Sau mỗi lô, `build_catalog.yml` sẽ tự động làm mới R2 Catalog Snapshot (`/epub`, `/the-loai/*`, Sitemap Index).

---

## 3. Chuẩn hoá tiêu đề chương không dấu & đồng bộ `novels.chapter_count` (14 bộ)
Chạy sau **07:00 sáng VN** (khi quota D1 đọc vừa reset):
```bash
# Quét toàn bộ truyện online bị tiêu đề không dấu, chia sẵn thành lô 500 dòng SQL + rollback
.venv/bin/python tools/fix_chapter_titles_from_r2.py --all-online --batch-size 500 --workers 4 --out-dir out/fix_titles

# Áp từng lô SQL lên D1 (mỗi lô 500 dòng ghi / hạn mức 100.000 dòng ghi/ngày)
for f in out/fix_titles/batch_*.sql; do
  echo "▶ Applying $f"
  npx wrangler d1 execute hacdao-db --file="$f" --remote || break
done

# Đồng bộ lại chính xác cột novels.chapter_count cho 14 bộ
npx wrangler d1 execute hacdao-db --file=out/fix_titles/refresh_chapter_counts.sql --remote
```

---

## 4. Quy trình theo dõi người dùng thật & SEO 10 phút/tuần
1. Mở **`https://hacdaotruyen.com/basaadmin`** → xem bảng **Đạo hữu đăng nhập (Tu hành & Bế quan)** (Hôm nay / Tháng / Tổng).
2. Xuất CSV **Queries** từ Google Search Console → chạy:
   ```bash
   .venv/bin/python tools/seo_gsc_striking.py path/to/Queries.csv
   ```
   để lọc danh sách từ khóa top **11–20** ("striking distance") cần tối ưu tiêu đề/mô tả.
3. Mở bảng điều khiển local theo dõi tiến độ SEO/MKT:
   ```bash
   .venv/bin/python -m tools.progress_hub
   ```
   (truy cập `http://127.0.0.1:8777`).
