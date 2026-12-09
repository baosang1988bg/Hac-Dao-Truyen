# Báo Cáo QA Thực Tế — 8 Bộ EPUB Ưu Tiên (Hướng 3)

> **Ngày chạy:** 2026-12-09
> **Nhánh:** `feature/epub-chapter-extractor`
> **Chế độ chạy:** `tools/extract_and_publish_epub.py --dry-run` (**0 ghi production**, 0 file `.md` vào Git)
> **Kết quả tổng thể:** **8/8 PASS** QA Gate — tổng cộng **7.771 chương**, **316 chunk** (< 1,8 MiB/chunk), ước tính toàn bộ 8 bộ chỉ tốn **7.771 R2 Class A writes** (~0,78% giới hạn Free/tháng) và **32.664 D1 writes** (~32,7% giới hạn Free/ngày).

---

## 1. Bảng Kết Quả Chi Tiết 8 Bộ EPUB

| # | Slug | Tên truyện | QA | EPUB | Số chương | Min / Median / Max (ký tự) | Đánh số chương | Chunks (Max KB) | Ước tính R2 / D1 writes | Ghi chú & Cảnh báo QA |
|---:|---|---|:---:|---:|---:|---|---|---:|---:|---|
| 1 | `tru-tien` | Tru Tiên | ✅ PASS | 2,54 MB | **257** | 3.167 / 21.332 / 42.975 | `original` (0 trùng) | 11 (810,8 KB) | 257 / 1.083 | **Sạch 100% — khuyến nghị Pilot đầu tiên** |
| 2 | `tam-tan-ky` | Tầm Tần Ký | ✅ PASS | 0,26 MB | **20** | 10.950 / 21.056 / 38.442 | `sequential_spine` (7 trùng) | 1 (547,4 KB) | 20 / 85 | ⚠️ Bản EPUB trên Drive hiện chỉ có **20 chương đầu** (không phải full bộ). Đã lọc sạch watermark `Người đăng;` |
| 3 | `khanh-du-nien` | Khánh Dư Niên | ✅ PASS | 3,94 MB | **955** | 4.195 / 4.624 / 35.106 | `sequential_spine` (99 trùng) | 39 (714,2 KB) | 955 / 4.015 | Sạch CJK (0%), 0 mojibake, 0 watermark |
| 4 | `trach-thien-ky` | Trạch Thiên Ký | ✅ PASS | 5,86 MB | **1.180** | 2.802 / 8.826 / 26.799 | `sequential_spine` (205 trùng) | 48 (453,7 KB) | 1.180 / 4.960 | Sạch CJK (0%), 0 mojibake, 0 watermark |
| 5 | `tuong-da` | Tương Dạ | ✅ PASS | 7,32 MB | **1.119** | 111 / 12.703 / 42.823 | `sequential_spine` (209 trùng) | 45 (843,1 KB) | 1.119 / 4.701 | 1 chương ngắn (<150 ký tự): `#522` (111 ký tự) |
| 6 | `tuyet-trung-han-dao-hanh` | Tuyết Trung Hãn Đao Hành | ✅ PASS | 7,80 MB | **997** | 2.225 / 14.852 / 156.869 | `sequential_spine` (212 trùng) | 40 (925,8 KB) | 997 / 4.188 | 4 đại chương thật (>80k ký tự: `#760, #875, #985, #986`), đã kiểm chứng không phải gộp chương |
| 7 | `muc-than-ky` | Mục Thần Ký | ✅ PASS | 10,41 MB | **1.844** | 335 / 12.406 / 25.926 | `sequential_spine` (9 trùng) | 74 (473,2 KB) | 1.844 / 7.746 | Sạch CJK (0%), đã sửa bỏ lặp `Chương` ở phiên ngoại `#1844` |
| 8 | `kiem-lai` | Kiếm Lai | ✅ PASS | 21,40 MB | **1.399** | 2.255 / 34.230 / 133.687 | `sequential_spine` (70 trùng) | 58 (1.755,1 KB) | 1.399 / 5.886 | 61 đại chương thật (>80k ký tự), đã tự co chunk ≤ 1.755 KB (< 1.800 KB); 2 chương có ký tự `U+FFFD` (`#1070, #1083`) |
| | **TỔNG CỘNG** | **8 bộ** | **8/8 PASS** | **59,53 MB** | **7.771** | — | 7/8 bộ được cứu chống trùng | **316** | **7.771 / 32.664** | **CJK ≤ 0,002%, 0 watermark `audiotruyenfull`** |

---

## 2. Các Lỗi Thực Tế Đã Phát Hiện & Sửa Triệt Để Qua Đợt QA Này

1. **Chống trùng số chương cứu sống 7/8 bộ:** 7/8 bộ EPUB đều có lặp số chương theo Quyển (cao nhất tới 212 số trùng ở `tuyet-trung-han-dao-hanh`, 209 ở `tuong-da`, 205 ở `trach-thien-ky`). Bộ chuẩn hóa `normalize_chapter_sequence()` giữ nguyên thứ tự `spine`, đánh số liên tục `1..N` và giữ ngữ cảnh Quyển trong tiêu đề.
2. **Đại chương Phong Hỏa Hí Chư Hầu (`kiem-lai`, `tuyet-trung-han-dao-hanh`):** Kiểm tra trực tiếp 6 chương dài nhất (120k–156k ký tự) xác nhận đều là đại chương thật (`sub_headings = 0`), không phải gộp nhiều chương. Đã tinh chỉnh ngưỡng QA (`long_threshold=80.000`, `mega_threshold=250.000`) và kiểm chứng cơ chế co chunk tự động giữ `kiem-lai` ở `1.755,1 KB < 1.800 KB` (tránh lỗi `413 Payload Too Large` của Worker).
3. **Watermark `<br/>` nằm chung `<p>` ở `tam-tan-ky`:** Phát hiện dòng `Người đăng; ღ ๖ۣۜSói ღ` ghép cùng câu mở đầu chương qua `<br/>`. Đã nâng cấp `strip_chapter_watermarks()` cắt chính xác theo từng dòng ở biên đoạn, xóa sạch watermark mà vẫn giữ nguyên vẹn 100% câu mở đầu chương.
4. **Tránh lặp chữ `Chương` ở phiên ngoại (`muc-than-ky` #1844):** `Chương 1844: « Di La phiên ngoại 6 »...` thay vì `Chương 1844: Chương « Di La phiên ngoại 6 »...`.
5. **Tránh tải nhầm `files.chapters.id` (file JSON) trong `upload_state.json`:** `lookup_drive_id_in_upload_state()` chỉ lấy `epub`/`book`/`drive_file_id`, giúp pipeline tải thẳng EPUB hợp lệ từ Worker edge cache mà không tốn 1 lượt tải lỗi trên Drive.

---

## 3. Lộ Trình Pilot & Công Bố Đề Xuất (Sau Khi Merge Nhánh → `prod`)

> ⚠️ **Lưu ý trước khi đẩy thật:** Chạy từng workflow nhóm `cloud-sync` một (chờ xong mới chạy lượt tiếp theo). Riêng `tam-tan-ky` chỉ có 20 chương trong EPUB hiện tại — có thể bỏ qua hoặc thay EPUB đầy đủ trước.

1. **Pilot 1 bộ sạch nhất (`tru-tien` — 257 chương, 1 lượt duy nhất):**
   ```bash
   gh workflow run extract_epub_chapters.yml --ref prod -f slug=tru-tien -f from=1 -f to=300 -f mode=publish
   ```
   Kiểm tra ngay trên `https://hacdaotruyen.com/novel/tru-tien` và `/novel/tru-tien/read/1` (nút Đọc từ đầu + Đọc EPUB, mục lục 257 chương, Sửa Name, TTS, giữ nguyên metadata/views/rating).
2. **Đẩy cuốn chiếu các bộ còn lại theo lô 400–500 chương/run** (tối đa ~4.000–5.000 chương/ngày ≈ ≤ 21% hạn mức D1 Free/ngày):
   - Ngày 1: `tru-tien` (257) + `khanh-du-nien` (1–500, 501–955) + `tuyet-trung-han-dao-hanh` (1–500, 501–997) → ~9.300 D1 writes.
   - Ngày 2: `trach-thien-ky` (1–400, 401–800, 801–1180) + `tuong-da` (1–400, 401–800, 801–1119) → ~9.660 D1 writes.
   - Ngày 3: `muc-than-ky` (4 lô × 500) + `kiem-lai` (3 lô × 500) → ~13.630 D1 writes.
3. **Hậu kỳ sau mỗi ngày:** chạy `gh workflow run build_catalog.yml --ref prod` để làm mới R2 Catalog Snapshot và ghi 1 dòng vào `.agents/WORKLOG.md`.
