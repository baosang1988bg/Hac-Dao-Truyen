# Kế hoạch Chi tiết SEO & Marketing 90 Ngày — Hắc Đạo Truyện (`hacdaotruyen.com`)

Ngày lập: 2026-12-09 · Phạm vi: Tăng trưởng tự nhiên (SEO + Organic Marketing + Product-Led Growth) · Ngân sách hạ tầng: **Cloudflare Free / siêu gọn**

> Tài liệu này kết nối nền tảng kỹ thuật đã hoàn thiện (**SEO Turbo GĐ 1–3** bản `59d39a76`, **GA4 Đợt 2 lọc bot `human_verified`**, **R2 Catalog Snapshot 28.500 truyện**, **Timeout toàn hệ thống**) thành kế hoạch triển khai SEO & Marketing thực chiến trong 90 ngày, **không đốt tiền quảng cáo** và **bảo vệ tuyệt đối hạn mức D1 (5 triệu `rows_read`/ngày)**.

---

## 1. Định vị sản phẩm & Lợi thế cạnh tranh (USP)

Thị trường web truyện chữ Việt Nam đông đối thủ nhưng đa số mắc 4 điểm đau lớn: **quảng cáo popup dày đặc**, **tải chậm/treo trên 4G**, **bản convert khó đọc/lỗi name**, và **không lưu tiến độ mượt trên điện thoại**. Hắc Đạo Truyện đánh thẳng vào các điểm đau này bằng 3 trụ nội dung + 5 USP công nghệ sẵn có:

### 3 Trụ nội dung để kéo traffic
1. **Truyện mạng Trung dịch mượt, cập nhật tự động 2 lần/ngày:**
   - Các bộ mũi nhọn đang chạy auto-check/dịch liên tục (*Sớm Đăng Lục Thế Giới Trò Chơi, Bắt Đầu Thông Gia Nữ Đế* 1.884+ chương; *Lãnh Chúa Cầu Sinh: Thiên Phú Hợp Thành* 1.554+ chương…) → tạo **nhịp quay lại hằng ngày (habit loop)** cho độc giả trung thành.
2. **Kho 28.500+ truyện EPUB & chữ (Catalog Snapshot R2):**
   - Độ phủ từ khóa đuôi dài (long-tail) khổng lồ theo tên truyện, tên tác giả (`/tac-gia/:author`) và 16 trang đích thể loại (`/the-loai/:slug`).
3. **Tủ sách Kinh điển & Sử Việt miễn phí (Public Domain — sạch bản quyền 100%):**
   - *Đại Việt Sử Ký Toàn Thư, Việt Nam Sử Lược, Việt Nam Phong Tục, Nam Hải Dị Nhân Liệt Truyện, Tam Quốc Diễn Nghĩa, Sử Ký Tư Mã Thiên, Chí Phèo, Bá Tước Monte Cristo, Tội Ác Và Trừng Phạt, Dracula…*
   - Đây là **mỏ vàng SEO bền vững (evergreen)** và nguồn làm video ngắn (TikTok/Shorts/Reels) cực an toàn để xây thương hiệu mà không lo gậy bản quyền.

### 5 USP công nghệ dùng làm thông điệp Marketing
1. **Đọc sạch — không popup rác, tốc độ Cloudflare Edge** (và tự xử lý timeout/thử lại mượt trên 4G yếu).
2. **Đọc EPUB 20–30 MB trong < 1 giây** (HTTP Range Streaming từng chương) + tải đọc offline (PWA cài như app).
3. **Sửa Name kiểu SangTacViet** ngay trong lúc đọc (tra chữ Hán/âm Hán Việt, đổi toàn bộ truyện, xuất/nhập gói name JSON, góp ý name cộng đồng).
4. **Trải nghiệm đọc sách cao cấp:** chế độ lật 2 trang kiểu sách giấy, nhiều bản dịch (`?ban=`), nghe truyện TTS khóa màn hình tự sang chương.
5. **Cộng đồng cùng chọn truyện dịch (`/cho-dich`):** độc giả đề xuất & bình chọn bộ truyện muốn hệ thống dịch tiếp.

---

## 2. Mục tiêu & KPI 90 Ngày (Đo bằng dữ liệu thật, không số ảo)

> **Quy tắc đo lường:** Mọi chỉ số người dùng trong GA4 (`G-V8FYCECLZ8`) **bắt buộc lọc `human_verified = yes`** và đối chiếu chéo với `real_read_verified` (khớp 1-1 bảng `novel_views_daily` trên D1).

| Nhóm | Chỉ số (KPI) | Mốc 30 ngày (Tháng 1) | Mốc 60 ngày (Tháng 2) | Mốc 90 ngày (Tháng 3) | Nguồn đo |
|---|---|---|---|---|---|
| **SEO Index** | URL hợp lệ được Google index | 5.000+ | 15.000+ | 25.000+ | GSC → Pages |
| **SEO Traffic** | Click tự nhiên / ngày (Google + Bing) | 150–300 | 600–1.200 | 1.500–3.000+ | GSC + Bing WMT |
| **SEO CTR** | CTR trung bình nhóm top 1–10 | ≥ 4% | ≥ 5.5% | ≥ 7% | GSC → Performance |
| **Độc giả thật** | `human_verified` users / tuần | 1.000+ | 3.500+ | 8.000+ | GA4 (`human_verified=yes`) |
| **Độ sâu đọc** | `real_read_verified` (lượt đọc thật) / ngày | 500+ | 2.000+ | 5.000+ | GA4 + `/api/rankings/views` |
| **Giữ chân** | Tỷ lệ `visitor_type = returning` | ≥ 25% | ≥ 35% | ≥ 42% | GA4 |
| **Chuyển đổi** | Tài khoản Google đăng ký mới + Vote `/cho-dich` | 150+ | 500+ | 1.200+ | GA4 `sign_up`, `novel_request_vote` |
| **Hạ tầng** | D1 `rows_read` / ngày (giới hạn 5M) | < 40% (< 2M) | < 55% (< 2.75M) | < 70% (< 3.5M) | `tools/budget_status.py` |

---

## 3. Trụ cột 1 — Kế hoạch SEO (Technical + On-Page + Vòng lặp Dữ liệu)

### Giai đoạn A: Kích hoạt & Khóa kỹ thuật (Tuần 1 — Làm ngay)

1. **Bật Sitemap Tác giả (`/sitemaps/authors-*.xml`) trên production:**
   - Hiện `catalog/manifest.json` trên R2 là bản ngày 08/12 (chưa có `total_authors`).
   - Chạy GitHub Actions **Build Catalog Snapshot (R2)** (`build_catalog.yml`) với `force = true` (yêu cầu repo đã cấu hình `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID`).
   - Kiểm tra lại `https://hacdaotruyen.com/sitemap.xml` phải thấy đủ 3 nhóm shard: `/sitemaps/static.xml`, `/sitemaps/novels-*.xml`, `/sitemaps/authors-*.xml`.
2. **Đăng ký & nộp Sitemap trên cả 2 công cụ tìm kiếm:**
   - **Google Search Console (GSC):** Submit `https://hacdaotruyen.com/sitemap.xml`. Dùng *URL Inspection (Live Test)* kiểm tra 5 mẫu đại diện: `/the-loai/tien-hiep`, `/tac-gia/<tác-giả-hot>`, `/novel/<slug-đang-dịch>`, `/epub`, và `/library` (phải xác nhận `noindex`).
   - **Bing Webmaster Tools** (có nút nhập thẳng từ GSC trong 1 phút): Tại Việt Nam, lưu lượng từ Edge + Cốc Cốc + trình duyệt mặc định Windows dùng chỉ mục Bing rất lớn, cạnh tranh thấp hơn Google nhiều.
3. **Khóa cấu hình GA4 Admin (theo `plans/KE_HOACH_GA4_DATA_QUALITY_2026-12-07.md` mục 4):**
   - Tạo Custom Dimensions (`human_verified`, `visitor_type`, `viewport_bucket`, `page_type`, `referrer_host`, `exit_bucket`…) và đánh dấu Key Events (`real_read_verified`, `chapter_complete`, `sign_up`, `novel_request_vote`).
   - Chuyển bộ lọc *Internal Traffic* từ *Testing* → *Active*.
4. **Kiểm tra Social Cards & Rich Results:**
   - Test 1 truyện có bìa + 1 truyện thiếu bìa (fallback `og-banner.jpg`) qua Google Rich Results Test và Facebook Sharing Debugger / Zalo preview để đảm bảo khi share link lên nhóm không bị vỡ ảnh hoặc thiếu mô tả.

### Giai đoạn B: Chuẩn hóa On-Page cho Top 50–100 Truyện & Cụm Từ Khóa (Tuần 2–4)

Không sửa dàn trải 28.500 truyện (tốn D1 write và không cần thiết). Tập trung **80/20** vào **3 nhóm trang sinh traffic cao nhất**:

1. **Top 20 truyện đang dịch + truyện hot nhiều lượt đọc nhất:**
   - Viết lại **140–160 ký tự đầu** của `synopsis` theo công thức: `[Tên truyện] – [Thể loại chính] của [Tác giả]: [Điểm hấp dẫn/bối cảnh nhân vật chính]… Đọc bản dịch mượt, không quảng cáo tại Hắc Đạo Truyện.`
   - Rà sửa trường `genre` bị mã tiếng Anh/nhiễu (vd `cultivation` ở *Lãnh Chúa Cầu Sinh* → `Tu Tiên, Huyền Huyễn`) để truyện xuất hiện đúng trong trang đích `/the-loai/tu-tien`.
   - Đảm bảo 100% có ảnh bìa chất lượng tốt, tên tiếng Việt chuẩn (`title` luôn tiếng Việt, `original_title` chỉ giữ chữ Hán để Google khớp cả người tìm tên Trung lẫn tên Việt).
2. **Top 30 tác phẩm Kinh điển & Sử Việt (Public Domain):**
   - Tối ưu `synopsis` nhắm thẳng từ khóa tìm kiếm học sinh/sinh viên/người đọc sách (*"đọc Đại Việt Sử Ký Toàn Thư online"*, *"Tam Quốc Diễn Nghĩa bản dịch Phan Kế Bính full"*, *"tải EPUB Bá Tước Monte Cristo"*).
   - Đây là nhóm có **tỷ lệ index nhanh, bounce thấp, hầu như không bị đối thủ spam backlink bẩn tranh top**.
3. **16 Trang đích Thể loại (`/the-loai/:slug`) & Trang Tác giả (`/tac-gia/:author`):**
   - Bảo đảm trang chủ, footer và thanh lọc thể loại dẫn liên kết `<a>` trực tiếp sang `/the-loai/:slug` (thay vì chỉ lọc query `?genre=`) để truyền PageRank nội bộ mạnh nhất mà **0 lượt đọc D1**.
   - Mỗi trang truyện và chương đọc đều đã có link `/tac-gia/...` và chương trước/sau trong `.hd-ssr` → theo dõi tỉ lệ crawl trong GSC *Crawl Stats*.

### Giai đoạn C: Vòng lặp Tối ưu SEO theo Dữ liệu thật (Tháng 2–3, mỗi 14 ngày)

Vận hành đúng quy trình **SEO Turbo Free Mode** đã cài sẵn (`.agents/skills/seo-turbo-hacdao/SKILL.md`):

1. Xuất `Queries.csv` + `Pages.csv` từ GSC (28 ngày gần nhất).
2. Chạy lệnh phân tích:
   ```bash
   python3 tools/seo_gsc_striking.py \
     --queries /tmp/Queries.csv \
     --pages /tmp/Pages.csv \
     --novels-dir novels \
     --output /tmp/seo_striking_report.md
   ```
3. Xử lý đúng 3 rổ cơ hội mỗi kỳ (mỗi kỳ chọn 10–15 truyện điểm cao nhất):
   - **Rổ 1 — Striking Distance (Top 8–20, hiển thị cao):** Chỉnh `synopsis`, chuẩn hóa tag/thể loại, kéo thêm liên kết nội bộ từ trang chủ / kệ biên tập (`buildCuratedShelves`) và share 1 bài review cộng đồng để tăng tín hiệu người dùng thật.
   - **Rổ 2 — Hiển thị cao, CTR thấp (Top 1–8 nhưng CTR < 3%):** Kiểm tra `<title>` và `meta description` bị cắt cụt hoặc quá chung chung; viết lại hook rõ số chương / tình trạng (Full/Đang dịch) / có EPUB.
   - **Rổ 3 — Cannibalization (`/read/N` tranh hạng `/novel/:slug`):** Kiểm tra xem trang chương đầu có lấy mất từ khóa tên truyện không; củng cố nội dung tóm tắt + thẻ mục lục trên `/novel/:slug`.
4. **Nâng cấp Technical SEO Đợt 4 (chỉ làm khi có số liệu tháng 2 xác nhận cần):**
   - Đánh giá **Core Web Vitals** (LCP, INP, CLS) trên mobile thật bằng PageSpeed Insights cho `/`, `/novel/:slug`, `/novel/:slug/read/1`, `/the-loai/tien-hiep`.
   - Bổ sung đoạn mô tả ngắn động theo số lượng truyện & tác giả nổi bật trong `.hd-ssr` của `/tac-gia/:author` (đọc từ R2 Catalog, **0 D1 reads**) nếu thấy Google index chậm trang tác giả.

---

## 4. Trụ cột 2 — Kế hoạch Marketing & Kéo Độc Giả (Chi phí 0đ / Tinh gọn)

### Nguyên tắc cốt lõi
- **Không chạy quảng cáo trả tiền (FB/Google Ads)** ở giai đoạn web đọc miễn phí (chi phí thu user cao hơn doanh thu).
- Tập trung vào **3 cỗ máy tăng trưởng tự nhiên**: **(1) Kênh thông báo chương mới & Cộng đồng**, **(2) Video ngắn (TikTok/Reels/Shorts)**, và **(3) Vòng lặp lan truyền ngay trong sản phẩm (PLG)**.

### Kênh 1: Cộng đồng Đọc Truyện & Kênh Thông Báo Chương Mới (Kéo độc giả trung thành)

| Kênh | Vai trò | Tần suất | Nội dung cụ thể |
|---|---|---|---|
| **Kênh Telegram / Discord / Fanpage "Hắc Đạo Truyện"** | Kho giữ chân & báo chương mới tự động | Hằng ngày (tự động khi có chương mới) | Tin ngắn gọn: tên truyện, số chương mới dịch + 1 câu trích dẫn gây tò mò + link đọc trực tiếp. *(Có thể nối webhook nhẹ từ `auto_translate_novels.yml` khi có chương mới.)* |
| **Facebook Groups review truyện (Tiên Hiệp, Hệ Thống, Huyền Huyễn, Mạt Thế, Sách Hay)** | Kéo độc giả mới có nhu cầu đọc sẵn | 3–4 bài / tuần | **Tuyệt đối không spam link trần.** Đăng bài review 6–8 dòng có tâm (cảnh giới, điểm sướng, hợp gu ai, cảnh báo hố), đính kèm ảnh chụp giao diện đọc sạch 2 trang + comment dẫn nguồn/link UTM. |
| **Chiến dịch "Vote Truyện Muốn Dịch" (`/cho-dich`)** | Kéo user đăng nhập + tạo nội dung cộng đồng | 1 đợt / tuần (Chủ nhật) | Đăng bài hỏi: *"Tuần này các đạo hữu đang đói bộ convert nào khó đọc nhất? Vào `/cho-dich` đề xuất & vote — bộ top 1 mình cho chạy dịch mượt luôn!"* → Chuyển đổi trực tiếp thành `sign_up` + `novel_request_vote`. |
| **Threads / Reddit VN** | Thảo luận văn học, sách kinh điển, công nghệ đọc sách | 2–3 bài / tuần | Chia sẻ góc độ công nghệ/trải nghiệm (tự xây web đọc sách không quảng cáo, stream EPUB 30 MB dưới 1 giây, tủ sách sử Việt miễn phí). Rất hợp gu người dùng Reddit/Threads, dễ kéo backlink và lượt cài PWA. |

### Kênh 2: Video ngắn (TikTok / YouTube Shorts / Facebook Reels — 3–5 video/tuần)

Tận dụng chính kho nội dung đã dịch để sản xuất nhanh **3 format lặp lại được (30–60 giây)**:

1. **Format 1 — "Trích đoạn gây nghiện" (Truyện mạng đang dịch):**
   - Lấy 1 đoạn cao trào (đánh mặt, đột phá cảnh giới, mở rương thiên phú trong *Sớm Đăng Lục* hoặc *Lãnh Chúa Cầu Sinh*) → đọc giọng AI rõ ràng + nền tối tối giản chạy chữ kiểu reader.
   - CTA cuối video: *"Đọc tiếp miễn phí không pop-up — tìm **Hắc Đạo Truyện** trên Google"* (tăng lượng **Branded Search** giúp Google nâng uy tín toàn domain!).
2. **Format 2 — "So sánh trải nghiệm đọc" (Demo tính năng thật — 15–25 giây):**
   - Quay màn hình điện thoại thật:
     - Clip A: *Mở file EPUB 25 MB chỉ mất 1 giây, đọc lật trang như sách thật.*
     - Clip B: *Gặp tên nhân vật dịch lỗi? Bôi đen → bấm Sửa Name → đổi sạch cả 1.500 chương trong 1 chạm.*
     - Clip C: *Tắt màn hình điện thoại vẫn nghe TTS đọc tự nhảy chương trước khi ngủ.*
3. **Format 3 — "Sử Việt & Kinh điển 60 giây" (Tệp rộng, sạch bản quyền 100%):**
   - Tóm tắt 1 giai thoại hay trong *Nam Hải Dị Nhân*, *Đại Việt Sử Ký Toàn Thư*, *Việt Nam Phong Tục*, *Tam Quốc*… → CTA đọc trọn bộ miễn phí kèm bản EPUB tại Hắc Đạo Truyện.

### Kênh 3: Product-Led Growth (Tăng trưởng & Giữ chân ngay trên Web)

Tận dụng những thứ đã có và bổ sung 3 điểm chạm nhỏ có sức lan tỏa cao (lập backlog riêng sau khi đo tháng 1):

1. **Đang có sẵn — cần đẩy mạnh:**
   - **Tự gắn nguồn khi Copy** (`copyAttribution.js`): độc giả copy trích đoạn hay đi bàn luận sẽ tự mang theo tên truyện + Hắc Đạo Truyện.
   - **Google One Tap + Đồng bộ lịch sử theo đoạn văn:** giảm tối đa rào cản đăng nhập trên mobile.
   - **Timeout & nút Thử lại toàn hệ thống (vừa hoàn thiện):** giảm tỷ lệ thoát sớm (`chapter_exit: bounce_under_5s`) khi độc giả đọc trên 4G/Wi-Fi yếu.
2. **Backlog PLG nhỏ cho Tháng 2–3 (0 D1 reads, làm thuần phía client):**
   - **Nút "Chia sẻ trích đoạn (Quote Card ảnh)"** ngay trên menu bôi đen chữ trong Reader: xuất ảnh đẹp (nền giấy/tối + tên truyện + logo `hacdaotruyen.com`) để độc giả đăng Story/FB/TikTok.
   - **Banner mời cài PWA thông minh:** chỉ hiện sau khi độc giả đã đạt `chapter_complete` ≥ 3 chương (đúng thời điểm yêu thích nhất, không làm phiền khách mới).
   - **Nút chia sẻ Bộ Name cộng đồng:** khuyến khích độc giả chia sẻ file `.json` quy tắc sửa name cho các bộ truyện dài.

### Kênh 4: Tín hiệu Thương hiệu & An toàn Pháp lý

- **Đồng nhất nhận diện trên mọi nền tảng:** Tên hiển thị thống nhất `Hắc Đạo Truyện`, bio trỏ về `https://hacdaotruyen.com`, dùng chung logo & ảnh OG (`og-banner.jpg`).
- **Quy chuẩn gắn UTM cho mọi bài đăng MKT** để GA4 tách rõ kênh nào mang lại **độc giả đọc thật (`real_read_verified`)**:
  - Facebook Group: `?utm_source=facebook&utm_medium=group&utm_campaign=review_<slug>`
  - Fanpage / Telegram báo chương: `?utm_source=telegram&utm_medium=channel&utm_campaign=new_chapter`
  - TikTok / Shorts / Reels: `?utm_source=tiktok&utm_medium=short_video&utm_campaign=<format>`
  - *(Lưu ý SEO: Worker đã chuẩn hóa canonical sạch bỏ query UTM, nên gắn UTM tuyệt đối không gây trùng lặp URL trên Google.)*
- **An toàn pháp lý & bảo vệ domain:**
  - Tuyệt đối **không mua backlink rác / trao đổi link bẩn**.
  - Duy trì quy trình `/api/config` (`contact_email`) + công cụ `takedown` đã có sẵn để xử lý nhanh yêu cầu bản quyền nếu phát sinh, giữ độ sạch cho domain.

---

## 5. Lộ trình thực thi 12 tuần (4–6 giờ/tuần cho 1 người)

| Giai đoạn | Việc cụ thể | Kết quả bàn giao (Definition of Done) |
|---|---|---|
| **Tuần 1 (Nền tảng)** | 1. Merge & deploy nhánh `dev` (Timeout) lên `prod`.<br>2. Chạy `build_catalog.yml` (`force=true`) bật `/sitemaps/authors-*.xml`.<br>3. Submit sitemap lên GSC + Bing WMT.<br>4. Cấu hình Custom Dimensions & Key Events trong GA4 Admin.<br>5. Lập 3 kênh social chính (Fanpage/Telegram báo chương + TikTok/Shorts). | Sitemap 3 nhóm xanh trên GSC & Bing; GA4 tách sạch `human_verified=yes`; kênh báo chương sẵn sàng. |
| **Tuần 2–4 (On-Page + Seed nội dung)** | 1. Tối ưu `synopsis` + `genre` + bìa cho Top 20 truyện đang dịch/hot + Top 30 sách Public Domain.<br>2. Đăng đều 3 bài review group + 3 video ngắn/tuần.<br>3. Mở chiến dịch vote đầu tiên trên `/cho-dich`. | Top 50 truyện mũi nhọn chuẩn SEO; có 10–15 video đầu tiên; đo được kênh nào có `real_read_verified`/user cao nhất. |
| **Tuần 5–8 (Vòng lặp GSC #1 & #2)** | 1. Xuất CSV GSC ngày thứ 30 & 45 → chạy `tools/seo_gsc_striking.py`.<br>2. Tối ưu 20–30 từ khóa Striking Distance (Top 8–20) & sửa CTR thấp.<br>3. Nhân đôi sản lượng format video/kênh có tỷ lệ quay lại cao nhất, cắt kênh kém hiệu quả.<br>4. Kiểm tra `tools/budget_status.py` (D1/R2) khi traffic tăng. | Click tự nhiên tăng rõ rệt; D1 `rows_read` giữ an toàn < 55%. |
| **Tuần 9–12 (Mở rộng & Giữ chân)** | 1. Vòng lặp GSC #3 & #4.<br>2. Triển khai tính năng PLG có ROI cao nhất (Quote Card chia sẻ trích đoạn / lời mời cài PWA sau 3 chương).<br>3. Đánh giá Core Web Vitals mobile + tổng kết KPI 90 ngày để lập kế hoạch quý sau. | Đạt mốc 1.500–3.000 click tự nhiên/ngày, tỷ lệ khách quay lại ≥ 35–42%, cộng đồng tự vận hành ổn định. |

### Nhịp vận hành hằng tuần (khuyến nghị)
- **Thứ 2 (30 phút):** Xem GA4 (`human_verified=yes`, `real_read_verified`, top nguồn `referrer_host`) + `python tools/budget_status.py`.
- **Thứ 3 & Thứ 5 (1,5 giờ/buổi):** Làm & đăng 2 video ngắn + 1–2 bài review chất lượng có gắn UTM.
- **Thứ 7 / Chủ nhật (1,5 giờ):** Chạy chiến dịch vote `/cho-dich`, trả lời bình luận/góp ý name của độc giả; mỗi 2 tuần chạy 1 lượt `tools/seo_gsc_striking.py` để sửa metadata nhóm truyện tiềm năng.

---

## 6. Rủi ro cần theo dõi & Cách phòng ngừa

1. **Traffic tăng làm chạm trần D1 Free (5M `rows_read`/ngày):**
   - Mọi link chia sẻ MKT chỉ trỏ vào route đã có Edge Cache / R2 (`/novel/:slug`, `/the-loai/:slug`, `/tac-gia/:author`, `/epub`, `/cap-nhat`).
   - Kiểm tra `python tools/budget_status.py` mỗi tuần; nếu thấy tăng bất thường kiểm tra ngay hit-rate `X-Worker-Cache`.
2. **Thiếu `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` trên GitHub Secrets:**
   - Khiến `build_catalog.yml` bị bỏ qua (manifest không cập nhật `total_authors` và truyện mới không lên `/epub` + sitemap R2). Cần kiểm tra & bổ sung sớm trong tuần 1.
3. **Spam link quá đà trên Facebook Groups:**
   - Gây phản cảm hoặc bị khóa domain trên Facebook. Luôn ưu tiên giá trị bài review, dùng **Branded Search** (*"tìm Hắc Đạo Truyện trên Google"*) xen kẽ link trực tiếp — vừa an toàn nick/domain vừa tăng điểm thương hiệu cho Google SEO.
