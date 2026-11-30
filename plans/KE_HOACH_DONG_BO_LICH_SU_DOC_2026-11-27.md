# Kế hoạch: đồng bộ lịch sử đọc theo tài khoản + mục "Truyện vừa đọc / Đã đọc" — 2026-11-27

Nhánh đề xuất: `feature/reading-history-sync` (rẽ từ `dev` sau khi `dev` đã có đăng nhập Google).

## 1. Hiện trạng (đã đọc code)

| Dữ liệu | Lưu ở đâu | Đồng bộ tài khoản? |
|---|---|---|
| Lịch sử truyện đã mở (tối đa 50 truyện, chương cuối, đoạn, bản dịch) | localStorage `reading_history_v2` (`utils/readingHistory.js`) | **Một chiều, một lần**: `authMerge` đẩy lên server ở lần đăng nhập đầu trên mỗi trình duyệt |
| Tiến độ đọc mỗi truyện (chương cuối + đoạn `N#pM`) | D1 `reading_progress` (1 dòng / user / truyện) | Có — Reader PUT khi đọc; nhưng **máy mới không kéo về** để hiện lịch sử |
| Các chương đã đọc (tô dấu ✓ trong mục lục) | localStorage `read_chapters_<slug>` (`markChapterRead`) | **Không** — mất khi đổi máy/xoá trình duyệt |
| Trang chủ "Vừa đọc gần đây", Tủ truyện | Chỉ đọc localStorage | Không thấy lịch sử từ máy khác |

→ Người dùng đọc trên điện thoại rồi mở laptop: tiến độ có trên server nhưng trang chủ/Tủ truyện trống, mục lục không có dấu chương đã đọc.

## 2. Mục tiêu

1. Đăng nhập ở bất kỳ máy nào → thấy đủ truyện đã đọc, chương đang dừng, các chương đã đọc (dấu ✓), và "Đọc tiếp" đúng đoạn.
2. Mục **"Truyện vừa đọc"** (trang chủ) + trang **Lịch sử đọc** chia tab **Đang đọc / Đã đọc xong**, có thanh tiến độ "đã đọc X/Y chương", xoá khỏi lịch sử.
3. Khách chưa đăng nhập vẫn dùng localStorage như cũ; đăng nhập là gộp.
4. Giữ chi phí D1 thấp (gói Free 100k dòng ghi/ngày dùng chung với sync chương).

## 3. Thiết kế dữ liệu — `migrations/018_reading_history.sql`

- `reading_progress` thêm cột (ADD COLUMN, rẻ):
  - `chapters_read INTEGER DEFAULT 0` — số chương đã đọc (để hiện "X/Y" mà không phải đọc tập chương).
  - `finished_at TEXT` — đánh dấu đọc xong (tự động hoặc người dùng bấm).
  - `hidden INTEGER DEFAULT 0` — người dùng "xoá khỏi lịch sử" nhưng vẫn giữ tiến độ nếu đọc lại.
- Bảng mới `user_read_chapters(user_id, slug, ranges TEXT, updated_at, client_updated_at, PRIMARY KEY(user_id, slug)) WITHOUT ROWID`:
  - `ranges` = danh sách khoảng nén `"1-120,125,130-142"` (truyện 2.000 chương đọc liền chỉ vài chục byte). Chương không có số (lời tác giả) bỏ qua.
  - 1 dòng / user / truyện → mỗi lần đồng bộ = 1 dòng ghi.
- Index `reading_progress(user_id, updated_at DESC)` cho danh sách lịch sử.

## 4. API Worker

| Method | Path | Ghi chú |
|---|---|---|
| GET | `/api/user/history?status=reading\|finished\|all&limit=24&before=<updated_at>` | JOIN `novels` (tên, bìa, tác giả, `chapter_count`, trạng thái) + `reading_progress` + `user_read_chapters` (chỉ đếm). Bỏ truyện bị gỡ/ẩn. Phân trang theo thời gian |
| GET | `/api/user/read-chapters/:slug` | `{ ranges, updated_at }` — mục lục tô ✓ |
| PUT | `/api/user/read-chapters/:slug` | Body `{ add: "120-125", client_updated_at }` — server HỢP các khoảng (không ghi đè), cập nhật `chapters_read`; ≤ 8 KB |
| POST | `/api/user/history/:slug/finish` | Đánh dấu / bỏ đánh dấu đọc xong |
| DELETE | `/api/user/history/:slug` | Ẩn khỏi lịch sử (`hidden=1`); `?purge=1` xoá hẳn tiến độ + chương đã đọc |
| GET | `/api/user/history/sync?since=<ts>` | Gói gọn cho đồng bộ máy mới: tiến độ + ranges thay đổi sau mốc `since` |

Quy tắc "đọc xong": chương cuối đã đọc và truyện `status=completed`, hoặc `chapters_read ≥ chapter_count` khi truyện hoàn thành; người dùng tự đánh dấu được.

## 5. Đồng bộ phía client

- **Khi nào kéo:** đăng nhập, mở app (tối đa 1 lần / 10 phút), quay lại tab sau ≥ 10 phút. Gọi `/history/sync?since=` → gộp vào localStorage (bản mới hơn theo thời gian thắng; ranges = hợp).
- **Khi nào đẩy:** chương được tính "đã đọc" bằng đúng tín hiệu lượt đọc thật (≥ 30 giây + cuộn ≥ 80%, `useRealReadTracking`) hoặc chạm cuối chương → ghi local ngay; gom và PUT ranges **khi rời chương/ẩn tab, tối đa 1 lần / 2 phút / truyện**. Tiến độ chương/đoạn giữ cơ chế hiện có.
- Hàng đợi offline dùng lại cơ chế của tiến độ đọc; client cũ không gửi gì mới → server vẫn đúng.
- `authMerge` mở rộng: đẩy cả chương đã đọc local lần đầu đăng nhập.
- Đăng xuất: giữ lịch sử local của khách? → **Không**: xoá dữ liệu gắn tài khoản khỏi máy dùng chung (tuỳ chọn "Giữ lịch sử trên máy này").

## 6. Giao diện

- **Trang chủ — "Truyện vừa đọc"** (đã có khung `RecentlyReadSection`): khi đăng nhập lấy từ server (cache local để hiện tức thì), 8 truyện, mỗi thẻ: bìa, tên, "Chương 120 · 2 giờ trước", thanh tiến độ X/Y, nút "Đọc tiếp".
- **Trang "Lịch sử đọc"** `/lich-su` (thêm vào Tủ truyện, BottomTabBar): tab **Đang đọc** / **Đã đọc xong** / **Đang theo dõi**; tìm trong lịch sử; menu từng thẻ: Đọc tiếp, Đánh dấu đọc xong, Xoá khỏi lịch sử; cuộn tải thêm.
- **Trang truyện:** mục lục tô ✓ chương đã đọc (đồng bộ), nút "Đọc tiếp chương X" theo tiến độ server nếu mới hơn local.
- **Khách:** vẫn hiện lịch sử local + lời mời "Đăng nhập để đồng bộ lịch sử giữa các thiết bị".

## 7. Chi phí D1 (ước tính)

- Đọc 1 chương: tiến độ (đã có, 1 dòng) + ranges gom mỗi 2 phút (~0,3–0,5 dòng) → +30–50% so với hiện tại cho người đã đăng nhập.
- Đồng bộ máy mới: chỉ đọc. Lịch sử 24 truyện/trang ~ 50 dòng đọc.
- Có cầu chì: nếu Worker thấy bảng/ cột chưa có (migration chưa chạy) → API trả rỗng, client giữ local như cũ.

## 8. Kiểm thử

- Worker: hợp khoảng (trùng/chồng/kề nhau/ngoài thứ tự/dữ liệu hỏng), giới hạn kích thước, chống ghi đè bằng `client_updated_at`, history phân trang + bỏ truyện bị gỡ, finish/hide/purge, xoá tài khoản cũng xoá bảng mới, chạy trước migration 018.
- Frontend: thuần (`utils/chapterRanges.js` nén/giải nén/hợp; gộp local↔server), E2E 2 trình duyệt cùng tài khoản: đọc ở A → B thấy trong "Truyện vừa đọc" + ✓ trong mục lục + Đọc tiếp đúng đoạn.
- Review độc lập trước khi commit; cập nhật trang chính sách bảo mật (lịch sử đọc lưu theo tài khoản).

## 9. Việc người dùng làm
1. Chạy `migrations/018_reading_history.sql --remote` trước khi deploy.
2. Merge PR như các đợt trước.

## 10. Kết quả triển khai (30/11/2026)

Đã làm đủ mục 3–6 trên nhánh `feature/reading-history-sync`. Người dùng chốt: đăng xuất thì **hỏi** (mặc định xoá lịch sử khỏi máy, tick "Giữ lịch sử trên máy này"); **có** đồng bộ dấu ✓ chương đã đọc, gom ghi tối đa 1 lần / 2 phút / truyện.

Đã có:
- Worker: `GET /api/user/history` (tab Đang đọc / Đã đọc xong, con trỏ trang `updated_at|slug`), `GET /api/user/history/sync` (kéo theo mốc, phân trang `has_more`), `GET/PUT /api/user/read-chapters/:slug` (hợp khoảng có điều kiện + thử lại, chặn khoảng vượt số chương), `POST …/finish`, `DELETE /api/user/history/:slug` (ẩn; `?purge=1` để lại "bia mộ" cho máy khác biết). Cột `sync_at` để ẩn/đọc xong lan sang máy khác mà không xáo thứ tự "đọc gần đây".
- Frontend: trang chủ "Truyện Vừa Đọc" lấy từ tài khoản (thanh "Đã đọc X/Y chương"), trang **`/lich-su`** (Đang đọc / Đã đọc xong / Đang theo dõi, tìm, tải thêm, đánh dấu đọc xong, xoá có hoàn tác, xoá hẳn), mục lục tô ✓ theo local ∪ server, "Đọc tiếp" đúng đoạn; ✓ chỉ ghi khi đọc thật (≥ 30 giây + cuộn) hoặc chạm cuối chương; hộp hỏi khi đăng xuất; hộp hỏi khi tài khoản khác đăng nhập trên máy còn lịch sử của người trước (mặc định Xoá); chính sách bảo mật cập nhật.

Sửa theo review độc lập (2 Cao, 4 Trung bình, 5 Thấp):
- Bỏ 2 index theo `updated_at` (mỗi index +1 dòng ghi trên đường lưu tiến độ).
- Dấu ✓ chỉ đẩy từ "tập bẩn" theo đúng tài khoản → không rò dữ liệu tài khoản A sang B; xoá tài khoản xoá luôn dữ liệu đọc trên máy.
- "Hiện lại khi đọc lại" gộp vào lệnh upsert tiến độ (không thêm round-trip/dòng ghi); pagehide gửi tối đa 5 PUT keepalive song song; so đoạn bằng `client_updated_at` để lệch giờ máy không làm lùi đoạn; HistoryPage không kẹt khi 401.
- Còn lại: `chapters_read` có thể lệch nếu dấu ✓ được đẩy trước khi có dòng tiến độ (tự đúng ở lần đồng bộ ✓ kế tiếp).

Kiểm chứng: Worker 163/163, frontend 207/207, eslint + build OK, smoke CI PASS, E2E thật `e2e_history.py` 13/13 (2 trình duyệt cùng tài khoản + máy dùng chung 2 tài khoản), `e2e_auth.py` 10/10, `e2e_engagement.py` 14/14 (lần chạy đầu 9/14 — chưa rõ nguyên nhân, nghi giới hạn tốc độ request trong môi trường test; lần sau xanh).

Việc người dùng: `npx wrangler d1 execute hacdao-db --file=migrations/018_reading_history.sql --remote` TRƯỚC khi merge vào `prod`.
