# Checklist Bấm Tay 10 Phút (Không Cần Biết SEO) — Hắc Đạo Truyện

> Toàn bộ phần code SEO, Timeout, chuẩn hóa 81 bộ truyện và Web Local theo dõi tiến trình mình đã làm xong trên nhánh `dev`.
> Bạn **không cần hiểu kỹ thuật SEO** — chỉ cần làm đúng **4 bước bấm nút** dưới đây bằng tài khoản cá nhân của bạn (làm **1 lần duy nhất**, tổng ~10 phút). Sau đó cứ 2 tuần 1 lần xuất 2 file CSV gửi cho mình, mình tự tối ưu tiếp cho bạn!

---

## Việc 1 — Đưa bản mới lên live & bật Sitemap Tác giả *(2 phút)*

1. Mở repo trên GitHub (`baosang1988bg/Hac-Dao-Truyen`).
2. Tạo Pull Request merge **`dev` → `prod`** (hoặc chạy ở terminal: `git checkout prod && git pull && git merge dev && git push origin prod`).
   - GitHub Actions (`CI` → `Deploy Production`) sẽ tự deploy bản Timeout + 16 link thể loại Footer lên `hacdaotruyen.com`.
3. Vào tab **Actions** trên GitHub → cột bên trái chọn **`Build Catalog Snapshot (R2)`** → bấm nút **`Run workflow`** (bên phải) → tích chọn **`force: true`** → bấm **`Run workflow`**.
   - *(Nếu workflow báo thiếu `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`: vào **Settings → Secrets and variables → Actions → New repository secret** thêm 2 secret này từ Cloudflare Dashboard.)*
4. **Kiểm tra xong việc 1:** Mở `python3 -m tools.progress_hub` → bấm **"Kiểm tra Live SEO"** → thấy `authors >= 1` là xong!

---

## Việc 2 — Báo Google biết Sitemap mới *(1 phút)*

1. Mở **Google Search Console**: `https://search.google.com/search-console` (chọn tài sản `hacdaotruyen.com`).
2. Cột bên trái chọn **Sơ đồ trang web** (*Sitemaps*).
3. Ở ô **"Thêm sơ đồ trang web mới"** (*Add a new sitemap*), dán đúng chữ này:
   ```text
   sitemap.xml
   ```
4. Bấm **Gửi** (*Submit*). Thấy dòng trạng thái màu xanh **Thành công** (*Success*) là xong!
5. *(Tùy chọn, 30 giây)* Dán `https://hacdaotruyen.com/the-loai/tien-hiep` vào ô tìm kiếm trên cùng của GSC → bấm **Kiểm tra URL trực tiếp** (*Test Live URL*) → bấm **Yêu cầu lập chỉ mục** (*Request Indexing*).

---

## Việc 3 — Bật Bing Webmaster Tools để ăn thêm traffic Edge/Cốc Cốc *(1 phút)*

1. Mở `https://www.bing.com/webmasters`.
2. Đăng nhập bằng **đúng tài khoản Google** đang dùng GSC.
3. Chọn nút **"Import your sites from Google Search Console"** → chọn `hacdaotruyen.com` → bấm **Import**.
   - Bing tự lấy luôn `sitemap.xml`, bạn không phải gõ thêm gì!

---

## Việc 4 — Khóa bộ lọc "Người thật" trong Google Analytics 4 *(4 phút)*

1. Mở `https://analytics.google.com` → chọn tài sản **Hắc Đạo Truyện** (`G-V8FYCECLZ8`).
2. Bấm bánh răng **Quản trị** (*Admin*) góc dưới trái → chọn **Hiển thị dữ liệu** (*Data display*) → **Định nghĩa tùy chỉnh** (*Custom definitions*).
3. Bấm **Tạo thứ nguyên tùy chỉnh** (*Create custom dimension*) và thêm đúng **3 dòng quan trọng nhất** này:
   - Dòng 1: Tên = `Human Verified` · Phạm vi (*Scope*) = **Người dùng (User)** · Thuộc tính (*User property*) = `human_verified` → **Lưu**.
   - Dòng 2: Tên = `Visitor Type` · Phạm vi (*Scope*) = **Người dùng (User)** · Thuộc tính (*User property*) = `visitor_type` → **Lưu**.
   - Dòng 3: Tên = `Page Type` · Phạm vi (*Scope*) = **Sự kiện (Event)** · Tham số (*Event parameter*) = `page_type` → **Lưu**.
4. Vẫn trong **Admin → Data display → Sự kiện (Events)**: bật công tắc **Đánh dấu là sự kiện chính (Mark as key event)** cho:
   - `real_read_verified`
   - `chapter_complete`
   - `sign_up`
   - `novel_request_vote`

---

## Việc định kỳ duy nhất của bạn *(Mỗi 2 tuần — mất 1 phút)*

1. Vào **Google Search Console → Hiệu suất (Performance)** → bấm nút **Xuất (Export)** góc trên phải → chọn **Tải xuống CSV (Download CSV)**.
2. Giải nén lấy 2 file `Queries.csv` và `Pages.csv`.
3. Bạn gửi 2 file đó vào chat cho mình *(hoặc kéo thả vào Tab 3 của `python3 -m tools.progress_hub`)* — **mình sẽ tự đọc dữ liệu, chỉ rõ từ khóa nào sắp lên Top 10, tự sửa lại `synopsis`/metadata/code và báo cáo lại cho bạn!**
