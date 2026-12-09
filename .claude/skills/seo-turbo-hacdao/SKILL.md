---
name: seo-turbo-hacdao
description: Quy trình SEO tinh gọn cho Hắc Đạo Truyện (lấy cảm hứng từ BoxiBoxi/seo-turbo ở Free Mode, không phụ thuộc Wriai MCP). Dùng khi người dùng muốn audit Technical SEO (Cloudflare Worker HTMLRewriter, R2 Sitemap Index, robots.txt, JSON-LD, hd-ssr, Core Web Vitals), phân tích từ khóa "striking distance" (top 11–20) từ file CSV xuất Google Search Console, hoặc lập báo cáo tiến độ SEO cho hacdaotruyen.com.
---

# SEO Turbo — Hắc Đạo Truyện (Free Mode)

Bộ quy trình SEO chuyên biệt cho kiến trúc **React 18 SPA + Cloudflare Worker (`HTMLRewriter`) + D1 + R2 Catalog Snapshot** của `hacdaotruyen.com`. Chắt lọc 3 chế độ thực chiến nhất (`audit`, `striking`, `report`) từ `BoxiBoxi/seo-turbo`, lược bỏ phần viết bài blog và không phụ thuộc dịch vụ bên thứ 3 (`Wriai MCP`).

## Ràng buộc cứng của dự án (LUÔN kiểm trước khi sửa)

1. **Ngân sách D1 Free (5 triệu `rows_read`/ngày):** Mọi cải tiến SEO cho route không phải `/novel/:slug` (trang danh mục, tác giả, `noindex`, `sitemap.xml`, `robots.txt`) **bắt buộc 0 lượt đọc D1** (dùng URL/cấu hình tĩnh hoặc R2 Catalog Snapshot).
2. **Không ghi đè `"title"` sang tiếng Trung** trong `novel.json` hay D1 — tên gốc chỉ nằm ở `"original_title"`.
3. **Không đặt `<link rel="canonical">` cố định** trong `frontend/index.html` (trang `/` đi thẳng Static Assets; đặt cố định sẽ khiến mọi route SPA chưa rewrite bị coi là bản sao trang chủ).
4. **Không tự deploy production:** Chỉ sửa code/test trên nhánh làm việc, chạy đủ cổng chất lượng (`npm run lint`, `npm run test:worker`, `npm run test:frontend`, `npm run build --prefix frontend`).

---

## Chế độ 1: Technical SEO Audit (`audit`)

Khi người dùng yêu cầu kiểm tra/audit SEO codebase hoặc site, rà lần lượt 6 nhóm sau và xuất bảng phân loại **P0 (lỗi chặn index) → P1 (ảnh hưởng hiển thị/CTR) → P2 (tối ưu tăng trưởng)**:

1. **Crawlability & Sitemap (`src/index.js`, `wrangler.jsonc`):**
   - `wrangler.jsonc` → `assets.run_worker_first` phải có `/sitemap.xml`, `/sitemaps/*`, `/robots.txt`.
   - `robots.txt` (`robotsTxt`) và `sitemap.xml` (`sitemapXml` + `/sitemaps/static.xml`) **không được mâu thuẫn** (mọi URL bị `Disallow` trong `robots.txt` như `/library`, `/lich-su`, `/admin`, `/account`, `/login` tuyệt đối không xuất hiện trong sitemap, kể cả nhánh fallback D1).
   - `sitemap.xml` ưu tiên R2 Catalog Snapshot (`<sitemapindex>`) chia shard ≤ 5.000 truyện/file + shard tác giả (`/sitemaps/authors-*.xml` lọc nhiễu & ≥ 2 truyện), cache 24h, 0 lượt đọc D1.
   - `/sitemaps/static.xml` có đủ trang hub (`/`, `/cap-nhat`, `/epub`, `/cho-dich`, `/chinh-sach-bao-mat`) và 16 trang đích thể loại (`/the-loai/:slug`).
2. **Meta, Canonical & `noindex` (`src/index.js` → `injectPageSeo` / `rewriteSeoHtml`):**
   - Route công khai (`/cap-nhat`, `/epub`, `/cho-dich`, `/chinh-sach-bao-mat`, `/the-loai/:slug`, `/tac-gia/:author`, `/novel/:slug`, `/novel/:slug/read/:chapter`) phải có `<title>`, `meta[name=description]`, `<link rel=canonical>` duy nhất (không trùng thẻ gốc từ `index.html`).
   - Query lọc (như `/epub?genre=...&sort=...`) phải chuẩn hóa canonical về URL sạch (`/epub`).
   - Bản dịch phụ (`?ban=<code>` khác mặc định) phải có `noindex, follow` và canonical trỏ về bản mặc định.
   - Route cá nhân/quản trị (`/admin*`, `/login`, `/account`, `/library`, `/lich-su`, `/logs`, `/novel/:slug/epub-reader`) phải trả `<meta name="robots" content="noindex, nofollow" />`.
   - Route lạ / `/the-loai/<slug-sai>` phải trả HTTP **404** kèm `<meta name="robots" content="noindex, nofollow" />` + title 404 (chống Soft-404) nhưng giữ nguyên HTML SPA để `NotFoundPage` render mượt.
   - Kiểm tra chống XSS trong `<title>`, thuộc tính HTML (`escapeHtmlAttr`) và JSON-LD (`</script>` escape `\u003c`).
3. **Structured Data (JSON-LD) & Social Cards:**
   - `/`: `WebSite` + `SearchAction` (tĩnh trong `frontend/index.html`).
   - `/novel/:slug`: `Book` (có `author`, `genre`, `alternateName`, `bookFormat: EBook` nếu `has_epub=1`, `dateModified`, `aggregateRating` nếu có) + `BreadcrumbList`.
   - `/novel/:slug/read/:chapter`: `Article` (gắn `isPartOf` về `Book`) + `BreadcrumbList` 3 cấp (không lặp `Book`).
   - `/cap-nhat`, `/epub`, `/cho-dich`, `/the-loai/:slug`: `CollectionPage` + `BreadcrumbList`; `/tac-gia/:author`: `ProfilePage` + `Person` + `BreadcrumbList`.
   - Luôn có đầy đủ `og:image` + `twitter:card` + `twitter:title` + `twitter:description` + `twitter:image` (có fallback về `${origin}/og-banner.jpg` khi truyện thiếu bìa).
4. **Progressive SSR (`.hd-ssr`):**
   - Crawler tắt JS phải thấy `<article class="hd-ssr">` có `<h1>`, breadcrumb, mô tả và liên kết nội bộ (link tác giả `/tac-gia/...`, chương trước/mục lục/chương sau ở trang đọc); CSS `.js #root > .hd-ssr { display: none; }` ẩn ngay khi có JS.
5. **SPA Title & Analytics (`frontend/src/pages/`):**
   - Mọi trang public trong `frontend/src/App.jsx` phải gọi `useDocumentTitle(...)` để tab trình duyệt và `page_title` gửi GA4 khớp nội dung trang.
6. **Tốc độ & Cache (`wrangler.jsonc`, `frontend/public/_headers`, `withStaticCacheHeaders`):**
   - `/assets/*` cache `immutable` 1 năm; HTML/SPA fallback `no-cache`; ảnh bìa/OG có `Cache-Control` hợp lý; font đọc tải lười.

**Định dạng đầu ra `audit`:**
- Tóm tắt điểm mạnh hiện có (không bịa lỗi).
- Bảng vấn đề tìm thấy: `Mức độ (P0/P1/P2) | File/Route | Triệu chứng | Cách sửa cụ thể (kèm tác động D1)`.
- Đề xuất thứ tự vá theo lô nhỏ, có test Worker kèm theo.

---

## Chế độ 2: Striking Distance từ Google Search Console (`striking`)

Khi người dùng cung cấp file CSV xuất từ **Google Search Console → Hiệu suất (Performance → Queries / Pages)** (hoặc dán bảng số liệu):

1. Chạy công cụ chuẩn của repo (hỗ trợ cả cột CSV tiếng Anh lẫn tiếng Việt, UTF-8 BOM, dấu thập phân `,`/`.`):
   ```bash
   python3 tools/seo_gsc_striking.py \
     --queries /tmp/Queries.csv \
     --pages /tmp/Pages.csv \
     --novels-dir novels \
     --output /tmp/seo_striking_report.md
   ```
   (Thêm `--json` nếu cần xử lý tự động; không lưu file tạm vào repo.)
2. Rà 3 nhóm cơ hội cao nhất trong báo cáo xuất ra:
   - **Striking distance (vị trí 8–20, hiển thị cao):** Truyện/tác giả/thể loại chỉ cách trang 1 vài bậc.
   - **Hiển thị cao – CTR thấp (vị trí 1–8 nhưng CTR < 3%):** Tiêu đề/mô tả (`synopsis`) chưa hấp dẫn hoặc bị cắt cụt.
   - **Cannibalization (trùng trang nhận từ khóa):** Ví dụ trang chương (`/read/1`) tranh hạng với trang mục lục (`/novel/:slug`).
3. Đối chiếu với `novels/<slug>/novel.json` hoặc `src/index.js` để đề xuất sửa cụ thể:
   - Viết lại `synopsis` 140–160 ký tự đầu tiên rõ thể loại, tên nhân vật chính, điểm nhấn truyện (không nhồi nhét từ khóa thô).
   - Bổ sung internal link giữa trang tác giả, trang truyện cùng thể loại, và trang `/epub`.
   - Kiểm tra xem truyện có thiếu bìa, thiếu `author`/`genre` sạch hay không.

---

## Chế độ 3: Báo cáo SEO định kỳ (`report`)

Tổng hợp ngắn gọn bằng tiếng Việt theo mẫu:
1. **Hiện trạng kỹ thuật:** Các hạng mục đã đạt / còn tồn đọng từ lần audit gần nhất.
2. **Hiệu suất tìm kiếm (nếu có dữ liệu GSC/GA4):** Click, hiển thị, CTR trung bình, top truyện tăng/giảm mạnh.
3. **3 việc ưu tiên cao nhất cho đợt tiếp theo:** Nêu rõ công sức, file cần sửa, rủi ro D1/R2 và cách kiểm chứng sau deploy.
