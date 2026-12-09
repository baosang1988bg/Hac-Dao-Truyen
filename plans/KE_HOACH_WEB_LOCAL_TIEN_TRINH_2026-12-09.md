# Kế hoạch Kỹ thuật: Web Local Theo Dõi Tiến Trình SEO, Marketing & Vận Hành (`tools/progress_hub`)

Ngày lập: 2026-12-09 · Phạm vi: Ứng dụng web chạy **100% local** (`http://127.0.0.1:8777`) · Mục tiêu: Nhìn 10 giây biết ngay tiến độ SEO/MKT đang tới đâu, production đã khớp `dev` chưa, việc gì cần làm tiếp theo.

> Tài liệu này cụ thể hóa công cụ vận hành cho [KE_HOACH_SEO_MKT_HACDAO_2026-12-09.md](./KE_HOACH_SEO_MKT_HACDAO_2026-12-09.md) và tái sử dụng trực tiếp các script sẵn có trong repo (`tools/seo_gsc_striking.py`, `tools/budget_status.py`, `.agents/WORKLOG.md`, `novels/*/novel.json`), theo đúng chuẩn bảo mật localhost của `tools/swarm/server.py`.

---

## 1. Vì sao cần Web Local này & Nguyên tắc thiết kế

Khi triển khai kế hoạch SEO + Marketing 90 ngày song song với phát triển tính năng (trên cả macOS và Windows), thông tin hiện đang nằm rải rác ở 6 chỗ: file kế hoạch Markdown, `.agents/WORKLOG.md`, git `dev` vs `prod`, các file `novels/*/novel.json`, CSV xuất từ Google Search Console, và trang live `hacdaotruyen.com`.

**Web Local (`tools/progress_hub`)** gom toàn bộ về **1 bảng điều khiển duy nhất** với 4 nguyên tắc cứng:

1. **Khởi chạy 1 lệnh, 0 phụ thuộc nặng:** Thuần Python 3.11 standard library (`http.server.ThreadingHTTPServer`, `urllib.request`, `json`, `subprocess`, `pathlib`) + 1 trang frontend tĩnh nhẹ (HTML/CSS/JS thuần, không cần `npm install` hay build lại, chạy y hệt trên macOS và Windows).
2. **Bảo mật localhost nghiêm ngặt** (học từ `tools/swarm/server.py`):
   - Chỉ bind `127.0.0.1` (mặc định cổng `8777`, tránh trùng `8765` của Swarm và `5173`/`8787` của Vite/Wrangler).
   - Kiểm tra `Host` header (chống DNS rebinding) và gắn token phiên ngẫu nhiên `X-Hub-Token` cho mọi API ghi dữ liệu local.
3. **Tuyệt đối KHÔNG ghi Production:** Mọi kiểm tra live (`hacdaotruyen.com`) chỉ là **HTTP GET chỉ đọc**, có **timeout 8 giây** và **cache 60 giây** ở RAM để không làm tăng tải Worker/D1.
4. **Dữ liệu tiến trình minh bạch & bền vững:**
   - Khung roadmap mẫu (`tools/progress_hub/roadmap_seed.json`) commit vào git để 2 máy (macOS/Windows) dùng chung.
   - Trạng thái tick hoàn thành, lịch sử snapshot GSC, lịch đăng bài/video lưu tại `.progress_hub/state.json` (hoặc tùy chọn lưu trong `docs/` nếu muốn đồng bộ qua git).

---

## 2. Kiến trúc 6 Tab chức năng của Web Local

### Tab 1 — Tổng quan (Executive Pulse)
Màn hình mở lên đầu tiên, trả lời ngay câu hỏi **"Mọi thứ đang đến đâu rồi?"**:
- **Thanh tiến độ 90 ngày (Tuần 1 → Tuần 12):** hiển thị % hoàn thành tổng và tách riêng 4 trụ cột (*SEO Kỹ thuật*, *On-Page Metadata*, *Marketing Cộng đồng & Video*, *Product-Led Growth*).
- **4 Thẻ Trạng thái Live (nút "Kiểm tra lại"):**
  1. **Đồng bộ Git & Production:** So sánh `commit_sha` từ `https://hacdaotruyen.com/api/version` với `HEAD` nhánh `dev` và `origin/prod` → báo xanh *"Đã lên live"* hoặc vàng *"Nhánh `dev` đang đi trước production N commit"*.
  2. **Sức khỏe SEO Live:** Kiểm tra tức thì `/sitemap.xml` (đếm shard `static`, `novels-*`, bật/tắt `authors-*`), `/the-loai/tien-hiep` (`200`), URL thăm dò 404 (`404` + `noindex`), `/robots.txt`, và `manifest.json` (`total_novels`, `total_authors`, `generated_at`).
  3. **Sức khỏe Metadata Local (`novels/`):** Tự quét toàn bộ `novels/*/novel.json` → tỷ lệ đạt chuẩn `synopsis` (≥ 140 ký tự), `genre` tiếng Việt chuẩn, `title` không dính chữ Hán, danh sách truyện `auto_check` và thời gian cập nhật chương gần nhất.
  4. **Ngân sách D1 / R2:** Đọc nhanh `tools/.cloud_sync_budget.json` (và tùy chọn gọi `tools/budget_status.py` khi người dùng bấm nút) để xem mức dùng hiện tại so với hạn mức Free.
- **Khối "3 việc ưu tiên hôm nay":** Tự động nhặt 3 đầu việc gần hạn nhất chưa tick ở tuần hiện tại + cảnh báo tự động (vd: *"`authors-*.xml` chưa bật vì manifest R2 chưa có `total_authors`"*).

### Tab 2 — Roadmap & Checklist 12 Tuần
- Hiển thị đầy đủ các bước của [KE_HOACH_SEO_MKT_HACDAO_2026-12-09.md](./KE_HOACH_SEO_MKT_HACDAO_2026-12-09.md) theo tuần (`Tuần 1`, `Tuần 2–4`, `Tuần 5–8`, `Tuần 9–12`).
- Mỗi task có:
  - Trạng thái: `Chưa làm` / `Đang làm` / `Bị chặn` / `Hoàn thành` (click đổi nhanh).
  - Nhãn danh mục (`SEO`, `MKT`, `Content`, `Tech`, `GA4/GSC`), ghi chú kết quả & ngày hoàn thành tự động.
  - Nút thêm task phát sinh hoặc lọc theo trạng thái / trụ cột.

### Tab 3 — SEO & GSC Striking Distance Hub
- **Kéo-thả trực tiếp `Queries.csv` và `Pages.csv`** xuất từ Google Search Console vào giao diện web.
- Server local gọi thẳng module `tools/seo_gsc_striking.py` (không viết lại logic) và trả JSON về 3 bảng tương tác:
  1. **Striking Distance (Top 8–20, hiển thị cao)** — sắp theo tiềm năng `+click`.
  2. **CTR thấp (Top 1–8, CTR < 3%)** — gợi ý sửa `synopsis`/`title`.
  3. **Cannibalization** — cảnh báo trang `/read/N` tranh hạng `/novel/:slug`.
- **Lưu Snapshot lịch sử (14 ngày/lần):** Mỗi lần nạp CSV lưu kèm ngày báo cáo → vẽ biểu đồ đường SVG thuần (Tổng Click, Tổng Hiển thị, CTR trung bình, Số từ khóa Top 10) qua các đợt để nhìn thấy SEO đang đi lên hay chững lại.

### Tab 4 — Quản lý Metadata Truyện & Google SERP Preview
- Bảng tìm kiếm/lọc tất cả các bộ trong `novels/*/novel.json` theo tiêu chí: *Tất cả*, *Truyện Auto-Check*, *Public Domain*, *Thiếu/ngắn `synopsis`*, *`genre` cần sửa*, *Thiếu bìa*.
- **Trình chỉnh sửa nhanh + Xem trước kết quả Google (SERP Preview):**
  - Đếm độ dài ký tự `synopsis` trực tiếp, đánh dấu vùng vàng **140–160 ký tự đầu** (đoạn Google hiển thị trên kết quả tìm kiếm).
  - Ràng buộc cứng ở backend: **chặn lưu nếu `title` có ký tự chữ Hán** và gợi ý chọn `genre` từ đúng danh sách chuẩn `MAIN_GENRES + BOOK_GENRES` của `tools/genre_taxonomy.py`.
  - Lưu trực tiếp vào `novels/<slug>/novel.json` ở local (sau đó bạn chủ động commit/sync theo quy trình chuẩn).

### Tab 5 — Lịch Marketing, Video & UTM Link Builder
- **Bộ tạo link UTM chuẩn Hắc Đạo:** Chọn trang đích (`/novel/:slug`, `/the-loai/:slug`, `/cho-dich`, `/epub`) + chọn kênh (`facebook_group`, `telegram`, `tiktok`, `shorts`, `threads`) + tên chiến dịch → tạo link chuẩn + nút **Copy** + nút **Lưu vào nhật ký chiến dịch**.
- **Bộ đếm mục tiêu tuần (Weekly Cadence):**
  - Bài review cộng đồng: `0 / 3 bài`
  - Video ngắn (TikTok/Shorts/Reels): `0 / 4 video`
  - Đợt vote `/cho-dich`: `0 / 1 đợt`
- **Thư viện mẫu nhanh (Templates):** Lưu sẵn khung bài review 6 dòng, 3 kịch bản video 45–60s (*Trích đoạn*, *Demo tính năng*, *Sử Việt/Kinh điển*) để copy dùng nhanh.

### Tab 6 — Nhật ký Phối hợp (WORKLOG & Git)
- Đọc trực tiếp `.agents/WORKLOG.md` (đảo mới nhất lên đầu, lọc theo từ khóa hoặc máy `mac` / `win`).
- Hiển thị 15 commit gần nhất của `dev` vs `prod` và danh sách file đang mở trong `.agents/tasks/`.

---

## 3. Cấu trúc mã nguồn & API Contract dự kiến

```text
tools/progress_hub/
├── __init__.py
├── __main__.py          # CLI: python3 -m tools.progress_hub [--port 8777] [--no-open]
├── server.py            # ThreadingHTTPServer (127.0.0.1), Host guard, X-Hub-Token, routing REST
├── collectors.py        # Đọc git, WORKLOG, novels/*/novel.json, live read-only probes (timeout 8s + cache 60s)
├── store.py             # Đọc/ghi atomic state.json + seed từ roadmap_seed.json
├── roadmap_seed.json    # Dữ liệu mặc định 12 tuần trích từ KE_HOACH_SEO_MKT_HACDAO_2026-12-09.md
└── static/
    └── index.html       # Single-file SPA gọn nhẹ (CSS tokens đồng bộ thẩm mỹ Hắc Đạo + JS thuần)
```

### Danh sách Endpoint REST nội bộ (`127.0.0.1:8777`)

| Method & Path | Chức năng | Ghi dữ liệu? |
|---|---|---|
| `GET /` | Trả `static/index.html` (bơm `X-Hub-Token` vào trang) | Không |
| `GET /api/overview` | Tiến độ 12 tuần, 3 việc ưu tiên, tóm tắt metadata local, ngân sách local, trạng thái git | Không |
| `GET /api/live-check?refresh=0\|1` | Probe read-only tới `hacdaotruyen.com` (`/api/version`, `/sitemap.xml`, `/api/catalog/manifest`, `/the-loai/tien-hiep`, 404 probe) — timeout 8s, cache 60s | Không |
| `GET /api/roadmap` | Toàn bộ danh sách task 12 tuần + thống kê theo trụ cột | Không |
| `PATCH /api/roadmap/:taskId` | Đổi trạng thái (`todo`/`doing`/`blocked`/`done`), ghi chú | Local `state.json` |
| `POST /api/roadmap` | Thêm task tùy chỉnh mới | Local `state.json` |
| `GET /api/novels` | Danh sách + điểm sức khỏe SEO của toàn bộ `novels/*/novel.json` | Không |
| `PATCH /api/novels/:slug/meta` | Cập nhật `genre`, `tags`, `synopsis` (validate chuẩn tiếng Việt, cấm CJK trong `title`) | Local `novel.json` |
| `POST /api/gsc/analyze` | Nhận nội dung CSV `Queries` + `Pages` → gọi `tools/seo_gsc_striking.py` → trả báo cáo & lưu snapshot | Local `state.json` |
| `GET /api/gsc/history` | Lịch sử các đợt snapshot GSC để vẽ biểu đồ xu hướng | Không |
| `GET / POST / DELETE /api/campaigns` | Nhật ký bài đăng MKT / video / link UTM + chỉ tiêu tuần | Local `state.json` |
| `GET /api/worklog` | 30 dòng mới nhất `.agents/WORKLOG.md` + `git log` + `.agents/tasks/` | Không |

---

## 4. Lộ trình xây dựng (3 Giai đoạn — Đã hoàn thành 2026-12-09)

| Giai đoạn | Phạm vi bàn giao | Trạng thái |
|---|---|---|
| **GĐ 1 — Core MVP** | `server.py` (bảo mật localhost `Host` + `X-Hub-Token`), `store.py`, `roadmap_seed.json` (24 hạng mục 12 tuần), `collectors.py` (Git + Live SEO Probe + Metadata Audit + WORKLOG), giao diện `static/index.html` 3 tab nền tảng (**Tổng quan**, **Roadmap 12 tuần**, **Nhật ký & Git**). | **Hoàn thành** |
| **GĐ 2 — SEO Workspace** | Tab **GSC & Từ khóa** (nạp CSV gọi thẳng `tools/seo_gsc_striking.py` + biểu đồ xu hướng SVG + dữ liệu mẫu thử ngay) và Tab **Metadata & SERP Preview** (chỉnh `genre`/`tags`/`synopsis` có khung xem trước Google 140–160 ký tự, cấm `title` CJK, giữ nguyên `glossary`). | **Hoàn thành** |
| **GĐ 3 — Marketing Hub & Tiện ích** | Tab **Marketing & UTM** (bộ đếm KPI tuần, UTM Builder 1 chạm, thư viện 5 mẫu bài review/kịch bản video/vote `/cho-dich`), **Xuất báo cáo Markdown**, **Backup/Khôi phục JSON** và bộ test `tests/test_progress_hub.py`. | **Hoàn thành** |

### Cách khởi chạy (macOS & Windows)
- **macOS:** `python3 -m tools.progress_hub`
- **Windows:** `python -m tools.progress_hub`
- Mặc định mở `http://127.0.0.1:8777/` (thêm `--port 8780` hoặc `--no-open` nếu cần).

---

## 5. Rủi ro & Biện pháp kiểm soát

1. **Không làm chậm mạng / chạm rate limit Cloudflare:** Mọi live probe trong `collectors.py` đều có `timeout=8s`, cache tối thiểu 60 giây, chỉ chạy khi người dùng mở tab hoặc bấm *Làm mới* (không polling tự động liên tục).
2. **Tránh xung đột git với `state.json`:** Mặc định lưu trạng thái cá nhân ở `.progress_hub/state.json` và thêm `.progress_hub/` vào `.gitignore`, đồng thời hỗ trợ nút Export/Import JSON nếu muốn mang tiến độ từ macOS sang Windows.
3. **Không phá dữ liệu `novel.json`:** `PATCH /api/novels/:slug/meta` chỉ cập nhật đúng 3 khóa (`genre`, `tags`, `synopsis`), tuyệt đối giữ nguyên `glossary`, `auto_check`, `last_chapter_number`, `original_title`, và ghi atomic qua file tạm + `os.replace()`.
