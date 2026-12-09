# Kế Hoạch Kỹ Thuật — Hướng 3: Tách Chương Online Từ Kho EPUB Sẵn Có

> **Ngày lập:** 2026-12-09
> **Nhánh triển khai đề xuất:** `feature/epub-chapter-extractor`
> **Phạm vi:** Xây dựng pipeline tách chương từ kho EPUB sẵn có trên Google Drive (`tools/upload_state.json`) lên D1 + R2 của `hacdaotruyen.com` mà **không phình Git repo**, **không ghi đè metadata/EPUB**, **đạt QA Gate tự động** và **nằm gọn trong Cloudflare Free Tier**.

---

## 1. Kiến Trúc Tổng Thể & Quyết Định Thiết Kế

### 1.1. Tại sao KHÔNG commit hàng chục nghìn file `.md` tách từ EPUB vào Git?
Khác với truyện dịch AI (cần lưu `novels/<slug>/translated/*.md` vào Git vì mất chi phí/quota dịch), truyện tách từ EPUB đã có file nguồn bất biến trên Google Drive (`drive_file_id`) và tách lại chỉ mất **2–5 giây/cuốn**. Nếu commit 8–30 bộ (~15.000–45.000 file `.md`), Git repo sẽ phình thêm **150–500 MB**.

Do đó, pipeline Hướng 3 dùng kiến trúc **Stateless / Ephemeral Extraction**:
```
Google Drive (drive_file_id trong tools/upload_state.json hoặc API /api/novels/:slug)
   │  (hoặc --epub-path local khi test/QA)
   ▼
[1] Tải EPUB vào thư mục tạm (/tmp/...) + kiểm tra magic bytes PK\x03\x04 + _validate_epub_archive()
   ▼
[2] Parse & tách chương bằng tools/epub_to_chapters.py (bản đã nâng cấp)
      • Xử lý nhiều Quyển / chống trùng số chương
      • Fallback tách nội bộ nếu EPUB gộp nhiều chương trong 1 file XHTML
      • Lọc rác nhà cung cấp (audiotruyenfull) ở 3 đoạn đầu/cuối mỗi chương
      • Chuẩn hóa filename bằng make_chapter_filename() ('Chương N - <tiêu đề>_VI.md')
   ▼
[3] QA Gate tự động (qa_extracted_chapters) — FAIL-FAST nếu có bất thường
      • Chặn: trùng số chương, < 5 chương (nghi dính chương), >5% chương rỗng (<150 ký tự),
        chương khổng lồ (>80.000 ký tự), CJK sót >2%, lỗi encoding mojibake (U+FFFD)
   ▼
[4] Đẩy từng dải [from, to] (25 chương/chunk) lên POST /api/admin/sync-novel
      • Dùng lại tools/sync_transport.py + tools/sync_budget.py (chặn ở 80% Free Tier thật)
      • Content-addressed R2 key (<slug>/content/<sha256>.md) → 100% idempotent khi retry
      • KHÔNG gửi synopsis nếu không yêu cầu (giữ nguyên synopsis đã sạch trên R2)
      • D1: ON CONFLICT(slug) DO NOTHING → KHÔNG đè has_epub, drive_file_id, author, genre, views, rating
   ▼
[5] Xóa sạch thư mục tạm + cập nhật metadata gọn nhẹ tools/epub_extract_state.json (~vài KB)
      + tools/.cloud_sync_budget.json → Chạy build_catalog.yml làm mới R2 Catalog Snapshot
```

### 1.2. Đã xác minh tương thích sẵn trên Worker & Frontend (không cần sửa `src/index.js` hay `frontend/`)
- **Worker `syncNovelBatch` (`src/index.js:4086-4112`):**
  - Với truyện đã tồn tại trong D1 (`slug` đã có `has_epub = 1`, `drive_file_id`, `author`, `genre`, `views`, `rating`), lệnh `INSERT INTO novels ... ON CONFLICT(slug) DO NOTHING` giữ nguyên toàn bộ metadata hiện có, chỉ cập nhật `total_chapters`, `updated_at`, và `chapter_count = COUNT(DISTINCT chapter_number > 0)`.
  - Mỗi chunk tối đa 25 chương, tối đa 2 MB payload, tự purge edge cache cho `/api/novels/:slug`, `/chapters`, và các chương mới.
- **Frontend `NovelPage.jsx` (`frontend/src/pages/NovelPage.jsx:57-68, 307-315`):**
  - Khi `chapter_count > 0`, `isEpubOnly(novel)` tự chuyển thành `false` → hiện nút chính **"Đọc từ đầu"** (Reader chương online với Sửa Name, TTS, tiến độ đoạn), giữ nút phụ **"Đọc EPUB"**, mở đầy đủ bảng Mục lục chương và cho phép Google index từng URL chương.

---

## 2. 4 Lỗ Hổng Kỹ Thuật Cần Vá Trước Khi Chạy Thật

Qua kiểm tra mã nguồn hiện tại của `tools/epub_to_chapters.py`, cần sửa dứt điểm 4 vấn đề sau:

### Vấn đề 1 — Lệch quy ước tên file (`filename`)
- **Hiện tại:** `epub_to_chapters.py:749` tạo `0001_chuong-1-mo-dau_VI.md`, KHÔNG khớp regex `^Chương (\d+)\b` của `publish_range.py` và khác chuẩn `make_chapter_filename` trong `tools/crawl_wikisource.py:380`.
- **Cách sửa:** Tái sử dụng `make_chapter_filename(chapter_num, title)` (`Chương N - <tiêu đề>_VI.md`) làm quy ước mặc định (và vẫn giữ tham số legacy nếu cần tương thích test cũ). Đảm bảo tên file ngắn ≤ 120 ký tự, không chứa ký tự cấm của `syncNovelBatch` (`[\\/\x00-\x1f]`), và ổn định (deterministic) theo số chương + tiêu đề sạch.

### Vấn đề 2 — Trùng số chương / đảo thứ tự ở truyện nhiều Quyển
- **Hiện tại:** `epub_to_chapters.py:716-724` gán `chap_num = d['chap_num'] or chap_counter` rồi `chapters.sort(key=lambda c: c['number'])`.
  - Truyện như *Tru Tiên* (Quyển 1 Chương 1..N, Quyển 2 Chương 1..N) hoặc *Tầm Tần Ký* (Quyển/Hồi) hoặc chương có hậu tố `(2)` / Ngoại truyện sẽ bị **trùng `number`**, gây ghi đè file hoặc mất chương khi tính `COUNT(DISTINCT chapter_number)` trên D1.
  - Ngoài ra một số EPUB gom nhiều chương vào 1 file XHTML lớn (ví dụ 1 Quyển = 1 XHTML chứa 50 chương).
- **Cách sửa:**
  1. **Giữ đúng thứ tự `spine` của EPUB** làm nguồn sự thật về trình tự đọc (không `sort()` mù quáng làm xáo trộn Quyển 1 với Quyển 2).
  2. **Bộ chuẩn hóa số chương (`normalize_chapter_numbers`):**
     - Nếu `d['chap_num']` tăng đơn điệu chặt (không trùng, không tụt lùi, tỷ lệ có số ≥ 80%) → giữ nguyên số chương gốc.
     - Nếu phát hiện trùng số hoặc reset về 1 (do chia Quyển) → đánh số liên tục `1..N` theo thứ tự spine, **giữ nguyên tiêu đề gốc có tên Quyển/Hồi** trong `title` (ví dụ `Chương 51: Quyển 2 - Chương 1: ...`) để người đọc vẫn biết đang ở Quyển nào và D1 không bao giờ bị trùng `chapter_number`.
  3. **Fallback tách chương nội bộ (`split_merged_xhtml_doc`):**
     - Nếu một item spine lớn hơn `60.000` ký tự (hoặc toàn EPUB có ≤ 5 item nhưng tổng > `300.000` ký tự) và chứa ≥ 3 dòng heading khớp `^(?:#{1,3}\s*)?(?:Chương|Hồi|Quyển\s+\d+\s*[-–—:]\s*Chương)\s+\d+` → tự động tách nhỏ thành từng chương riêng biệt trước khi đánh số.

### Vấn đề 3 — Rác nhà cung cấp trong thân chương (`audiotruyenfull.org`)
- **Hiện tại:** `_CREDIT_LINE_RE` mới chỉ chạy cho `synopsis`, chưa lọc dòng rác đầu/cuối mỗi chương (vd `"Nguồn: audiotruyenfull.org"`, `"Bạn đang đọc truyện tại..."`, `"Chúc bạn đọc truyện vui vẻ..."`, `"Epub tạo bởi..."`).
- **Cách sửa:** Trong `_clean_chapter_text()`, thêm hàm `_strip_chapter_watermarks(paragraphs)` **chỉ kiểm tra tối đa 3 đoạn đầu và 3 đoạn cuối** của mỗi chương (tuyệt đối không đụng các đoạn giữa để tránh xóa nhầm nội dung truyện) đối với danh sách regex quảng cáo/watermark đã xác minh.

### Vấn đề 4 — Chưa có tầng tải EPUB từ Google Drive + QA Gate + Sync trực tiếp không qua Git
- **Hiện tại:** `epub_to_chapters.py` chỉ nhận file local `--epub-path` và ghi ra ổ đĩa; `publish_range.py` chỉ đọc từ `novels/<slug>/translated/` trong Git.
- **Cách sửa:** Tạo CLI mới `tools/extract_and_publish_epub.py` + workflow `.github/workflows/extract_epub_chapters.yml`.

---

## 3. Thiết Kế Chi Tiết Module & Giao Diện

### 3.1. Nâng cấp `tools/epub_to_chapters.py`
Bổ sung/cải tiến các hàm thuần (pure functions — dễ unit test):
- `split_merged_chapter_text(text: str, fallback_title: str) -> list[dict]`: tách chương bị gộp trong 1 XHTML lớn.
- `normalize_chapter_sequence(raw_chapters: list[dict]) -> tuple[list[dict], dict]`: chuẩn hóa đánh số liên tục chống trùng Quyển, trả thêm metadata `numbering_mode` (`'original'` | `'sequential_spine'`, `duplicate_raw_numbers`, `split_merged_count`).
- `strip_chapter_watermarks(text: str) -> str`: lọc watermark ở 3 đoạn đầu/cuối chương.
- `qa_extracted_chapters(chapters: list[dict]) -> dict`: tính bộ chỉ số QA và danh sách `errors` (chặn cứng) / `warnings` (cảnh báo):
  ```json
  {
    "ok": true,
    "total_chapters": 1245,
    "min_chars": 820,
    "median_chars": 9450,
    "max_chars": 28400,
    "tiny_chapters": [],
    "mega_chapters": [],
    "duplicate_numbers": [],
    "non_monotonic": false,
    "cjk_ratio": 0.0004,
    "mojibake_chapters": [],
    "errors": [],
    "warnings": []
  }
  ```
  **Ngưỡng chặn cứng (`errors`):**
  - `total_chapters == 0`
  - `duplicate_numbers` khác rỗng
  - Tỷ lệ chương < 150 ký tự vượt **5%** (hoặc > 20 chương rỗng)
  - Có chương > **120.000 ký tự** (dấu hiệu tách hỏng / dồn cả quyển)
  - Tỷ lệ chữ Hán sót (`cjk_char_ratio`) trên toàn bộ vượt **2%**
  - Có > 5% chương chứa ký tự lỗi encoding `\ufffd`
- Giữ tương thích ngược 100% với bộ test hiện tại (`tests/test_epub_to_chapters.py` / `pytest`).

### 3.2. Tạo script mới `tools/extract_and_publish_epub.py`
**Các cờ CLI:**
- `--slug <slug>` (bắt buộc)
- `--epub-path <path>` (tùy chọn — dùng file local nếu có; nếu bỏ trống thì tự tra `drive_file_id`)
- `--drive-file-id <id>` (tùy chọn — override ID từ `tools/upload_state.json` / API công khai `/api/novels/<slug>`)
- `--from <int>` / `--to <int>` (mặc định toàn bộ, khuyến nghị đẩy từng lô 300–500 chương)
- `--qa-only` (chỉ tải về thư mục tạm, parse, in bảng QA + 3 chương mẫu đầu/giữa/cuối rồi thoát — **0 ghi production, 0 lưu Git**)
- `--dry-run` (chạy đầy đủ chuẩn bị payload chunk 25 chương & ước tính D1/R2 writes, không gọi POST)
- `--publish` (đẩy thật lên `/api/admin/sync-novel` qua `sync_transport.send_chunk` + `sync_budget.budget_from_env()`)
- `--update-synopsis` (mặc định **tắt** — chỉ bật khi muốn ghi đè `synopsis.md` trên R2)
- `--force` (bỏ qua lỗi QA mềm sau khi người vận hành đã kiểm tra thủ công)
- `--state-file` (mặc định `tools/epub_extract_state.json` — lưu vết gọn nhẹ tiến độ đã đẩy theo `slug`)

**Cơ chế tải EPUB an toàn (`download_epub_for_slug`):**
1. Thứ tự tìm nguồn: `--epub-path` → `--drive-file-id` → `tools/upload_state.json['uploaded'][slug]['files']['chapters']['id']` → fallback `GET https://hacdaotruyen.com/api/novels/{slug}` lấy `drive_file_id`.
2. Tải trực tiếp từ `https://drive.usercontent.google.com/download?id={id}&export=download&confirm=t` (timeout 120s, retry 3 lần với backoff, stream ra đĩa giới hạn 200 MB).
3. Kiểm tra 4 byte đầu phải là `PK\x03\x04` (ZIP/EPUB hợp lệ); nếu Drive trả trang HTML cảnh báo virus/quota → fallback `GET https://hacdaotruyen.com/api/novels/{slug}/epub` (có `User-Agent` riêng).
4. Chạy `_validate_epub_archive()` trước khi đưa vào `parse_epub()`.
5. Luôn dọn file tạm trong khối `finally` (trừ khi truyền `--keep-temp` để debug).

**Cơ chế sync an toàn & chống ghi đè:**
- Đọc metadata truyện hiện tại từ `GET https://hacdaotruyen.com/api/novels/{slug}` (hoặc `tools/pd_sources.json`) để điền `title`, `author`, `genre`, `drive_file_id` (lưu ý `syncNovelBatch` cũng đã `ON CONFLICT(slug) DO NOTHING`, nhưng truyền đúng để phòng trường hợp slug chưa từng có).
- Chia chunk `25` chương/request; kiểm tra kích thước UTF-8 của từng chunk `< 1.8 MB` (an toàn dưới ngưỡng 2 MB của Worker — nếu gặp chương rất dài, tự hạ chunk size xuống `10` hoặc `5` chương cho chunk đó!).
- Gọi `tools.sync_transport.send_chunk()` kèm `tools.sync_budget.budget_from_env()` → tự dừng trước ngưỡng **80% D1/R2 Free Tier thật** từ Cloudflare Analytics!
- Nếu giữa chừng gặp lỗi mạng hoặc chạm ngân sách: lưu `last_synced_chapter` vào `tools/epub_extract_state.json`; lần chạy tiếp theo truyền `--from <last+1>` (hoặc chạy lại nguyên dải, Worker tự bỏ qua/accept idempotent qua SHA-256 hash).

### 3.3. Tạo GitHub Actions workflow `.github/workflows/extract_epub_chapters.yml`
- **Trigger:** `workflow_dispatch` với inputs:
  - `slug` (required, validate `^[a-z0-9-]+$`)
  - `from` (default `1`)
  - `to` (default `400`)
  - `mode`: `qa_only` | `publish` (mặc định `qa_only` để tránh bấm nhầm đẩy production!)
  - `force`: boolean (default `false`)
- **Concurrency:** `group: cloud-sync-${{ github.ref }}`, `cancel-in-progress: false` (tuân thủ nghiêm quy tắc 1 workflow `cloud-sync` mỗi lần).
- **Guard:** `if: inputs.mode == 'qa_only' || vars.ALLOW_CLOUD_WRITES == 'true'`
- **Output:** Khi `mode=qa_only` chỉ in báo cáo QA lên Job Summary (không chạm production, không commit). Khi `mode=publish` đẩy dải chương rồi chỉ commit `tools/epub_extract_state.json` + `tools/.cloud_sync_budget.json` (tổng < 10 KB, **0 file `.md` vào Git**!).

---

## 4. Ước Lượng Ngân Sách & Lịch Chạy Cho 8 Bộ Ưu Tiên

### 4.1. Công thức chi phí Cloudflare Free Tier
Với một bộ có $N$ chương (chia $K = \lceil N / 25 \rceil$ chunk):
- **D1 rows_written:** $\approx 4N + 5K \approx 4.2N$ (giới hạn ngày: `100.000`, ngưỡng dừng 80%: `80.000`).
- **D1 rows_read:** $\approx \frac{K(K+1)}{2} \times 25 \approx \frac{N^2}{50}$ (giới hạn ngày: `5.000.000`; kể cả bộ 2.000 chương chỉ tốn ~80.000 rows_read = **1,6%** ngày).
- **R2 Class A writes:** $= N$ (giới hạn tháng: `1.000.000`, ngưỡng dừng 80%: `800.000`).
- **R2 dung lượng:** $\approx 10\text{ KB} \times N$ (~10 MB cho 1.000 chương; rất nhỏ so với 25,3 GB hiện có).

### 4.2. Lộ trình chạy an toàn cho 8 bộ trong `epub_extract_priority`
1. **Bước 0 — Kiểm duyệt QA toàn bộ 8 cuốn ở local (`--qa-only`, 0 ghi cloud):**
   Chạy tuần tự trên 8 slug: `tru-tien`, `tam-tan-ky`, `khanh-du-nien`, `trach-thien-ky`, `tuong-da`, `tuyet-trung-han-dao-hanh`, `muc-than-ky`, `kiem-lai`.
   → Chốt chính xác số chương, kiểm tra có cuốn nào bị trùng Quyển / gộp XHTML / sót watermark để tinh chỉnh parser **trước** khi ghi 1 dòng nào lên production.
2. **Bước 1 — Pilot 1 bộ ngắn/trung bình trước (`tru-tien` hoặc `trach-thien-ky`):**
   - Đẩy lô 1 (`from=1, to=300`) → mở thật trên `hacdaotruyen.com/novel/<slug>` & `/read/1` để xác nhận:
     - Nút "Đọc từ đầu" + nút "Đọc EPUB" hiển thị đúng.
     - Bảng Mục lục chương không trùng/nhảy số, nội dung sạch watermark, Sửa Name & TTS hoạt động tốt.
     - `drive_file_id`, `has_epub`, `author`, `genre`, `views` trên D1 còn nguyên vẹn 100%.
   - Chạy `build_catalog.yml` để xác nhận `/epub` và R2 Catalog Snapshot cập nhật `chapter_count`.
3. **Bước 2 — Đẩy cuốn chiếu 7 bộ còn lại (mỗi ngày tối đa ~4.000–5.000 chương ≈ ~20.000 D1 writes ≤ 20% gói Free):**
   - Mỗi lần gọi workflow `extract_epub_chapters.yml` chạy lô **400–500 chương** (mất ~2–4 phút/run, tránh timeout và dễ theo dõi).
   - Kết thúc mỗi ngày: chạy 1 lần `build_catalog.yml` + ghi 1 dòng vào `.agents/WORKLOG.md`.

---

## 5. Kế Hoạch Kiểm Thử & Cổng Chất Lượng (Bắt Buộc Trước Khi Merge)

Mọi thay đổi code thực hiện trên nhánh `feature/epub-chapter-extractor` và vượt qua đủ cổng CI:
1. **Unit tests Python (`tests/test_epub_to_chapters.py` & `tests/test_extract_and_publish_epub.py`):**
   - EPUB chuẩn 1 quyển (giữ nguyên số chương + filename chuẩn `Chương N - ..._VI.md`).
   - EPUB nhiều quyển lặp lại `Chương 1` ở Quyển 2 → tự chuyển đánh số liên tục `1..N`, giữ tên Quyển trong `title`, không trùng `number`.
   - EPUB gộp nhiều chương trong 1 file XHTML lớn → tự tách đúng theo heading.
   - Watermark `audiotruyenfull.org` ở đầu/cuối chương bị xóa sạch, nhưng từ khóa tương tự ở giữa nội dung truyện không bị xóa nhầm.
   - QA Gate chặn đúng khi gặp chương rỗng / trùng số / chữ Hán sót > 2% / chương khổng lồ > 120k ký tự.
   - Payload builder tự giảm chunk size khi gặp chương rất dài để luôn < 1.8 MB/request; không gửi `synopsis` khi không truyền `--update-synopsis`.
   - Kiểm tra lỗi tải Drive trả HTML thay vì ZIP magic bytes `PK\x03\x04` → tự fallback đúng.
2. **Cổng CI chuẩn repo:**
   - `npm run lint`
   - `npm run test:python` (`pytest -q`)
   - `npm run test:worker` & `npm run test:frontend`
   - `npm run build --prefix frontend`
3. **Rollback an toàn:**
   - Vì mỗi chương lưu bằng R2 content-addressed key và D1 bảng `chapters` độc lập với `novels.has_epub` / `drive_file_id`, nếu 1 bộ pilot tách lỗi cần gỡ, chỉ cần xóa các dòng `chapters WHERE novel_slug = '<slug>'` và cập nhật lại `novels.chapter_count = 0` — bản EPUB gốc trên Drive và `EpubReader` không bị ảnh hưởng chút nào.

---

## 6. Thứ Tự Công Việc Cụ Thể Để Bắt Đầu Ngay

| Bước | Việc làm | File chạm tới |
|---|---|---|
| **1** | Nâng cấp `tools/epub_to_chapters.py` (filename chuẩn, chống trùng Quyển, tách XHTML gộp, lọc watermark đầu/cuối, `qa_extracted_chapters`) | `tools/epub_to_chapters.py` |
| **2** | Viết `tools/extract_and_publish_epub.py` (tải Drive + validate ZIP + QA Gate + chunk sync < 1.8 MB + lưu `epub_extract_state.json`) | `tools/extract_and_publish_epub.py` |
| **3** | Tạo workflow `.github/workflows/extract_epub_chapters.yml` (`qa_only` / `publish`, concurrency `cloud-sync`) | `.github/workflows/extract_epub_chapters.yml` |
| **4** | Viết unit test đầy đủ & chạy đủ cổng CI (`pytest`, `lint`, `worker`, `frontend`, `build`) | `tests/test_epub_to_chapters.py`, `tests/test_extract_and_publish_epub.py` |
| **5** | Chạy `--qa-only` trên 8 bộ `epub_extract_priority` (đọc thật từ Drive, 0 ghi production) để xem bảng chất lượng từng bộ | *(chạy kiểm thử local)* |
| **6** | Merge nhánh → `prod` → Pilot bộ đầu tiên qua GitHub Actions → kiểm tra web → chạy cuốn chiếu 7 bộ còn lại | GitHub Actions + `.agents/WORKLOG.md` |
