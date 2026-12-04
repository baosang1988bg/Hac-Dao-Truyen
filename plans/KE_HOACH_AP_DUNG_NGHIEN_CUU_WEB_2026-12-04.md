# Kế Hoạch Nghiên Cứu Lại & Áp Dụng Các Tính Năng Hay Từ Web Tham Khảo Vào HacDaoTruyen

> **Nguồn sự thật về tiến độ nâng cấp từ nghiên cứu đối thủ.**
> Mọi agent (Claude Code / Antigravity / Codex) khi tiếp tục chỉ cần đọc file này, chọn hạng mục tiếp theo trong bảng trạng thái, thực hiện trên nhánh `feature/...`, chạy đủ cổng chất lượng CI và cập nhật lại trạng thái.
>
> **Ngày lập:** 2026-12-04
> **Các quyết định mặc định (theo khuyến nghị đã duyệt):**
> - **Q1:** Lưu file kế hoạch tại `plans/KE_HOACH_AP_DUNG_NGHIEN_CUU_WEB_2026-12-04.md`, triển khai cuốn chiếu từ Phase 1 → Phase 4.
> - **Q2 (TTS Neural):** Giữ TTS client + đưa lên `EpubReader` ở Phase 2; chỉ bật TTS Neural pregen cho top truyện hot khi chốt ngân sách R2 (~25 GB hiện vượt 10 GB Free).
> - **Q3 (Cảnh giới):** Cân nhắc ở Phase 3 — chỉ tính từ dữ liệu thật (`read_chapters` + góp ý name được duyệt), không tiền ảo, không số liệu giả.
> - **Q4 (Bảo vệ nội dung):** Đặt rate-limit theo IP cho `/api/novels/:slug/epub` và API chương (giữ tiện lợi cho khách); chỉ chặn `@media print`, giữ nguyên chọn chữ trong Reader để không phá bôi đen sửa name.

---

## 1. Bảng Tiến Độ Thực Thi

| Hạng mục | Phase | Trạng thái | Ghi chú |
|---|---|---|---|
| 0.1 Lập file kế hoạch tổng thể + checklist kích hoạt prod | 0 | ✅ Xong | File này |
| 1.1 Mở rộng `catalog.js` (`tag`, `author`, `min_chapters`, `content_mode`, same-author, similar, recommend) | 1 | ✅ Xong | 0 lượt đọc D1 (`feature/web-research-phase1`) |
| 1.2 Lọc sạch chip thể loại nhiễu (`Hoàn thành`, `Không rõ`, `Truyện convert`...) ở Worker & Frontend | 1 | ✅ Xong | `src/index.js` + `genreLabels.js` |
| 1.3 Trang tác giả `/tac-gia/:author` + nâng cấp `NovelPage` (link tác giả, `#tag`, Huy hiệu Top, Cùng tác giả, Tương tự) | 1 | ✅ Xong | `AuthorPage.jsx` + `NovelPage.jsx` |
| 1.4 Nâng cấp `/epub` thành trang lọc nâng cao (số chương, `#tag`, loại dịch/EPUB, Lưới/Danh sách, đồng bộ URL) | 1 | ✅ Xong | `EpubCatalogPage.jsx` |
| 1.5 Khối "Gợi ý cho bạn" trên Trang chủ (theo lịch sử đọc × Catalog R2) | 1 | ✅ Xong | `RecommendedSection.jsx` + `HomePage.jsx` |
| 2.1 Drawer Mục lục nhanh ngay trong `Reader` (bấm chỉ số chương `12/1500`) | 2 | ✅ Xong | `ReaderChapterDrawer.jsx` + `Reader.jsx` |
| 2.2 Pill "Đã về chỗ đọc dở · Lên đầu chương" khi khôi phục đoạn | 2 | ✅ Xong | `Reader.jsx` |
| 2.3 Chạm giữa màn hình bật/tắt công cụ + Đổi bản dịch `?ban=` + Cuộn vô hạn (Infinite Scroll) | 2 | ✅ Xong | `Reader.jsx` |
| 2.4 Cài đặt Reader nâng cao: căn lề, giãn đoạn, chọn màu tuỳ biến có kiểm tra tương phản WCAG ≥ 4.5:1 | 2 | ✅ Xong | `contrast.js` + `ReaderSettingsPanel.jsx` |
| 2.5 Nhấp đúp sửa name (tuỳ chọn), nút Copy/Tra Google chữ Hán + mang TTS & Sửa Name lên `EpubReader` | 2 | ✅ Xong | `Reader.jsx` + `InlineGlossaryModal.jsx` + `EpubReader.jsx` |
| 3.1 Bình luận v2 (Migration 021): bình luận cấp Truyện (`NovelPage`), trả lời 1 cấp, Like, Badge "Đang đọc Ch. N", Ghim & Báo cáo | 3 | ✅ Xong | `021_comments_v2.sql` + Worker + `ChapterComments.jsx` + `NovelPage.jsx` |
| 3.2 Trang "Truyện Chờ Dịch" (`/cho-dich`) + Vote ưu tiên (Migration 022) + nút "Yêu cầu dịch" trên BXH nguồn Trung | 3 | ✅ Xong | `022_novel_request_votes.sql` + `WaitingQueuePage.jsx` + `ExternalRankingsSection.jsx` |
| 3.3 *(Tuỳ chọn)* Cảnh giới đọc truyện từ dữ liệu thật (`read_chapters` + góp ý name) | 3 | ✅ Xong | `readerRealm.js` + `AccountPage.jsx` + badge bình luận |
| 4.1 Sitemap Index phủ toàn bộ 28.498 truyện từ R2 Catalog Snapshot (0 lượt đọc D1) + chặn AI bots trong `robots.txt` | 4 | ✅ Xong | `src/index.js` + `wrangler.jsonc` |
| 4.2 Trang 404 riêng (`NotFoundPage.jsx`) thay cho redirect về `/` | 4 | ✅ Xong | `NotFoundPage.jsx` + `App.jsx` |
| 4.3 Bảo vệ nội dung: rate-limit EPUB/chapter + `@media print` | 4 | ✅ Xong | `src/index.js` + `wrangler.jsonc` + `novel-reader.css` |
| 4.4 UI Admin còn nợ: nút Takedown/Restore, duyệt báo cáo bình luận, xem cảnh báo `name_consistency` | 4 | ✅ Xong | `AdminNovelDetail.jsx` + `AdminGlossarySuggestions.jsx` |

---

## 2. Tổng Hợp Kiểm Toán (Gap Analysis): 5 Nhóm Web Đã Nghiên Cứu vs. Mã Nguồn

Tài liệu gốc đã đối chiếu:
- `plans/research_doi_thu_2026-11-26/truyentrung.md`, `plans/KE_HOACH_HOC_HOI_TRUYENTRUNG_2026-08-08.md`, `plans/HOMEPAGE_PLAN.md`
- `plans/research_doi_thu_2026-11-26/sangtacviet.md`, `plans/KE_HOACH_NAME_KIEU_STV_2026-11-26.md`
- `plans/research_doi_thu_2026-11-26/truyenon.md`
- `plans/BAO_CAO_UI.md` (`webnovel.vn`, `truyendich.ai`)
- `plans/BAO_CAO_HOC_DOI_THU_2026-11-26.md`, `plans/KE_HOACH_TTS_BANDICH_HANVIET_2026-11-26.md`, `plans/KE_HOACH_UI_VA_BAO_VE_NOI_DUNG_2026-08-14.md`

### Những phần ĐÃ ÁP DỤNG TỐT (tránh làm trùng)
- Trang chủ 2 cột, 5 BXH nội bộ, 3 chế độ List/Grid/Table, chip thể loại, BXH nguồn Trung (Qidian/69shuba/Fanqie/Faloo/Novel543), Nhật ký `/cap-nhat`, Chấm sao, Yêu cầu truyện mới.
- Lượt đọc thật (≥ 30s + cuộn ≥ 80% + token HMAC) & BXH Đọc nhiều Ngày/Tuần/Tháng (`ViewRankingsSection`).
- Tiến độ đọc cấp đoạn (`12#p34`), đồng bộ lịch sử đọc theo tài khoản (`/lich-su`), đồng bộ cài đặt đọc (`/api/user/prefs`), script `bootTheme` chống nháy nền.
- Hệ thống Sửa Name kiểu SangTacViet: `/api/novels/:slug/names`, 5 kiểu viết hoa, mở rộng cụm trái/phải, khớp nguyên từ `whole`, gợi ý âm Hán Việt (Unihan + glossary), góp ý name công khai + `/admin/glossary-suggestions`, xuất/nhập gói name, `tools/name_consistency.py`.
- TTS client theo đoạn + tô sáng + tự cuộn + MediaSession + tự sang chương; hạ tầng Nhiều bản dịch (migration 016, `?ban=`, `/admin/editions`); JSON-LD `Book`/`BreadcrumbList`/`SearchAction`.

### Khoảng trống còn thiếu (lý do cảm giác "chưa áp dụng nhiều")
1. **Khám phá & Trang truyện (Phase 1)**: chưa có link tác giả `/tac-gia/:author`, Truyện cùng tác giả, Truyện tương tự, Huy hiệu Top, Gợi ý theo lịch sử đọc, lọc số chương / `#tag` / lưu bộ lọc lên URL, và danh sách thể loại đang bị lẫn tag nhiễu.
2. **Trải nghiệm đọc Reader (Phase 2)**: thiếu Mục lục Drawer trong Reader, thiếu pill "Đã về chỗ đọc dở · Lên đầu chương", thiếu tap giữa màn hình bật/tắt công cụ, thiếu đổi bản dịch nhanh trong Reader, thiếu cuộn vô hạn, thiếu căn lề/giãn đoạn/WCAG contrast checker, và `EpubReader` chưa có TTS + Sửa Name.
3. **Cộng đồng & Chuyển đổi (Phase 3)**: `NovelPage` không có bình luận truyện, bình luận chương chỉ phẳng 1 cấp (thiếu reply/like/badge chương đang đọc/ghim/báo cáo), chưa có bảng công khai "Truyện chờ dịch" có vote ưu tiên, BXH nguồn Trung chưa gắn nút "Yêu cầu dịch".
4. **SEO, Bảo vệ & Quản trị (Phase 4)**: `sitemap.xml` cắt ở 5.000 truyện (bỏ sót ~23.500 truyện), `robots.txt` chưa chặn AI crawlers, thiếu trang 404 riêng, `/api/novels/:slug/epub` chưa rate-limit riêng, Admin chưa có UI Takedown/Restore & Name QA.

---

## 3. Checklist Kiểm Tra Kích Hoạt Production (Cho Các Tính Năng Đã Code Từ Đợt Trước)

> [!NOTE]
> Chỉ người dùng chạy trên máy thật / GitHub Settings — agent tự động KHÔNG tự chạy các lệnh ghi production này.

- [ ] **GitHub Secrets**: thiết lập `CLOUDFLARE_API_TOKEN` (D1 Edit, R2 Edit, Workers Scripts Edit) và `CLOUDFLARE_ACCOUNT_ID` để `build_catalog.yml`, `auto_translate_novels.yml`, `deploy_prod.yml` chạy tự động (WORKLOG dòng 57).
- [ ] **Worker Secret**: kiểm tra đã chạy `npx wrangler secret put VIEW_TOKEN_SECRET` (để BXH Đọc nhiều Ngày/Tuần/Tháng có số liệu lượt đọc thật) và `AUTH_SECRET`.
- [ ] **Migrations D1 Remote**: xác nhận đã áp đủ các migration `013` → `020` trên D1 production (`SELECT name FROM sqlite_master WHERE type='table'`).
- [ ] **R2 Catalog Snapshot**: sau khi áp migration `020_novels_tags.sql` và làm sạch genre, chạy lại `build_catalog.yml` để snapshot R2 có đủ cột `tags` sạch cho Phase 1.

---

## 4. Chi Tiết Kỹ Thuật 4 Phase

### Phase 1 — Khám Phá Truyện & Trang Chi Tiết Truyện (0 lượt đọc D1)
- `frontend/src/utils/catalog.js`: thêm lọc `tag`, `author`, `min_chapters`, `content_mode`; thêm `findNovelsByAuthor`, `findSimilarNovels`, `recommendFromHistory`, `getCleanGenres`.
- `frontend/src/utils/genreLabels.js` & `src/index.js`: loại bỏ các nhãn nhiễu (`Hoàn thành`, `Không rõ`, `Truyện convert`, `Đang ra`, `Truyện dịch`...) khỏi danh sách chip thể loại.
- `frontend/src/pages/AuthorPage.jsx` + route `/tac-gia/:author` trong `App.jsx`.
- `frontend/src/pages/NovelPage.jsx`: link tác giả, `#tag` trỏ `/epub?tag=...`, Huy hiệu Top BXH (tuần/tháng), khối "Truyện cùng tác giả" và "Truyện tương tự" bọc `<LazyMount>`.
- `frontend/src/pages/EpubCatalogPage.jsx`: lọc số chương (`100+/500+/1000+/2000+`), lọc `#tag`, lọc loại nội dung, chuyển Lưới/Danh sách, đồng bộ toàn bộ filter lên URL query.
- `frontend/src/pages/homepage/RecommendedSection.jsx`: khối "Gợi ý cho bạn" trên `HomePage.jsx` tính từ `readingHistory` × `catalog.js`.

### Phase 2 — Trải Nghiệm Đọc Trong Reader & EpubReader
- `ReaderChapterDrawer.jsx`: mở từ ô chỉ số chương trong `ReaderNavBar`, có tìm kiếm, đảo chiều, nhóm 100 chương, đánh dấu ✓.
- `Reader.jsx`: pill "Đã về chỗ đọc dở · Lên đầu chương"; tap giữa màn hình bật/tắt thanh công cụ nhanh; chuyển bản dịch `?ban=` ngay trong Reader; tuỳ chọn Cuộn vô hạn (`infiniteScroll`); tuỳ chọn nhấp đúp sửa name (`doubleTapEditName`).
- `ReaderSettingsPanel.jsx` + `utils/contrast.js`: thêm `textAlign`, `paragraphSpacing`, bảng màu tuỳ biến kèm kiểm tra tương phản WCAG ≥ 4.5:1.
- `InlineGlossaryModal.jsx`: nút Copy chữ Hán & Tra Google Dịch.
- `EpubReader.jsx`: tích hợp TTS + Sửa Name ngang hàng `Reader.jsx`.

### Phase 3 — Cộng Đồng & Hàng Đợi "Truyện Chờ Dịch"
- `migrations/021_comments_v2.sql` + API Worker + `ChapterComments.jsx`: bình luận cấp truyện (`NovelPage`), trả lời 1 cấp, Like, badge "Đang đọc Ch. N", thu gọn bình luận dài, Ghim & Báo cáo.
- `migrations/022_novel_request_votes.sql` + `WaitingQueuePage.jsx` (`/cho-dich`): công khai danh sách truyện chờ dịch có vote ưu tiên (+1/tài khoản); gắn nút "Yêu cầu dịch" trực tiếp vào `ExternalRankingsSection.jsx`.
- *(Tuỳ chọn)* Cảnh giới đọc truyện tính từ `read_chapters` + góp ý name được duyệt.

### Phase 4 — SEO 28.500 Truyện, Bảo Vệ Nội Dung & Quản Trị
- `src/index.js`: Sitemap Index (`/sitemap.xml` → `/sitemaps/static.xml`, `/sitemaps/novels-0..5.xml`) đọc từ R2 Catalog Snapshot (**0 lượt đọc D1**); `robots.txt` chặn AI bots (`GPTBot`, `ClaudeBot`, `CCBot`, `Bytespider`) và `/library`, `/lich-su`; rate-limit riêng cho `/api/novels/:slug/epub` và `/chapters/:id`.
- `NotFoundPage.jsx`: trang 404 thân thiện thay cho redirect về `/`.
- `novel-reader.css`: `@media print` ẩn nội dung khi in, giữ `user-select: text`.
- `AdminNovelDetail.jsx` & trang quản trị: nút Takedown/Restore, duyệt báo cáo bình luận, xem cảnh báo nhất quán name.

---

## 5. Cổng Chất Lượng Bắt Buộc Sau Mỗi Phase

```bash
npm run lint
npm run test:frontend
npm run test:worker
npm run test:python
npm run build --prefix frontend
```
