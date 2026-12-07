# Kế Hoạch & Nhật Ký Thực Thi: Universal Chinese Novel Crawler + Đọc Tức Thì (4 Giai Đoạn)

> **Nguồn sự thật về tiến độ nâng cấp crawler đa trang Trung Quốc & đọc tức thì.**
> Nhánh phát triển: `feature/universal-crawler` (tách từ `prod`, KHÔNG chạm production).
> Cập nhật sau mỗi giai đoạn kèm commit SHA, kết quả kiểm thử và ghi chú cho người dùng.

## Bảng Tiến Độ Thực Thi

| Giai đoạn | Hạng mục chính | Trạng thái | Commit | Ghi chú / Kết quả kiểm thử |
|---|---|---|---|---|
| **GĐ 1** | Universal Fetcher (`httpx` + auto-charset + SSRF + RateLimit) + Rule JSON Engine + Legado converter + Auto-Extractor + 14 site rules + CLI `probe`/`import-url` + nâng cấp `scraper.py` & `auto_check_novel.py` | ✅ Xong | `0216070` | Pytest 609/609, Lint 0 cảnh báo, Worker & Frontend 235/235 xanh |
| **GĐ 2** | Chrome Extension "1-Click Import" (`extension/extractor.js`, popup tab mới, context menu) + FastAPI `routers/extension_import.py` (Bearer Auth, CORS regex) | ✅ Xong | `04d033e` | Pytest 612/612, `node --check` 3 file JS + manifest OK, Lint sạch |
| **GĐ 3** | Nâng cấp VietPhrase (`phrases_dict.json` + local importer), `tools/instant_convert.py` (`?ban=convert`), đồng bộ local `/editions` API, `tools/rolling_translator.py` + `POST /api/novels/{slug}/prefetch-ai` | ✅ Xong | `7febd3a` | Pytest 619/619, Lint sạch, tương thích 100% `migrate_to_cloudflare --edition convert` |
| **GĐ 4** | AI Auto-Rule Generator (`crawlers/rule_generator.py`, CLI `learn-site`) + `NovelProfile.mirror_urls` + mở rộng `source_finder.py` + Multi-Mirror Failover trong `auto_check_novel.py` | ✅ Xong | `2dc3a50a` | Pytest 625/625, Worker 195/195, Frontend 235/235, Lint 0 cảnh báo, Vite build OK |
| **Live Audit** | Live-probe 4 site Trung thật (`ixdzs8`, `piaotia`, `xbanxia.cc`, `quanben`): sửa false-positive `"cloudflare"` CDN, fallback `<body>`, lọc widget đề cử nhúng, cập nhật `xbanxia.cc` + đồng bộ `extension/extractor.js` | ✅ Xong | *(commit Live Audit)* | Live 4/4 site thật (158–514ms/chương HTTP tĩnh), Pytest 626/626, Lint sạch |

## Các Quyết Định Mặc Định Đã Áp Dụng (Để Người Dùng Xem Lại Sau Khi Hoàn Tất)
1. **Danh sách 14 site Trung mặc định (GĐ 1)**: `novel543`, `69shuba` (`.com`/`.tw`/`.cx`/`69yuedu`), `ixdzs8`/`ixdzs`, `qidian` (miễn phí), `twkan`, `piaotia`, `xbanxia`/`banxia`, `uukanshu`, `quanben`, `shuhaige`, `dxmwx`, `shukeba`, `biquge_common`, `truyendich`.
2. **Từ điển VietPhrase (GĐ 3)**: Tổng hợp bộ khởi đầu sạch bản quyền `tools/converter/data/phrases_dict.json` (ngữ pháp, hư từ, thuật ngữ truyện mạng + glossary nội bộ repo) + cung cấp script `tools/converter/build_phrases_dict.py --import-vietphrase <file>` để nạp file cá nhân vào `local_phrases.json` (đã `.gitignore`).
3. **Tổ chức nhánh**: Thực thi cuốn chiếu từng giai đoạn trên nhánh `feature/universal-crawler`, mỗi giai đoạn 1 commit sạch kèm xác minh đầy đủ cổng chất lượng CI (`pytest`, `lint`, `test:frontend`, `test:worker`, `build`).
4. **Ranh giới an toàn**: Giữ nguyên `HostRateLimiter` lịch sự, chặn SSRF mọi redirect hop, không phá CAPTCHA/Turnstile, không vượt VIP/paywall, không ghi đè `"title"` tiếng Việt bằng tiếng Trung, không tự ghi production D1/R2.

## Nhật Ký Chi Tiết Theo Giai Đoạn

### GĐ 1 — Universal Fetcher + Rule JSON Engine + Auto-Extractor + 14 Site Rules (✅ Xong)
- **Tạo mới**:
  - `crawlers/rule_schema.py`, `crawlers/fetcher.py`, `crawlers/auto_extractor.py`, `crawlers/rule_engine.py`, `crawlers/__init__.py`
  - 14 cấu hình nguồn Trung Quốc trong `crawlers/sources/*.json`: `69shuba`, `novel543`, `ixdzs8`, `twkan`, `piaotia`, `xbanxia`, `uukanshu`, `quanben`, `shuhaige`, `dxmwx`, `shukeba`, `biquge_common`, `qidian`, `truyendich`
  - Unit tests: `tests/test_universal_fetcher.py`, `tests/test_rule_engine.py`, `tests/test_auto_extractor.py`
- **Nâng cấp**:
  - `scraper.py`: tích hợp `UniversalFetcher` (`http -> playwright -> jina`), `RuleEngine`, hỗ trợ phân trang mục lục và fallback `AutoExtractor`, giữ nguyên tương thích mọi test cũ (`HostRateLimiter`, `validate_source_url`, `test_scraper_novel543.py`).
  - `tools/auto_check_novel.py`: mở rộng `fetch_latest_chapters()` chạy đa trang trực tiếp với URL không qua Jina.
  - `main.py`: thêm CLI `python main.py probe --url <URL>` và nâng cấp `import` / `import-url` (tạo đúng `text_raw/`, gợi ý tên Việt Hán-Việt, bảo toàn `title` tiếng Việt & `glossary` đã có).
- **Xác minh**: `pytest` 609/609, `npm run lint` sạch, `test:worker` xanh, `test:frontend` 235/235.

### GĐ 2 — Chrome Extension "1-Click Import" (✅ Xong)
- **Tạo mới**:
  - `routers/extension_import.py`: 3 endpoint local bảo vệ bởi `Depends(require_admin)` (`GET /api/import/extension/status`, `POST /api/import/extension/catalog`, `POST /api/import/extension/chapter` hỗ trợ `auto_convert` tức thì sang `editions/convert/`).
  - `extension/extractor.js`: tự động nhận diện trang Mục lục / trang Chương từ DOM tab đang mở (CJK density + URL-cluster TOC + lọc khối chương mới nhất trùng).
  - `tests/test_extension_import.py`: kiểm thử auth 401, bảo toàn tên Việt, gộp chương, auto-convert, chống SSRF & path traversal.
- **Nâng cấp**:
  - `api.py` (include router + CORS regex `^chrome-extension://[a-z]{32}$`), `conftest.py` (cô lập `extension_import.NOVELS_DIR`), `extension/manifest.json` (v1.1.0), `extension/background.js` (context menu + API proxy), `extension/popup.html` & `extension/popup.js` (popup 2 tab: 📥 Nhập Hắc Đạo + ⚡ Dịch nhanh).
- **Xác minh**: `node --check` sạch cho toàn bộ Extension JS, `pytest` 612/612, `npm run lint` sạch.

### GĐ 3 — Luồng Đọc Tức Thì `?ban=convert` + Dịch AI Cuốn Chiếu (✅ Xong)
- **Tạo mới**:
  - `tools/converter/build_phrases_dict.py` + `tools/converter/data/phrases_dict.json` (644 cụm từ ngữ pháp & thuật ngữ truyện mạng mở; kèm `--import-vietphrase`/`--import-names` nạp từ điển cá nhân vào `local_phrases.json` đã gitignore).
  - `tools/instant_convert.py`: crawl raw (tận dụng `text_raw/` có sẵn) → convert `$0` sang `novels/<slug>/editions/convert/` đúng chuẩn `migrations/016_editions.sql` & `migrate_to_cloudflare.load_edition()`.
  - `tools/rolling_translator.py`: lập kế hoạch và dịch AI cuốn chiếu cửa sổ `[from_chapter, from_chapter + window - 1]` (bỏ qua chương AI đã có, tái sử dụng `text_raw/`, truyền `previous_summary` nối mạch).
  - Unit tests: `tests/test_instant_convert.py`, `tests/test_local_editions_api.py`, `tests/test_rolling_translator.py`.
- **Nâng cấp**:
  - `tools/converter/vietphrase.py` (nạp `local_phrases.json`, `convert_title()`, `convert_with_name_map()`), `.gitignore`.
  - `routers/novels.py` & `routers/chapters.py`: đồng bộ 100% contract `/editions` (`edition_count`, `GET /api/novels/{slug}/editions`, `/editions/{code}/chapters`, `/editions/{code}/chapters/{id}`) khớp Worker `src/index.js`.
  - `routers/translate.py`: thêm `POST /api/novels/{slug}/prefetch-ai` (Bearer auth + `TASKS_LOCK`).
  - `main.py`: thêm CLI `python main.py convert` và `python main.py prefetch-ai`.
- **Ghi chú**: Giữ nguyên `frontend/src/pages/Reader.jsx` sạch xung đột với nhánh `feature/ga4-data-quality-events` (Reader vốn đã tự nhận `edition_count` và bộ chọn `?ban=convert`).
- **Xác minh**: `pytest` 619/619, `npm run lint` sạch, CLI `convert`/`prefetch-ai` OK.

### GĐ 4 — AI Auto-Rule Generator + `mirror_urls` Dự Phòng Đa Nguồn (✅ Xong)
- **Tạo mới**:
  - `crawlers/rule_generator.py`: rút gọn DOM skeleton (`extract_dom_skeleton`), gọi Gemini sinh `SiteRule` JSON an toàn (không JS/eval), tự kiểm chứng trên mục lục + chương mẫu (`verify_generated_rule`) trước khi lưu `crawlers/sources/<id>.json`.
  - Unit tests: `tests/test_rule_generator.py`, `tests/test_mirror_fallback.py`.
- **Nâng cấp**:
  - `novel_manager.py`: thêm `mirror_urls: list[str]` và `active_source_url: str` vào `NovelProfile` (hỗ trợ 3-way merge khi ghi).
  - `source_finder.py`: tự động hợp nhất toàn bộ domain từ `RuleRegistry`, thêm tùy chọn `allow_unknown_domains=True`, và trả thêm trường `mirrors` (top 3 nguồn phụ hợp lệ).
  - `tools/auto_check_novel.py`: thêm `fetch_chapters_with_mirrors()` tự động chuyển sang nguồn dự phòng khi nguồn chính lỗi/chậm cập nhật.
  - `main.py`: thêm CLI `python main.py learn-site --url <toc_url> [--chapter-url <ch_url>] [--dry-run]`.
- **Xác minh toàn diện cả 4 giai đoạn**:
  - `pytest`: **625/625 passed**
  - `npm run test:worker`: **195/195 passed**
  - `npm run test:frontend`: **235/235 passed**
  - `npm run lint`: **0 lỗi, 0 cảnh báo**
  - `npm run build --prefix frontend`: **thành công (2.79s)**
  - OpenAPI audit: xác nhận đủ 7 endpoint mới trong tổng 47 route của `api.py` + 14 site rule nạp sạch.

## Hướng Dẫn Sử Dụng Nhanh Sau Khi Merge

```bash
# 1. Kiểm thử nhanh bất kỳ URL truyện/chương Trung Quốc nào
python main.py probe --url "https://twkan.com/book/12345/index.html"

# 2. Nhập truyện 1-Click từ URL bất kỳ (tự gợi ý tên Việt Hán-Việt nếu không truyền --title)
python main.py import-url --url "https://twkan.com/book/12345/index.html" --title "Vạn Giới Kiếm Tôn"

# 3. Convert tức thì ($0) sang bản ?ban=convert để đọc ngay trên local Reader
python main.py convert --novel van-gioi-kiem-ton --from-chapter 1 --chapters 50

# 4. Dịch AI cuốn chiếu 15 chương tiếp theo từ chương đang đọc (tận dụng text_raw có sẵn)
python main.py prefetch-ai --novel van-gioi-kiem-ton --from-chapter 1 --window 15

# 5. (Tùy chọn) Nạp file VietPhrase.txt / Names.txt cá nhân (local-only, đã gitignore)
python tools/converter/build_phrases_dict.py --import-vietphrase ~/VietPhrase.txt --import-names ~/Names.txt

# 6. Tự học & lưu file JSON rule cho 1 website Trung Quốc mới bằng Gemini
python main.py learn-site --url "https://site-moi.example/book/1/" --dry-run
```

## Ghi Chú / Quyết Định Để Người Dùng Xem Sau Khi Hoàn Tất
1. **Nhánh Git & Worktree**: Toàn bộ 4 giai đoạn nằm sạch trên nhánh `feature/universal-crawler` (tách từ `prod`, gồm 4 commit tương ứng 4 GĐ) để không đụng vào nhánh `feature/ga4-data-quality-events` đang có sửa đổi dở ở thư mục gốc. Khi sẵn sàng, chỉ cần merge `feature/universal-crawler` vào `dev` (rồi `prod` khi muốn).
2. **Bổ sung tên miền Trung ưu tiên**: Nếu bạn hay đọc site nào ngoài 14 rule có sẵn trong `crawlers/sources/*.json`, chỉ cần chạy `python main.py learn-site --url <URL>` (hoặc nhập file Legado JSON qua `import_legado_source`).
3. **Từ điển VietPhrase cá nhân**: Bản mặc định đã có 644 cụm ngữ pháp/thuật ngữ truyện mạng sạch bản quyền trong `tools/converter/data/phrases_dict.json`. Nếu bạn có bộ `VietPhrase.txt` / `Names.txt` đầy đủ riêng trên máy, chạy lệnh mục 5 ở trên sẽ tăng độ mượt lên tương đương QuickTranslator mà không commit lên git.
4. **Nút "✨ Dịch AI 10 chương tới" trên UI Reader**: Backend `POST /api/novels/{slug}/prefetch-ai` và CLI `prefetch-ai` đã sẵn sàng; phần giao diện `Reader.jsx` cố ý chưa chạm để tránh xung đột merge với nhánh `feature/ga4-data-quality-events`. Có thể gắn thêm 1 nút nhỏ vào `Reader.jsx` ngay sau khi 2 nhánh gộp vào `dev`.
5. **Đồng bộ bản `?ban=convert` lên Cloudflare Production (tùy chọn)**: Chỉ chạy sau khi xác nhận `migrations/016_editions.sql` đã áp trên D1 remote và kiểm tra `python tools/budget_status.py` (cần ~4 dòng ghi D1 + 1 lượt ghi R2 mỗi chương convert).
