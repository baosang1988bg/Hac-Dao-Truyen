# Kế Hoạch & Nhật Ký Thực Thi: Universal Chinese Novel Crawler + Đọc Tức Thì (4 Giai Đoạn)

> **Nguồn sự thật về tiến độ nâng cấp crawler đa trang Trung Quốc & đọc tức thì.**
> Nhánh phát triển: `feature/universal-crawler` (tách từ `prod`, KHÔNG chạm production).
> Cập nhật sau mỗi giai đoạn kèm commit SHA, kết quả kiểm thử và ghi chú cho người dùng.

## Bảng Tiến Độ Thực Thi

| Giai đoạn | Hạng mục chính | Trạng thái | Commit | Ghi chú / Kết quả kiểm thử |
|---|---|---|---|---|
| **GĐ 1** | Universal Fetcher (`httpx` + auto-charset + SSRF + RateLimit) + Rule JSON Engine + Legado converter + Auto-Extractor + 14 site rules + CLI `probe`/`import-url` + nâng cấp `scraper.py` & `auto_check_novel.py` | ✅ Xong | `0216070` | Pytest 609/609, Lint 0 cảnh báo, Worker & Frontend 235/235 xanh |
| **GĐ 2** | Chrome Extension "1-Click Import" (`extension/extractor.js`, popup tab mới, context menu) + FastAPI `routers/extension_import.py` (Bearer Auth, CORS regex) | ✅ Xong | `04d033e` | Pytest 612/612, `node --check` 3 file JS + manifest OK, Lint sạch |
| **GĐ 3** | Nâng cấp VietPhrase (`phrases_dict.json` + local importer), `tools/instant_convert.py` (`?ban=convert`), đồng bộ local `/editions` API, `tools/rolling_translator.py` + `POST /api/novels/{slug}/prefetch-ai` | ✅ Xong | *(commit GĐ 3)* | Pytest 619/619, Lint sạch, tương thích 100% `migrate_to_cloudflare --edition convert` |
| **GĐ 4** | AI Auto-Rule Generator (`crawlers/rule_generator.py`, CLI `learn-site`) + `NovelProfile.mirror_urls` + mở rộng `source_finder.py` + Multi-Mirror Failover trong `auto_check_novel.py` | 🔄 Đang triển khai | — | — |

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
