# Kế hoạch & Báo cáo: Đánh giá User thật, Lọc nhiễu & Nâng cấp Event GA4 (Đợt 2)

Ngày: 2026-12-07 · Nhánh: `feature/ga4-data-quality-events` · Người thực hiện: antigravity@mac · **Không chạm production**

> Tài liệu này nối tiếp và mở rộng [BAO_CAO_GA4_EVENTS_2026-11-17.md](./BAO_CAO_GA4_EVENTS_2026-11-17.md) (đợt 1, GA4 Measurement ID `G-V8FYCECLZ8`).

---

## 1. Chẩn đoán: Số user GA4 hiện tại có thật không?

Khi rà soát mã nguồn GA4 đợt 1 cùng hạ tầng kiểm thử trên repo, phát hiện **3 nguồn nhiễu** khiến số liệu user trong GA4 hiện tại rất dễ bị trộn giữa **độc giả thật** và **user ảo**:

1. **Test Playwright & môi trường local/preview đang bắn thẳng vào `G-V8FYCECLZ8`**:
   - `frontend/.env.production` đóng gói `VITE_GA4_MEASUREMENT_ID=G-V8FYCECLZ8` trực tiếp vào `frontend/dist`.
   - `frontend/src/utils/analytics.js` (bản đợt 1) không kiểm tra hostname (`127.0.0.1`, `localhost`, `*.workers.dev`) và không kiểm tra `navigator.webdriver`.
   - Bài test `tests/browser/e2e_lazibook_learnings.py` khởi chạy `npx wrangler dev --local` (phục vụ `frontend/dist`) và mở 5 browser context mới mà chưa chặn `googletagmanager.com` → mỗi context sinh cookie `_ga` mới = **1 New User ảo trên GA4**.
2. **Bot / Headless scraper chạy JavaScript**:
   - Chưa lọc ở client các tín hiệu `navigator.webdriver === true`, `HeadlessChrome`, `Playwright`, `Puppeteer`, `Googlebot`, `GPTBot`, `Lighthouse`… Nhiều scraper giả User-Agent trình duyệt thường vẫn lọt qua danh sách lọc bot mặc định của GA4, xuất hiện là user có `Engagement time = 0s` và chỉ 1 `page_view`.
3. **Traffic tự kiểm tra của quản trị viên**:
   - `analytics.js` vẫn gửi event khi có `localStorage.authToken` (chỉ gắn thêm `traffic_type: internal`). Nếu trong **GA4 Admin → Data Filters** bộ lọc *Internal Traffic* vẫn ở trạng thái mặc định *Testing* (chưa chuyển sang *Active*), hoặc admin truy cập từ điện thoại/tab ẩn danh không đăng nhập `/admin`, các lượt đó vẫn tính là user bình thường.

### Cách kiểm chứng NGAY dữ liệu hiện có trong GA4 (không cần đợi deploy)

1. **Hostname** (*Reports → Tech → Tech details* hoặc *Explore*): kiểm tra xem có xuất hiện `127.0.0.1`, `localhost`, `nguyenbaosang1998.workers.dev` không. Nếu có → phần đó chắc chắn là traffic dev/test.
2. **Country / Language / Screen resolution**: độc giả thật chủ yếu ở Việt Nam (`vi` / `vi-vn`), tỷ lệ mobile cao. Cụm datacenter nước ngoài (Mỹ, Singapore, Đức), `en-us`, hoặc đúng viewport test (`1280x820`, `1320x840`) → dấu hiệu bot/E2E.
3. **Event hành vi sâu** (*Reports → Engagement → Events*): nếu có `chapter_progress`, `chapter_complete`, `select_content`, `search`, `reader_setting_change`, `novel_follow`, `comment_post` → **chắc chắn là người đọc thật**. Nếu chỉ có `page_view` / `session_start` với 0–2s → bot hoặc bounce tức thì.
4. **Đối chiếu chéo với backend D1**: so sánh với `/api/rankings/views?period=day` (hoặc `week`) — bảng `novel_views_daily` đòi hỏi token HMAC từ `/read-start` + tab hiển thị đủ thời gian + cuộn ≥ 80%, rất khó làm giả.

---

## 2. Kiến trúc lọc nhiễu 2 lớp (đã triển khai)

### Lớp 1 — Client-side Guardrails (`frontend/src/utils/analytics.js`)
- **Hostname allowlist (`isAllowedHost`)**: chỉ cho phép khởi tạo GA4 trên `hacdaotruyen.com` và `www.hacdaotruyen.com` (có thể ghi đè qua biến build `VITE_GA4_ALLOWED_HOSTS` nếu thêm domain phụ). Chặn mặc định `localhost`, `127.0.0.1`, `[::1]`, `*.workers.dev`.
- **Lọc trình duyệt tự động & bot (`isAutomatedClient`)**: chặn `navigator.webdriver === true` và các User-Agent automation/crawler/monitor phổ biến (`HeadlessChrome`, `Playwright`, `Puppeteer`, `Selenium`, `Googlebot`, `Bingbot`, `AhrefsBot`, `GPTBot`, `ClaudeBot`, `Lighthouse`, `UptimeRobot`, `curl/`, `python-requests`…).
- **Cơ chế Debug có chủ đích**: khi thêm `?ga_debug=1` lên URL, hệ thống bỏ qua kiểm tra host và automation để developer vẫn test được **GA4 DebugView** ở local; tuy nhiên tín hiệu quyền riêng tư (**DNT / GPC / Opt-out**) luôn được tôn trọng tuyệt đối ngay cả khi bật `?ga_debug=1`.

### Lớp 2 — Chặn mạng ngoài ở tầng Playwright (`tests/browser/e2e_lazibook_learnings.py`)
- Mọi browser context trong `e2e_lazibook_learnings.py` đi qua `open_context()` và chủ động `route.abort()` đối với `googletagmanager`, `google-analytics`, `fonts.g` (đồng nhất với `e2e_engagement.py` và `e2e_web_research.py`).

---

## 3. Tracking Plan v2 — Các event & thuộc tính mới (đợt 2)

> Toàn bộ event đợt 1 (~25 event trong `BAO_CAO_GA4_EVENTS_2026-11-17.md`) vẫn giữ nguyên. Dưới đây là phần bổ sung và nâng cấp của đợt 2:

### A. Nhóm Đánh giá "User thật" & Đối chiếu Data

| Event | Khi nào bắn | Nơi gắn | Tham số chính | Câu hỏi đánh giá data trả lời được |
|---|---|---|---|---|
| `human_verified` | Tối đa **1 lần/phiên** (`sessionStorage`), chỉ khi có tương tác vật lý tin cậy (`event.isTrusted`) gồm `pointer`/`touch`/`key`/`scroll ≥ 120px` **VÀ** tab hiển thị ≥ 3s | `analytics.js`, `App.jsx` | `trigger`, `time_to_engage_sec`, `entry_page_type`, `viewport_bucket`, `is_returning`, `has_history` | Tỷ lệ **người thật / tổng user** là bao nhiêu; nguồn nào kéo về bot vs người thật |
| `session_engaged_milestone` | Khi tổng thời gian tab hiển thị trong phiên chạm mốc `15s`, `60s`, `180s`, `600s` (mỗi mốc 1 lần/phiên, tạm dừng khi ẩn tab) | `analytics.js`, `App.jsx` | `engaged_sec`, `page_type`, `pages_viewed`, `human_verified` | Độ sâu ở lại thực sự theo phiên; phân tách rõ bounce/bot khỏi độc giả đọc lâu |
| `real_read_verified` ★ | Ngay lúc `useRealReadTracking` xác nhận đủ điều kiện đọc thật (token HMAC + thời gian hiển thị + cuộn ≥ 80%) và gửi `POST /api/novels/:slug/view` | `useRealReadTracking.js`, `Reader.jsx`, `EpubReader.jsx` | `novel_slug`, `chapter_number`, `source` (`reader`/`epub`) | **Đối chiếu 1-1** giữa số liệu GA4 và bảng `novel_views_daily` trên D1 |
| `chapter_exit` | Khi rời trang đọc chương mà **chưa** đạt `chapter_complete` | `Reader.jsx` | `novel_slug`, `chapter_number`, `max_percent`, `read_time_sec`, `exit_bucket` (`bounce_under_5s`/`early_exit`/`fast_skim`/`partial_read`), `read_mode` | Tách rõ thoát ngay <5s (click nhầm/lỗi tải/bot), lướt nhanh hay bỏ dở giữa chừng |
| `page_not_found` | Khi render `NotFoundPage` (404) | `NotFoundPage.jsx` | `attempted_path`, `is_suspicious_probe` (`yes`/`no`) | Tách bot dò lỗ hổng (`/wp-admin`, `.env`, `.php`) khỏi link hỏng mà người dùng thật gặp |
| `not_found_search` | Khi người dùng gõ tìm truyện ngay trên trang 404 | `NotFoundPage.jsx` | `search_term` | Mức độ cứu lại phiên từ trang 404 |

### B. Nhóm Nâng cấp & Hành vi Sản phẩm mới (sau 17/11/2026)

| Event | Khi nào bắn | Nơi gắn | Tham số chính | Mục đích |
|---|---|---|---|---|
| `page_view` (nâng cấp) | Mỗi khi đổi route SPA | `analytics.js`, `App.jsx` | + `novel_slug`, `is_landing`, `referrer_host` (chỉ hostname ngoài, không PII); bổ sung `page_type`: `history`, `author`, `waiting_queue`, `privacy` | Đo chính xác trang đích, nguồn giới thiệu và không còn gộp 4 trang mới vào `other` |
| `sign_up` vs `login` (Google) | Đăng nhập Google thành công (`POST /api/user/google-login` trả thêm `created: true/false`) | `src/index.js`, `authApi.js` | `method: 'google'` | Khép giới hạn đợt 1: tách đúng tài khoản tạo mới bằng Google (`sign_up`) vs đăng nhập lại (`login`) |
| `toc_open` | Mở ngăn mục lục chương trong Reader | `Reader.jsx` | `novel_slug` | Đo tần suất nhảy chương/xem mục lục khi đọc |
| `novel_request_vote` | Bấm ủng hộ / bỏ ủng hộ trên trang Truyện Chờ Dịch | `WaitingQueuePage.jsx` | `voted` (`yes`/`no`), `sort` | Đo nhu cầu thực của độc giả với hàng chờ dịch |
| `ranking_period_change` | Đổi tab Ngày / Tuần / Tháng ở BXH Đọc nhiều | `ViewRankingsSection.jsx` | `period` (`day`/`week`/`month`), `section: 'home_views'` | Đánh giá mức quan tâm tới BXH lượt đọc thật |
| `filter_apply` (mở rộng) | Đổi chip thể loại / nhóm (Truyện mạng vs Sách) ở Trang chủ, hoặc đổi sắp xếp ở `/cho-dich` | `GenreChips.jsx`, `WaitingQueuePage.jsx` | `filter_location`, `filter_genre`, `filter_group`, `sort` | Biết độc giả thích lọc theo nhóm Truyện mạng hay Sách & Văn học |
| `glossary_replace_apply` / `glossary_suggest_submit` | Áp dụng sửa từ cá nhân / gửi góp ý name công khai thành công | `InlineGlossaryModal.jsx` | `novel_slug`, `scope`, `whole`, `with_suggest`, `has_original`, `has_note` | Đo mức độ sử dụng tính năng sửa name (tín hiệu độc giả trung thành + kiểm tra chất lượng dịch) |
| `name_pack_export` / `name_pack_import` | Xuất / nhập gói quy tắc sửa từ JSON | `ReplacementsManagerModal.jsx` | `novel_slug`, `rule_count`, `added_count`, `updated_count` | Đo nhu cầu chia sẻ/sao lưu bộ name |

### C. User Properties (scope User)

| User Property | Giá trị | Ý nghĩa |
|---|---|---|
| `human_verified` | `yes` / `no` | Bộ lọc nhanh số 1: chỉ cần filter `human_verified = yes` trên bất kỳ báo cáo GA4 nào để xem 100% số liệu người thật |
| `visitor_type` | `new` / `returning` | Ổn định theo phiên qua `sessionStorage` + `localStorage`, giúp kiểm chứng khách quay lại ngay cả khi cookie GA4 bị ITP xoá |
| `viewport_bucket` | `mobile` / `tablet` / `desktop` | Nhóm kích thước màn hình (`<640`, `<1024`, `>=1024`) |
| `logged_in` | `yes` / `no` | Đã có từ đợt 1 |
| `display_mode` | `browser` / `standalone` | Đã có từ đợt 1 (nhận diện PWA đã cài) |

---

## 4. Cấu hình bắt buộc trong GA4 Admin (sau khi deploy)

1. **Admin → Data display → Custom definitions → Create custom dimension**:
   - **Event-scoped dimensions**: `trigger`, `entry_page_type`, `exit_bucket`, `is_landing`, `referrer_host`, `is_suspicious_probe`, `attempted_path`, `period`, `filter_location`, `filter_group`, `read_mode`, `scope`, `whole`, `with_suggest`.
   - **User-scoped dimensions**: `human_verified`, `visitor_type`, `viewport_bucket` (cùng `logged_in`, `display_mode` của đợt 1).
2. **Admin → Data display → Custom definitions → Create custom metric** (Event-scoped):
   - `time_to_engage_sec` (Seconds), `engaged_sec` (Seconds), `pages_viewed` (Standard), `max_percent` (Standard), `rule_count` (Standard), `added_count` (Standard), `updated_count` (Standard).
3. **Admin → Data display → Events → Mark as key event**:
   - Đề xuất bật thêm `real_read_verified` (cùng `chapter_complete`, `novel_follow`, `sign_up`, `offline_download`).
4. **Admin → Data collection and modification → Data filters**:
   - Chuyển bộ lọc **Internal Traffic** (`traffic_type = internal`) từ *Testing* sang **Active** để loại hoàn toàn lượt kiểm tra của admin khỏi báo cáo chính.

---

## 5. 4 Báo cáo Exploration nên dựng để đánh giá Data

1. **Tỷ lệ User thật (*Real User Ratio*)**:
   - Rows: `Hostname`, `Country`, `referrer_host`.
   - Values: `Total users`, `Event count (human_verified)`, `Event count (session_engaged_milestone)` với filter `engaged_sec >= 15`.
   - Dấu hiệu khoẻ mạnh: `Hostname` chỉ còn `hacdaotruyen.com` / `www.hacdaotruyen.com`, tỷ lệ `human_verified / Total users` ổn định ≥ 40–70% ở traffic tự nhiên từ Google/direct.
2. **Phễu gắn kết phiên (*Session Depth Funnel*)**:
   - `page_view (is_landing = yes)` → `human_verified` → `session_engaged_milestone (engaged_sec = 15)` → `chapter_start` → `real_read_verified` → `chapter_complete`.
3. **Đối chiếu GA4 ↔ D1 (`novel_views_daily`)**:
   - Bảng `real_read_verified` theo `novel_slug` trong 7 ngày qua, so sánh với `/api/rankings/views?period=week` (chấp nhận sai lệch nhỏ do người dùng bật AdBlock/DNT không gửi GA4 nhưng vẫn cộng D1).
4. **Điểm rơi chương & kiểm toán 404**:
   - `chapter_exit` chia theo `exit_bucket` (`bounce_under_5s` cao bất thường thường báo hiệu lỗi tải chậm hoặc tiêu đề câu click).
   - `page_not_found` lọc `is_suspicious_probe = no` để tìm link hỏng thật cần sửa/redirect.

---

## 6. Kết quả kiểm chứng tự động (nhánh `feature/ga4-data-quality-events`)

| Cổng kiểm tra | Lệnh | Kết quả |
|---|---|---|
| Lint Frontend + Worker syntax | `npm run lint` | **PASS** (ESLint `--max-warnings 0`, 0 lỗi/0 cảnh báo) |
| Unit test Frontend | `npm run test:frontend` | **240/240 PASS** (gồm **15/15** test trong `frontend/tests/analytics.test.mjs`) |
| Unit test Worker | `npm run test:worker` | **195/195 PASS** (gồm `tests/worker/auth-google.test.mjs` kiểm chứng `created: true/false`) |
| Kiểm tra cú pháp Playwright E2E | `python3 -m py_compile tests/browser/e2e_lazibook_learnings.py` | **PASS** |
| Build Production Frontend | `npm run build --prefix frontend` | **PASS** (2.69s, đóng gói `G-V8FYCECLZ8`) |

### Checklist kiểm thử thủ công sau khi merge & deploy
- [ ] Mở `npx wrangler dev --local` (không có `?ga_debug=1`), kiểm tra DevTools → Network: **0 request** tới `googletagmanager.com` / `google-analytics.com`.
- [ ] Mở `https://hacdaotruyen.com/?ga_debug=1`, tương tác và ở lại > 3 giây → mở **GA4 Admin → DebugView**, xác nhận nhận đủ `page_view (is_landing=yes)` → `human_verified` → `session_engaged_milestone (15)` → vào đọc 1 chương: `chapter_start` → `chapter_progress` → `real_read_verified` / `chapter_complete` (hoặc thoát sớm → `chapter_exit`).
- [ ] Thực hiện 4 bước cấu hình GA4 Admin ở mục 4.
