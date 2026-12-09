# Hướng dẫn Kiểm tra & Đo Hiệu quả SEO — Hắc Đạo Truyện (`hacdaotruyen.com`)

> Tài liệu cầm tay chỉ việc giúp bạn tự trả lời **4 câu hỏi thực tế** mà không cần đoán mò:
> 1. **SEO có đang CHẠY (Run) trên web không?** *(kiểm trong 1 phút)*
> 2. **SEO có đang HOẠT ĐỘNG ĐÚNG (Work) với Googlebot không?** *(ngày 1 → ngày 7)*
> 3. **SEO có mang lại HIỆU QUẢ THẬT (Effective) không?** *(ngày 14 → ngày 90)*
> 4. **Nếu chưa hiệu quả thì tắc ở đâu & sửa ngay bằng cách nào?**

---

## Tầng 1 — SEO có đang CHẠY (Run) không? *(Kiểm tra trong 1 phút)*

### Cách 1: Nhanh nhất — Dùng Web Local Progress Hub (1 cú click)
1. Mở terminal tại thư mục dự án và chạy:
   - **macOS:** `python3 -m tools.progress_hub`
   - **Windows:** `python -m tools.progress_hub`
2. Trình duyệt mở `http://127.0.0.1:8777/` → bấm nút **"Kiểm tra Live SEO"** ở góc trên phải.
3. Nhìn **Thẻ "Live SEO Probe"** và **"Cảnh báo thông minh"**:
   - **Đạt chuẩn (Run 100%)** khi thấy đủ 4 đèn xanh:
     - `version`: trùng với commit mới nhất đã deploy lên `prod`.
     - `/the-loai 200`: trang đích thể loại sống và có `<title>` riêng.
     - `404+noindex`: URL lạ trả đúng HTTP 404 kèm `noindex` (chống Soft-404).
     - `sitemap`: có đủ `static=1`, `novels>=6`, và **`authors>=1`** *(nếu `authors=0`, chạy lại workflow `Build Catalog Snapshot (R2)` với `force=true`)*.

### Cách 2: Kiểm tra trực tiếp bằng trình duyệt (**View Page Source** — rất quan trọng!)
> **Lưu ý sống còn với React SPA:** Không dùng `Inspect Element` để kiểm tra SEO (vì `Inspect` là HTML sau khi JavaScript chạy). Luôn dùng **View Page Source** (`Cmd + Option + U` trên Mac, `Ctrl + U` trên Windows) — đó mới là thứ **Googlebot nhìn thấy ngay ở lần tải đầu tiên** từ Cloudflare Worker (`HTMLRewriter`).

Mở 4 URL sau, bấm **View Page Source** và nhấn `Cmd+F` / `Ctrl+F` kiểm đúng các thẻ:

| URL cần mở | Thứ PHẢI thấy trong View Page Source | Nếu sai nghĩa là gì? |
|---|---|---|
| `https://hacdaotruyen.com/the-loai/tien-hiep` | `<title>Truyện Tiên Hiệp...`, `<link rel="canonical" href="https://hacdaotruyen.com/the-loai/tien-hiep">`, `CollectionPage`, `<article class="hd-ssr">` | Worker chưa rewrite hoặc chưa deploy bản mới. |
| `https://hacdaotruyen.com/novel/som-dang-luc-the-gioi-tro-choi-bat-dau-thong-gia-nu-de` | `<title>` tên truyện tiếng Việt, `<meta property="og:image"`, `"@type":"Book"`, `"@type":"BreadcrumbList"`, link `/tac-gia/...` trong `.hd-ssr` | D1 thiếu dữ liệu truyện hoặc lỗi Worker SEO inject. |
| `https://hacdaotruyen.com/library` | `<meta name="robots" content="noindex, nofollow">` | Route cá nhân có nguy cơ bị Google báo lỗi coverage. |
| `https://hacdaotruyen.com/trang-khong-ton-tai-abc` | `<meta name="robots" content="noindex, nofollow">` + HTTP status **404** (xem tab Network của DevTools) | Đang bị Soft-404 (trả 200 cho trang rác). |

### Cách 3: 1 đoạn lệnh Terminal kiểm nhanh toàn bộ
```bash
# 1. Phiên bản đang live
curl -sS "https://hacdaotruyen.com/api/version?t=$(date +%s)" && echo ""

# 2. Sitemap Index (phải thấy static.xml, novels-*.xml và authors-*.xml)
curl -sS "https://hacdaotruyen.com/sitemap.xml"

# 3. Robots.txt (phải có Sitemap: và Disallow: /library)
curl -sS "https://hacdaotruyen.com/robots.txt"

# 4. Kiểm tra HTTP status 200 cho thể loại & 404 cho URL lạ
curl -sS -o /dev/null -w "/the-loai/tien-hiep -> HTTP %{http_code}\n" "https://hacdaotruyen.com/the-loai/tien-hiep"
curl -sS -o /dev/null -w "/url-la-test -> HTTP %{http_code}\n" "https://hacdaotruyen.com/url-la-test"
```

---

## Tầng 2 — SEO có đang HOẠT ĐỘNG ĐÚNG (Work) với Google không? *(Ngày 1 → Ngày 7)*

SEO "chạy" trên server là điều kiện **cần**; Googlebot **đọc được, hiểu đúng và chịu lập chỉ mục (index)** mới là điều kiện **đủ**. Kiểm tra 4 chỗ sau:

### 1. Google Search Console (GSC) → Mục **Sơ đồ trang web (Sitemaps)**
- Đảm bảo đã nộp `https://hacdaotruyen.com/sitemap.xml`.
- **Dấu hiệu đang Work:**
  - Trạng thái: **Thành công (Success)** (màu xanh).
  - Cột **Số trang được phát hiện (Discovered pages)**: hiện ~**28.500+** trang (không phải `0` hay chỉ vài chục).
  - Bấm vào `sitemap.xml` thấy các sitemap con (`static.xml`, `novels-0..5.xml`, `authors-0.xml`) đều không báo lỗi đỏ.

### 2. GSC → **Kiểm tra URL (URL Inspection) → Kiểm tra URL trực tiếp (Test Live URL)**
Chạy thử **Test Live URL** (góc trên phải) cho 3 URL mẫu:
- `https://hacdaotruyen.com/the-loai/tien-hiep` → Phải báo **"URL có sẵn cho Google" (URL is available to Google)**, bấm *Xem trang đã kiểm tra → Ảnh chụp màn hình / HTML* thấy rõ danh sách truyện & tiêu đề.
- `https://hacdaotruyen.com/novel/<slug-đang-dịch>` → Phải báo sẵn sàng index, mục **Canonical do Google chọn** khớp đúng URL sạch.
- `https://hacdaotruyen.com/library` → Phải báo **"Bị loại trừ bởi thẻ noindex"** (đây là **tốt**, chứng tỏ `noindex` hoạt động đúng).

### 3. Google Rich Results Test (Kiểm tra dữ liệu có cấu trúc JSON-LD)
- Vào `https://search.google.com/test/rich-results`, dán link 1 trang truyện `/novel/<slug>` và 1 trang chương `/novel/<slug>/read/1`.
- **Dấu hiệu đang Work:** Nhận diện hợp lệ **Đường dẫn (Breadcrumbs)** + schema `Book` / `Article`, **0 lỗi đỏ (Critical issues)**.

### 4. GSC → **Lập chỉ mục → Trang (Indexing → Pages)** & Tìm `site:` trên Google
- Vào tab **Trang (Pages)** trong GSC mỗi tuần:
  - Cột xanh **Đã lập chỉ mục (Indexed)** phải **tăng dần đều** theo tuần.
  - Danh sách lý do *Chưa lập chỉ mục* **KHÔNG được tăng đột biến** các lỗi nghiêm trọng:
    - `Soft 404` *(nếu có → kiểm tra lại `injectNotFoundSeo`)*
    - `Đã gửi URL bị chặn bởi robots.txt` *(nếu có → kiểm tra lại `sitemap.xml`)*
    - `Lỗi máy chủ (5xx)` *(nếu có → kiểm tra ngay `tools/budget_status.py` xem D1 có chạm 5M reads/ngày không)*
- Gõ trực tiếp lên Google Search:
  - `site:hacdaotruyen.com` → xem tổng ước lượng trang đã lên Google.
  - `site:hacdaotruyen.com/the-loai/` → xem 16 trang thể loại đã lên chưa.
  - `site:hacdaotruyen.com/tac-gia/` → xem các trang tác giả đã lên chưa.

*(Mẹo bổ sung: Đăng ký thêm **Bing Webmaster Tools** và bấm nhập từ GSC — Bing thường index nhanh hơn Google 2–5 ngày nên giúp bạn thấy tín hiệu sớm hơn.)*

---

## Tầng 3 — SEO có HIỆU QUẢ THẬT (Effective) không? *(Ngày 14 → Ngày 90)*

Một trang web chỉ được coi là **SEO có hiệu quả** khi đi qua đủ **4 bậc thang dữ liệu thật** (theo đúng thứ tự thời gian — đừng nản nếu tuần 1–2 chưa thấy nhiều click):

```text
Bậc 1 (Tuần 1–2): Indexed Pages tăng       → Google đã nạp bài vào kho
Bậc 2 (Tuần 2–4): Impressions (Hiển thị) tăng → Google bắt đầu đem đi thử nghiệm trên trang 2–3
Bậc 3 (Tuần 4–8): Vị trí leo Top 20 → Top 10 & Clicks tăng → Độc giả bắt đầu vào web từ Google
Bậc 4 (Liên tục): GA4 (human_verified=yes + google/organic) có real_read_verified & quay lại
```

### Bước 1: Xem trên Google Search Console → **Hiệu suất (Performance)**
Chuyển khung thời gian sang **So sánh 28 ngày gần nhất với 28 ngày trước đó**:
1. **Tổng số lần hiển thị (Total Impressions):** có đường xu hướng dốc lên không?
2. **Tổng số lượt nhấp (Total Clicks) & CTR:** tăng cùng nhịp với hiển thị không?
3. **Vị trí trung bình (Average Position):** có giảm dần (vd từ `28` → `18` → `11`) không? *(Số càng nhỏ càng tốt.)*
4. **Cụm từ tìm kiếm (Queries):** tách riêng:
   - **Từ khóa không thương hiệu (Non-brand):** tên truyện, thể loại (*"truyện tiên hiệp"*, *"đại việt sử ký toàn thư"*), tên tác giả → đo sức mạnh SEO thật.
   - **Từ khóa thương hiệu (Brand):** *"hắc đạo truyện"*, *"hacdaotruyen"* → đo hiệu quả kết hợp giữa SEO + Marketing (TikTok/Facebook).

### Bước 2: Đối chiếu chất lượng người đọc thật trên GA4 (`G-V8FYCECLZ8`)
SEO kéo 1.000 click mà 95% thoát sau 2 giây là **SEO kém hiệu quả**. Kiểm tra trong **GA4 → Reports → Acquisition → Traffic acquisition**:
1. Thêm bộ lọc (Add filter): **`human_verified` = `yes`** *(bỏ sạch bot & traffic test)*.
2. Nhìn riêng dòng **`Organic Search` (`google / organic` và `bing / organic`)**:
   - **Engagement rate (Tỷ lệ tương tác):** nên đạt **≥ 55%**.
   - **Key events phát sinh từ Organic Search:** xem số lượng **`real_read_verified`** (đọc thật ≥ 1 chương), **`chapter_complete`** (đọc hết chương), **`sign_up`** (đăng nhập Google) và **`novel_request_vote`**.
   - **Kiểm tra `chapter_exit`:** nếu tỷ lệ `exit_bucket = bounce_under_5s` cao bất thường → kiểm tra tốc độ tải hoặc lỗi `reader_error`.

### Bước 3: Chạy vòng lặp đo & tối ưu mỗi 14 ngày trong Progress Hub
1. Vào **GSC → Hiệu suất → Xuất (Export CSV)** → giải nén lấy `Queries.csv` và `Pages.csv`.
2. Mở Web Local (`python3 -m tools.progress_hub`) → vào **Tab 3 (GSC & Từ khóa)** → nạp 2 file CSV → bấm **"Phân tích & Lưu Snapshot"**.
3. Bạn sẽ thấy ngay:
   - **Biểu đồ xu hướng Click & Hiển thị** qua các chu kỳ 14 ngày (đang đi lên hay đi ngang).
   - **Danh sách Striking Distance (Top 8–20):** những từ khóa chỉ cách Trang 1 vài bậc — ưu tiên sửa `synopsis` / `genre` / internal link ngay trong **Tab 4 (Metadata & SERP Preview)**.

### Bảng Ngưỡng Chấm Điểm Hiệu Quả (Đỏ / Vàng / Xanh)

| Thời điểm | 🔴 Cần báo động (Đỏ) | 🟡 Bình thường / Đang lên (Vàng) | 🟢 Hiệu quả tốt (Xanh) |
|---|---|---|---|
| **Ngày 7** | Sitemap lỗi đỏ, `Indexed = 0`, dính Soft-404 hoặc 5xx | Sitemap xanh, 500–2.000 URL indexed, bắt đầu có Impressions | Sitemap đủ 3 nhóm (`static`/`novels`/`authors`), 2.000+ URL indexed, 0 lỗi coverage |
| **Ngày 30** | Impressions đi ngang/giảm, < 50 click/ngày, Organic Engagement < 35% | 5.000+ URL indexed, 100–200 click/ngày, nhiều từ khóa vào Top 20 | 5.000+ URL indexed, **150–300+ click/ngày**, CTR Top 10 ≥ 4%, `real_read_verified` từ Organic tăng đều |
| **Ngày 60** | Không có từ khóa Non-brand vào Top 10, CTR < 2% | 10.000–15.000 URL indexed, 350–600 click/ngày | 15.000+ URL indexed, **600–1.200+ click/ngày**, CTR Top 10 ≥ 5.5%, tỷ lệ `returning` ≥ 35% |
| **Ngày 90** | Click < 500/ngày hoặc D1 chạm 90%+ gây lỗi 500 | 18.000+ URL indexed, 800–1.500 click/ngày | 25.000+ URL indexed, **1.500–3.000+ click/ngày**, CTR ≥ 7%, D1 `rows_read` < 70% (< 3.5M/ngày) |

---

## Tầng 4 — Bảng Chẩn đoán Nhanh: Gặp triệu chứng gì → Sửa ngay ở đâu?

| Triệu chứng bạn thấy | Nguyên nhân thường gặp nhất | Cách xử lý ngay |
|---|---|---|
| `/sitemap.xml` không có `authors-*.xml` | `catalog/manifest.json` trên R2 là bản cũ (chưa có `total_authors`) | Chạy GitHub Actions **Build Catalog Snapshot (R2)** với `force=true` (kiểm tra đủ secret `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID`). |
| Impressions cao (1.000+) nhưng **CTR < 2%** | `<title>` hoặc 155 ký tự đầu của `synopsis` nhạt, thiếu thể loại/số chương/hook | Mở **Tab 4 (Metadata & SERP Preview)** trong Progress Hub, viết lại 140–160 ký tự đầu giàu điểm nhấn rồi đồng bộ D1. |
| Hàng nghìn trang bị báo *"Đã thu thập dữ liệu – hiện chưa lập chỉ mục"* | Mô tả trùng/quá ngắn hoặc trang chưa có liên kết nội bộ / tín hiệu người đọc | Đẩy mạnh bài review/video ngắn cho nhóm truyện đó + bổ sung liên kết từ trang chủ/thể loại; ưu tiên Top 50 truyện mũi nhọn thay vì sửa dàn trải. |
| Trang đọc chương `/read/1` tranh hạng với trang truyện `/novel/:slug` | **Cannibalization** (Tab 3 GSC Hub báo đỏ) | Củng cố `synopsis` trên `/novel/:slug` (dài 200–300 ký tự rõ tên truyện + tác giả) và luôn dẫn link MKT về `/novel/:slug`, không dẫn về `/read/1`. |
| Click từ Google tăng nhưng thoát < 5s (`bounce_under_5s` cao) | Mạng mobile tải lâu bị treo hoặc lỗi hiển thị chương | Merge & deploy đợt **Timeout toàn hệ thống** từ `dev` → `prod`, kiểm tra event `reader_error` (tham số `timeout=1`) trên GA4. |
| GSC báo lỗi `5xx` khi traffic tăng | D1 Free cạn `5 triệu rows_read/ngày` | Chạy `python3 tools/budget_status.py` ngay; đảm bảo link MKT chỉ trỏ vào route có Edge Cache/R2, không dùng query lạ phá cache. |

---

## Lịch Kiểm Tra Định Kỳ (Chỉ tốn 10 phút / tuần)

- **Thứ 2 hằng tuần (10 phút):**
  1. Mở `python3 -m tools.progress_hub` → bấm **"Kiểm tra Live SEO"** (xem 4 đèn xanh + Cảnh báo thông minh).
  2. Mở **GSC → Hiệu suất (7 ngày)** & **Trang (Indexed)** → xem biểu đồ Impressions/Clicks có đang tăng và 0 lỗi 5xx/Soft-404.
  3. Mở **GA4** (lọc `human_verified = yes`) → xem số **`real_read_verified`** đến từ `Organic Search`.
  4. Chạy `python3 tools/budget_status.py` → đảm bảo D1/R2 an toàn.
- **Mỗi 14 ngày (20 phút):**
  5. Xuất `Queries.csv` + `Pages.csv` từ GSC → nạp vào **Tab 3 (GSC & Từ khóa)** của Progress Hub → chọn 5–10 từ khóa Top 8–20 / CTR thấp để tối ưu `synopsis` ngay.
