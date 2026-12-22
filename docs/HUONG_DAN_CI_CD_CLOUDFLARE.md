# Hướng dẫn bật CI/CD tự động lên Cloudflare (Deploy & Catalog Snapshot)

Repo đã cấu hình sẵn 2 workflow tự động:
- `.github/workflows/deploy_prod.yml`: tự động kiểm tra, build frontend và chạy `wrangler deploy` mỗi khi `CI` xanh trên nhánh `prod` (chỉ deploy khi thay đổi `src/`, `frontend/`, `wrangler.jsonc`, `package*.json`).
- `.github/workflows/build_catalog.yml`: tự động làm mới R2 Catalog Snapshot (`/epub`, `/the-loai/*`, Sitemap) sau mỗi đợt cập nhật truyện và định kỳ ~02:41 giờ VN.

## Bước 1: Tạo Cloudflare API Token (1 lần duy nhất)
1. Vào **Cloudflare Dashboard** → biểu tượng tài khoản góc phải trên → **My Profile** → **API Tokens** → **Create Token**.
2. Chọn **Create Custom Token**, đặt tên `hacdaotruyen-github-ci`, cấp đúng 3 quyền tối thiểu:
   - `Account` → **D1** → `Edit`
   - `Account` → **Workers R2 Storage** → `Edit`
   - `Account` → **Workers Scripts** → `Edit`
3. Ở mục **Account Resources**, chọn đúng tài khoản Cloudflare chứa `hacdaotruyen.com`.
4. Bấm **Continue to summary** → **Create Token** và copy giá trị token.
5. Lấy **Account ID** trên trang tổng quan Cloudflare Dashboard (cột phải → *Account ID* — cũng chính là chuỗi hex trên URL `dash.cloudflare.com/<ACCOUNT_ID>/...`).

## Bước 2: Gắn 2 Secret vào GitHub Repository
1. Mở repo GitHub → **Settings** → **Secrets and variables** → **Actions** → tab **Secrets**.
2. Tạo 2 Repository Secrets:
   - `CLOUDFLARE_API_TOKEN` = token vừa tạo ở Bước 1
   - `CLOUDFLARE_ACCOUNT_ID` = Account ID Cloudflare
3. Kiểm tra tab **Variables**: đảm bảo đã có `ALLOW_CLOUD_WRITES = true`.

## Bước 3: Kiểm thử an toàn (Dry-run)
1. Vào tab **Actions** → chọn **Deploy Production (Cloudflare Workers)** → **Run workflow**.
2. Chọn nhánh **`prod`**, bật **`dry_run = true`** → bấm **Run workflow**.
3. Khi thấy job xanh ở bước `Quality Gate` và bỏ qua `wrangler deploy`, tức là secret và quyền đã sẵn sàng. Từ lần sau, bạn chỉ cần mở PR `dev` → `prod` và bấm **Merge** là web tự động cập nhật.

## Bước 4 (Tuỳ chọn): Bật Cloudflare Email Sending cho `/phan-hoi` & Healthcheck
1. Trên Cloudflare Dashboard → **Compute → Email Service → Email Sending**.
2. Chọn **Onboard Domain** → **`hacdaotruyen.com`** → **Add records and onboard** (Cloudflare tự thêm DNS SPF/DKIM).
3. Sau khi trạng thái domain chuyển sang **Verified / Enabled**, cả form `/phan-hoi` lẫn workflow cảnh báo sức khoẻ mỗi sáng (`site_healthcheck.yml`) sẽ gửi thư trực tiếp tới `lienhe@hacdaotruyen.com`.
