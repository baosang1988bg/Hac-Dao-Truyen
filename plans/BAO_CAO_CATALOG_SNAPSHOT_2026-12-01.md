# Catalog Snapshot — thay truy vấn quét bảng `novels` trên D1 (2026-12-01)

Nhánh: `feature/catalog-snapshot` (dựa trên `fix/d1-rows-read-abuse` đã rebase lên `origin/prod`).
Trạng thái: **ĐÃ TẠO SNAPSHOT R2 + ĐÃ DEPLOY** ngày 2026-12-01 09:20 (giờ VN), Version ID `cc232ddf-e3a8-44b4-b0ff-8baf74b5a748` (sau tinh chỉnh chip thể loại & `/epub`).

---

## 1. Sự cố

| Mục | Ghi nhận |
|---|---|
| Hiện tượng | D1 hết hạn mức **5 triệu rows_read/ngày** (gói Free) mỗi ngày dù chỉ ~20 người dùng thật |
| Hậu quả | Từ lúc hết quota tới 00:00 UTC (07:00 giờ VN), mọi API dùng D1 trả **500** (`/api/stats`, `/api/novels`, `/api/novels/genres`…). Đã kiểm chứng trực tiếp lúc 06:59 → 07:00 ngày 01/12/2026 |
| Quy mô dữ liệu | 28.498 truyện published (`/api/stats`) |
| Lỗ hổng còn mở trên production | Header `Authorization: Bearer <rác>` vẫn bỏ qua edge cache (`X-Worker-Cache: BYPASS`). Bản vá nằm ở `fix/d1-rows-read-abuse` nhưng chưa deploy |

### Vì sao 20 người dùng vẫn ra 5 triệu dòng

1. **Một lần quét bảng `novels` ≈ 28,5k rows_read.** Chỉ ~175 lần quét/ngày là cạn hạn mức. Các truy vấn quét bảng:
   - tìm kiếm `LIKE '%q%'` trên title/slug/author/original_title;
   - lọc thể loại `genre LIKE` (tới 16 biến thể);
   - `sort=rating` (biểu thức tính, không có index) và `sort=title`;
   - `COUNT(*)` cho `total` của mọi trang danh sách (kể cả trang chủ);
   - `SELECT DISTINCT genre` (`/api/novels/genres`), `SUM(...)` (`/api/stats`).
2. **Edge cache (Cache API) chỉ nằm ở từng colo.** Bot/crawler gọi từ nhiều datacenter → mỗi colo tự chạy lại truy vấn. Ví dụ COUNT nhớ 15 phút/colo: 20 colo × 96 lượt/ngày × 28,5k ≈ **55 triệu** dòng (lý thuyết) — chỉ riêng con số `total`.
3. **Mỗi từ khoá/thể loại/trang là 1 cache key mới** → bot đổi từ khoá liên tục là MISS liên tục.

---

## 2. Giải pháp: Catalog Snapshot

Ý tưởng: **D1 là nguồn ghi; danh sách để đọc/tìm kiếm là một bản chụp tính sẵn.** Người xem (và bot) không còn cách nào bắt D1 quét bảng.

```
GitHub Actions (sau mỗi lần sync/dịch + 1 lần/ngày)
  tools/build_catalog_snapshot.py
    ├─ đọc D1 1 lượt theo khoá chính (keyset 5.000 dòng/lần)  ≈ 28,5k rows_read
    └─ ghi R2 (chỉ khi nội dung đổi):
         catalog/index-<hash>.json   mọi truyện, dạng cột gọn
         catalog/manifest.json       version + counts + stats + genres_raw

Worker (src/index.js)
  GET /api/catalog/manifest          → {version, index_url, total_novels}   (memo 5 phút)
  GET /api/catalog/index/<hash>      → stream nguyên file R2, cache 1 năm (immutable)
  /api/stats, /api/novels/genres     → lấy từ manifest (0 rows_read)
  /api/novels (khách, không q/genre) → total lấy từ manifest (bỏ COUNT(*))
  /api/novels (khách, q|genre|sort=rating|title) → 409 use_catalog

Trình duyệt (frontend/src/utils/catalog.js)
  apiCache.cachedGet('/novels', {q|genre|sort=rating|title})
    → tải index 1 lần (cache trình duyệt 1 năm theo hash)
    → tìm (có dấu/không dấu, tên gốc, slug) / lọc thể loại / status / EPUB / sắp xếp / phân trang tại máy
    → "làm đầy" đúng trang đang hiện bằng /api/novels?slugs=... (≤ 24 dòng D1/lô, nhớ 5 phút)
```

### 2.1 Định dạng dữ liệu

**`catalog/index-<version>.json`**
```json
{ "v": 1, "version": "a1b2c3d4e5f60718", "generated_at": "2026-12-01T00:00:00Z",
  "fields": ["slug","title","original_title","author","genre","status","total_chapters",
             "chapter_count","views","updated_at","has_epub","rating","rating_count"],
  "rows": [["lanh-chua","Lãnh Chúa…","领主…","Tác giả","Tiên Hiệp, Hệ Thống","ongoing",1500,1200,50,1796032800,0,4.5,2], …] }
```
- `version` = 16 ký tự đầu sha256 của `rows` → nội dung không đổi thì không ghi R2, tên file không đổi.
- `updated_at` là epoch giây. Không có `cover_url`/`synopsis` (tiết kiệm ~2 MB); lấy ở bước làm đầy.
- Kích thước ước tính với 28,5k truyện: **~3,6 MB thô, ~0,5–1 MB sau nén** (Cloudflare tự nén gzip/brotli).
- Frontend đọc theo **tên cột** (`fields`) → thêm cột mới ở cuối không làm hỏng bản frontend cũ.

**`catalog/manifest.json`**
```json
{ "v": 1, "version": "…", "generated_at": "…", "index_key": "catalog/index-<version>.json",
  "total_novels": 28498,
  "counts": { "all|0": 28498, "all|1": …, "ongoing|0": …, "ongoing|1": …, "completed|0": …, "completed|1": … },
  "stats":  { "total_novels": …, "total_chapters": …, "total_glossary": …, "translated_chapters": …, "translated_novels": … },
  "genres_raw": ["Tiên Hiệp, Hệ Thống", "cultivation", …] }
```
- `counts` khoá `<status|all>|<has_epub 0/1>` — `|0` = không lọc EPUB.
- Worker kiểm tra manifest (`v === 1`, version hex, `index_key` khớp, `counts` là object); sai → bỏ qua, dùng đường D1 cũ.

### 2.2 An toàn khi triển khai

- **Deploy Worker trước khi có snapshot vẫn an toàn**: không có manifest → mọi route chạy y như cũ (memo "không có" 1 phút/isolate, rồi thử R2 lại).
- **Frontend tự rơi về API cũ** nếu không tải được catalog (404/mạng).
- Admin (token thật) không bị ảnh hưởng: `/api/novels` admin vẫn tìm kiếm trên D1, `/api/stats` admin vẫn tính trực tiếp từ D1.
- Index chỉ được phục vụ theo tên hex hợp lệ (`/^[a-f0-9]{8,64}$/`) — không đọc được key R2 tuỳ ý.
- Lượt HIT index không tính vào rate limit; MISS (phải đọc R2) đi qua `PUBLIC_RATE_LIMITER`.

---

## 3. Chi phí trước / sau (ước tính)

| | Trước | Sau |
|---|---|---|
| Tạo snapshot | — | ~28,5k rows_read × (2 lần sau dịch + 1 lần/ngày) ≈ **~85k/ngày** |
| Tìm kiếm / lọc thể loại / sort rating, title | ~28,5k dòng mỗi MISS | **0** (tại máy) + ≤ 24 dòng để làm đầy trang |
| `total` của danh sách | COUNT(*) ~28,5k / colo / 15 phút | **0** (manifest) |
| `/api/stats`, `/api/novels/genres` | SUM/DISTINCT ~28,5k / colo / 1–6 giờ | **0** |
| Bot spam từ khoá ngẫu nhiên | ~28,5k dòng/lượt (giới hạn 20 lượt/phút/IP) | 409, 0 dòng |
| R2 Class B (đọc) | — | 1 lượt / colo / 5 phút (manifest) + 1 lượt / colo / phiên bản (index) — rất xa hạn mức 10 triệu/tháng |
| R2 Class A (ghi) | — | 2 lượt / lần nội dung đổi |

Còn lại trên D1: danh sách sort `updated_at`/`views`/`chapter_count` (có index, `LIMIT` nhỏ), chi tiết truyện, mục lục, nội dung chương, dữ liệu người dùng — đều tra theo index/khoá chính.

**Chưa đo được con số thật** vì chưa xem được trang D1 → Metrics → Queries (cần đăng nhập Cloudflare). Nên đối chiếu sau khi deploy (mục 6).

---

## 4. Thay đổi trong mã

| File | Thay đổi |
|---|---|
| `tools/build_catalog_snapshot.py` (mới) | Đọc D1 keyset theo slug qua `wrangler d1 execute --json`; tự lùi về `0` nếu chưa có cột `chapter_count` (migration 014); dựng index + manifest; so `version` với manifest trên R2, không đổi → không ghi; ghi index **trước**, manifest **sau**. `--dry-run`, `--from-json`, `--force`, `--out-dir`. Cần `HACDAO_ALLOW_CLOUD_WRITES=true` để ghi R2 |
| `.github/workflows/build_catalog.yml` (mới) | Chạy sau `Auto Check & Translate`, `Publish Range`, `Translate Range`, `Cloud-to-Cloud Sync` (`workflow_run`), cron 02:41 giờ VN hằng ngày, và chạy tay (tuỳ chọn `force`). Gate `vars.ALLOW_CLOUD_WRITES == 'true'` như các workflow ghi cloud khác |
| `src/index.js` | Khối "Catalog snapshot (R2)": `loadCatalogManifest` (memo isolate → Cache API → R2), `needsCatalogQuery`, `catalogTotalFor`, `catalogStats`, route `/api/catalog/manifest` + `/api/catalog/index/:version`; `/api/novels` trả 409 `use_catalog` cho khách khi cần quét bảng, `total` từ manifest; `getNovels(..., { knownTotal })`; tách `genresResponse(rawList)` khỏi `getGenres`; `/api/stats` khách lấy từ manifest |
| `frontend/src/utils/catalog.js` (mới) | `foldText`, `needsCatalog`, `buildCatalog`, `queryCatalog` (thuần), `loadCatalog`, `catalogNovels` (tải + làm đầy qua `fetchNovelsBySlugsBatch`), bảng `WORKER_GENRE_ALIASES` để lọc khớp nhãn chip của Worker |
| `frontend/src/utils/apiCache.js` | `cachedGet('/novels', …)` tự chuyển sang catalog khi có `q`/`genre`/`sort=rating|title`; lỗi → API cũ. Mọi trang dùng `cachedGet` (Trang chủ tìm kiếm, `AllNovelsSection` lọc thể loại, `TruyenTrungRankings` tab đánh giá, `EpubCatalogPage`) hưởng luôn, không phải sửa từng trang |
| `.gitignore` | Bỏ qua `catalog_snapshot/` (đầu ra cục bộ) |
| Test | `tests/test_build_catalog_snapshot.py` (10), `tests/worker/catalog.test.mjs` (7), `frontend/tests/catalog.test.mjs` (8) |

---

## 5. Kết quả kiểm thử (sandbox Linux)

| Bộ test | Kết quả |
|---|---|
| `pytest tests/test_build_catalog_snapshot.py` | 10/10 ✅ |
| Worker mock (`node --test tests/worker/*.test.mjs`) | 52/68 — **16 file lỗi giống hệt trước khi sửa**: cần `workerd` bản Linux (node_modules hiện là bản Windows). Toàn bộ test không cần Miniflare đều xanh, gồm 7 test catalog mới |
| Frontend (`node --test frontend/tests/*.test.mjs`) | 215/215 ✅ |
| ESLint `catalog.js`, `apiCache.js` | sạch ✅ |
| `vite build`, test Miniflare | **chưa chạy** (esbuild/rollup/workerd chỉ có bản Windows) → chạy trên Windows |

### Kết quả trên Windows (2026-12-01 09:07 giờ VN)

| Bộ kiểm tra | Kết quả | Ghi chú |
|---|---|---|
| `npm run test:worker` | 174/174 ✅ | Gồm Miniflare (`fail: 0`, `skipped: 0`) |
| `npm run test:frontend` | 215/215 ✅ | `fail: 0`, `skipped: 0` |
| `python -m pytest -q -p no:cacheprovider tests/test_build_catalog_snapshot.py` | 10/10 ✅ | Sau khi sửa epoch `updated_at` (`1764496800` → `1796032800`) và dùng `--command=` trong `d1_select` cho Wrangler 4 |
| `npm run lint` | Sạch ✅ | ESLint `--max-warnings 0` + `node --check src/index.js` |
| `npm run build --prefix frontend` | OK ✅ | `vite build` 2.25s |

---

## 6. Hướng dẫn triển khai (theo thứ tự)

1. **Kiểm tra trên Windows** (trong `E:\AOO\HacDaoTruyen\.wt\catalog` hoặc sau khi merge):
   ```bash
   npm run test:worker
   npm run test:frontend
   python -m pytest -q tests/test_build_catalog_snapshot.py
   npm run lint && npm run build:frontend
   ```
2. **Tạo snapshot đầu tiên** (máy đã `wrangler login`):
   ```bash
   python tools/build_catalog_snapshot.py --dry-run          # xem số truyện + kích thước
   set HACDAO_ALLOW_CLOUD_WRITES=true
   python tools/build_catalog_snapshot.py                    # ghi R2
   ```
   Hoặc push nhánh rồi chạy tay workflow **Build Catalog Snapshot (R2)**.
3. **Deploy** (`npm run deploy` hoặc workflow Deploy Production). Thứ tự 2 ↔ 3 không bắt buộc — Worker không có manifest thì chạy như cũ.
4. **Kiểm tra sau deploy**:
   - `GET /api/catalog/manifest` → 200, có `index_url`;
   - `GET /api/novels?q=abc` (không token) → 409 `use_catalog`;
   - Trang chủ gõ tìm kiếm, bấm chip thể loại, tab "Đánh giá" của bảng xếp hạng, trang `/epub` lọc → có kết quả;
   - Cloudflare → D1 → Metrics: rows_read/ngày giảm từ ~5 triệu xuống mức chục–vài trăm nghìn.

### Lưu ý vận hành
- **Takedown/restore hoặc sửa tay D1**: catalog cập nhật ở lần chạy kế tiếp (tối đa ~24 giờ). Muốn hiện ngay → chạy tay workflow Build Catalog. Truyện bị gỡ vẫn có thể hiện trong kết quả tìm kiếm tới lúc đó, nhưng trang chi tiết/chương vẫn bị chặn theo cơ chế takedown hiện có (nội dung chương kiểm tra `published` trước cache).
- Số `total` / thống kê trang chủ trễ tối đa tới lần snapshot kế tiếp — chấp nhận được.
- Lần đầu mở tính năng tìm kiếm/lọc, trình duyệt tải ~0,5–1 MB; các lần sau dùng cache trình duyệt (tên file theo hash, cache 1 năm).
- Muốn tắt catalog khẩn cấp: xoá `catalog/manifest.json` trên R2 → trong ≤ 5 phút mọi thứ quay về đường D1 cũ.
- File index cũ không tự xoá; mỗi phiên bản ~3–4 MB, chỉ sinh khi nội dung đổi. Có thể dọn tay trong R2 (`catalog/index-*.json` khác version hiện tại).

---

## 7. Việc nên làm thêm (ngoài phạm vi nhánh này)

1. **Deploy `fix/d1-rows-read-abuse` càng sớm càng tốt** (đã gộp sẵn trong nhánh này) — đang mở lỗ bypass cache bằng token rác.
2. **Chặn bot ở tầng Cloudflare** (không cần code): bật Bot Fight Mode; WAF custom rule *Managed Challenge* cho `/api/*` khi không có `Referer`/`Origin` của hacdaotruyen.com và không phải `cf.client.bot` hợp lệ.
3. **Đối chiếu D1 → Metrics → Queries** sau 24 giờ để tìm truy vấn tốn kém còn sót (vd `chapterStatsForRows` cho truyện dài, mục lục chương).
4. Cân nhắc dùng `novels.chapter_count` cho hiển thị danh sách (bỏ hẳn đếm từ bảng `chapters`).

---

## 8. Kết quả triển khai

- **Số truyện / version / kích thước index (thô)**: `28.498` truyện, version `8ccc836a083a1663`, index `5.130 KB`.
- **Thời điểm ghi R2**: `2026-12-01 09:07:03` (giờ VN) — đã đẩy `catalog/index-8ccc836a083a1663.json` và `catalog/manifest.json`.
- **Version ID deploy**: `dae7d03b-b81b-4ec8-a275-4a6617b75896`.
- **Kiểm tra sau deploy (API)**:
  - `GET /api/catalog/manifest` → **Đạt** (`200 OK`, `index_url: "/api/catalog/index/8ccc836a083a1663"`, `total_novels: 28498`).
  - `GET /api/catalog/index/8ccc836a083a1663` → **Đạt** (`200 OK`, `Cache-Control: public, max-age=31536000, s-maxage=31536000, immutable`; lần 1 `X-Worker-Cache: MISS`, lần 2 `X-Worker-Cache: HIT`).
  - `GET /api/novels?q=abc` → **Đạt** (`409 Conflict`, `"use_catalog": true`).
  - `GET /api/stats` & `GET /api/novels/genres` → **Đạt** (`200 OK`; `total_novels: 28498`, `total_chapters: 15551508`, `total_glossary: 567`, `translated_chapters: 6290`, `translated_novels: 18`; genres `["Đô Thị","Huyền Huyễn","Tiên Hiệp","Tu Tiên","Khác"]`).
  - `GET /api/novels?sort=updated_at&limit=30` → **Đạt** (`200 OK`, `total=28498`, `count=30`).
  - `GET /api/stats` với `Authorization: Bearer junk` → **Đạt** (`200 OK`, `X-Worker-Cache: HIT`, không `BYPASS`).
- **Kiểm tra sau deploy (trình duyệt `https://hacdaotruyen.com`)**:
  - Tìm kiếm trang chủ (`"lãnh chúa"`) → **Đạt** (24 kết quả qua catalog).
  - Bảng xếp hạng tab `"BXH Đánh Giá"` → **Đạt** (10 truyện).
  - Trang `/epub` tìm kiếm (`"tiên"`) → **Đạt** (3.214 kết quả); lọc chip thể loại: `"Tu Tiên"` (13), `"Khác"` (6) có kết quả, riêng `"Tiên Hiệp"`, `"Huyền Huyễn"`, `"Đô Thị"` trên `/epub` trả 0 truyện (cần kiểm tra thêm ánh xạ thể loại cho truyện EPUB).
  - Console trình duyệt → **Đạt** (0 lỗi Console).

---

## 9. Các việc cần tinh chỉnh sau triển khai

1. **Chip thể loại rỗng trên `/epub` (`Tiên Hiệp`, `Huyền Huyễn`, `Đô Thị`)**:
   - **Nguyên nhân đã xác định**: `27.522 / 28.498` truyện hiện mang chuỗi lỗi `"Tiên Hiệp, Huyền Huyễn, Đô Thị"` (bug crawler cũ). `catalog.js` (`genreKeys`) chủ đích bỏ qua chuỗi này qua `isKnownBadGenre()`, nhưng Worker `genresResponse(manifest.genres_raw)` vẫn tách chuỗi này thành 3 chip riêng → bấm vào ra 0 truyện.
   - **Ngắn hạn**: ✅ **Đã thực hiện** (2026-12-01 09:20): bỏ `isKnownBadGenreCombo` trong `genresResponse` (`src/index.js`, +1 unit test trong `tests/worker/catalog.test.mjs`) → `workers.dev/api/novels/genres` trả `["Tu Tiên","Khác"]` (edge cache `hacdaotruyen.com` tự làm mới sau TTL 1 giờ).
   - **Dài hạn**: chạy `tools/fix_epub_metadata.py` làm sạch cột `genre` trên D1 cho 27,5k truyện, rồi chạy lại `build_catalog_snapshot.py`.
2. **Phụ đề `"Đang tải..."` khi 0 kết quả trên `/epub`**:
   - ✅ **Đã thực hiện** (2026-12-01 09:20): tại `frontend/src/pages/EpubCatalogPage.jsx` dòng 132 đổi sang `{loading ? 'Đang tải...' : `${fmtNumber(total)} truyện`}`. Đã deploy cùng Version ID `cc232ddf-e3a8-44b4-b0ff-8baf74b5a748` (`test:worker` 175/175, `test:frontend` 215/215, `lint` sạch, `build` OK).
3. **Kích hoạt tự động cập nhật snapshot**:
   - Merge `feature/catalog-snapshot` → `prod` (qua PR) để workflow `.github/workflows/build_catalog.yml` tự chạy sau các workflow dịch/sync và cron hằng ngày.
4. **Kiểm tra định kỳ 503 ở `/cap-nhat` & D1 Metrics**:
   - Ghi nhận 1 request `GET /cap-nhat` trả `HTTP 503` thoáng qua khi kiểm tra trình duyệt (trang vẫn hiển thị sau đó).
   - Đối chiếu **Cloudflare → D1 → Metrics** sau 24 giờ để xác nhận `rows_read/ngày` giảm từ ~5 triệu xuống mức mục tiêu.
