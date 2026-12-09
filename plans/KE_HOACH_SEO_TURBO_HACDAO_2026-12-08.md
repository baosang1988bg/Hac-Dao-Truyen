# Kế hoạch kỹ thuật: Nâng cấp SEO Toàn diện (Áp dụng tinh gọn từ BoxiBoxi/seo-turbo)

Ngày: 2026-12-08 · Nhánh: `dev` · Người thực hiện: antigravity@mac · **Không chạm production**

> Tài liệu này thiết kế lộ trình nâng cấp Technical SEO & quy trình vận hành SEO cho `hacdaotruyen.com` (React 18 SPA + Cloudflare Worker `HTMLRewriter` + D1 + R2 Catalog Snapshot), chọn lọc các phần thực chiến từ `BoxiBoxi/seo-turbo` theo chế độ **Free Mode** (không phụ thuộc Wriai MCP, bỏ toàn bộ nhóm viết bài blog).

---

## 1. Bối cảnh & Phạm vi áp dụng `BoxiBoxi/seo-turbo`

| Nhóm trong `BoxiBoxi/seo-turbo` | Quyết định với HacDaoTruyen | Lý do kỹ thuật |
|---|---|---|
| `audit` | **Áp dụng & tùy biến sâu** | Hợp với mô hình SPA + Worker `HTMLRewriter`, cần kiểm toán định kỳ sitemap R2, canonical, `noindex`, JSON-LD, `.hd-ssr`, Core Web Vitals. |
| `striking`, `report` | **Áp dụng (Free Mode + CSV GSC)** | Phù hợp để lọc từ khóa tên truyện / tác giả / thể loại đang ở top 8–20 hoặc hiển thị cao nhưng CTR thấp. |
| `outline`, `write`, `plan`, `refresh` | **Loại bỏ** | Thiết kế cho blog/content marketing; HacDaoTruyen là kho 28.500+ truyện dịch có nội dung cố định theo chương. |
| `publish` & **Wriai MCP** | **Loại bỏ** | Hướng tới WordPress/Shopify/Ghost và đòi cấp quyền GSC cho bên thứ 3; HacDaoTruyen dùng Cloudflare Workers + D1 + R2 + GitHub Actions. |

### 4 Ràng buộc bất biến của dự án
1. **0 lượt đọc D1 phát sinh (bảo vệ gói Free 5 triệu `rows_read`/ngày):** Mọi nâng cấp SEO ngoài `/novel/:slug` (trang danh mục, trang tác giả, `noindex`, sitemap shards) **chỉ đọc cấu hình tĩnh hoặc R2 Catalog Snapshot** (`catalog/index-<version>.json` + `catalog/manifest.json`).
2. **Không đặt `<link rel="canonical">` cố định** trong `frontend/index.html` (trang `/` đi thẳng Static Assets; đặt cố định sẽ khiến mọi route chưa rewrite bị coi là bản sao trang chủ).
3. **Giữ tiêu đề Tiếng Việt:** Trường `title` trong `novel.json` và D1 luôn là tiếng Việt; tên gốc tiếng Trung chỉ nằm ở `original_title` → `alternateName` trong JSON-LD `Book`.
4. **Không chạm production trên nhánh `dev`:** Mọi thay đổi đều đi qua cổng chất lượng (`npm run lint`, `npm run test:worker`, `npm run test:frontend`, `npm run build --prefix frontend`) và chờ duyệt merge/deploy theo quy trình chuẩn.

---

## 2. Chẩn đoán hiện trạng (Audit Baseline — 2026-12-08)

### A. Nền tảng đã làm tốt trước đó
- `robots.txt` chặn AI scrapers (`GPTBot`, `ClaudeBot`, `CCBot`, `Bytespider`, `Amazonbot`) và các route cá nhân (`/admin`, `/login`, `/account`, `/library`, `/lich-su`, `/api/`).
- `/sitemap.xml` dùng **Sitemap Index** đọc từ R2 Catalog Snapshot (0 D1 reads), chia shard 5.000 truyện (`/sitemaps/static.xml`, `/sitemaps/novels-0.xml`…), cache edge 24h.
- `/novel/:slug` và `/novel/:slug/read/:chapter` đã có `HTMLRewriter` bơm `<title>`, `description`, `canonical`, `og:*`, JSON-LD (`Book`, `BreadcrumbList` escape `</script>`), `.hd-ssr`, và `noindex, follow` cho bản dịch phụ (`?ban=`).

### B. Các lỗ hổng phát hiện & Phân loại ưu tiên

| Mức | Route / File | Vấn đề | Tác động SEO | Trạng thái |
|---|---|---|---|---|
| **P0** | `src/index.js` (`sitemapXml` fallback) | Nhánh fallback D1 vẫn đưa `/library` vào sitemap dù `robots.txt` đã `Disallow: /library`. | Cảnh báo *"Submitted URL blocked by robots.txt"* trong GSC. | **Đã vá (GĐ 1)** |
| **P1** | `/cap-nhat`, `/epub`, `/cho-dich`, `/chinh-sach-bao-mat` | Chưa đi qua Worker rewrite → trả về `<title>`, `description`, `og:*` của trang chủ, thiếu `canonical`, JSON-LD, `.hd-ssr`. Query lọc `/epub?genre=...` dễ sinh URL trùng lặp. | Google coi các trang hub quan trọng là bản sao trang chủ hoặc index trùng tham số lọc. | **Đã vá (GĐ 1)** |
| **P1** | `/tac-gia/:author` | Không có SEO SSR/canonical/schema riêng ở tầng Worker. | Mất lượng tìm kiếm theo tên tác giả (*"truyện của …"*). | **Đã vá (GĐ 1)** |
| **P1** | `/admin*`, `/login`, `/account`, `/library`, `/lich-su`, `/logs`, `/novel/:slug/epub-reader` | Chưa có `<meta name="robots" content="noindex, nofollow" />` khi trả SPA fallback HTML. | Dễ bị báo *"Indexed, though blocked by robots.txt"* khi có link ngoài trỏ tới. | **Đã vá (GĐ 1)** |
| **P1** | `src/index.js`, `frontend/index.html` | Khi rewrite `HTMLRewriter`, `meta[name^="twitter:"]` bị xóa nhưng không chèn lại `twitter:title`, `twitter:description`, `twitter:image`; truyện thiếu bìa cũng mất `og:image`. | Link chia sẻ lên X/Discord/Telegram bị mất ảnh preview và tiêu đề thẻ. | **Đã vá (GĐ 1)** |
| **P1** | `frontend/src/pages/EpubCatalogPage.jsx` | Thiếu gọi `useDocumentTitle(...)`. | Tab trình duyệt và `page_title` gửi GA4 bị dính tiêu đề trang chủ khi điều hướng SPA. | **Đã vá (GĐ 1)** |
| **P1** | Route không tồn tại & `/the-loai/<slug-sai>` | Trả HTTP `200` với `index.html` trang chủ (không có `noindex`). | **Soft-404** làm loãng crawl budget và báo lỗi coverage trong GSC. | **Đã vá (GĐ 2)** |
| **P1** | `/sitemaps/authors-*.xml` | Chưa có sitemap shard cho trang tác giả dù dữ liệu `author` đã có sẵn trong R2 Catalog Snapshot. | Google khó khám phá nhanh hàng nghìn trang `/tac-gia/:author`. | **Đã vá (GĐ 2)** |
| **P2** | `.hd-ssr` chương đọc & `Book`/`Article` schema | Trang `/read/:chapter` chưa có link chương trước/chương sau trong `.hd-ssr` & `Article` schema; `Book` schema chưa gắn `bookFormat: EBook` cho truyện có EPUB. | Thiếu liên kết nội bộ cho crawler đi sâu chuỗi chương và thiếu tín hiệu rich result. | **Đã vá (GĐ 2)** |
| **P2** | Quy trình tối ưu từ khóa từ GSC | Chưa có script phân tích nhanh file CSV xuất từ Google Search Console (`Queries.csv` / `Pages.csv`). | Khó lọc có hệ thống truyện top 8–20 (*striking distance*) và cụm CTR thấp. | **Đã xong (GĐ 3)** |
| **P2** | Landing page thể loại (`/the-loai/:slug`) | Hiện lọc thể loại qua query `/epub?genre=...` (canonical gom về `/epub`). | Chưa có URL đích riêng cho từ khóa thể loại (*"truyện tiên hiệp"*, *"truyện huyền huyễn"*…). | **Đã xong (GĐ 3)** |

---

## 3. Lộ trình kỹ thuật trên nhánh `dev` (3 Giai đoạn)

### Giai đoạn 1 — Nền tảng Technical SEO & Skill dự án *(Hoàn thành — 2026-12-08)*
- [x] **Gỡ `/library` khỏi nhánh fallback D1 trong `sitemapXml()`** ([src/index.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/src/index.js#L249-L255)).
- [x] **Tách helper `rewriteSeoHtml()` và mở rộng `injectPageSeo()`** ([src/index.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/src/index.js#L423-L680)):
  - 4 trang công khai (`/cap-nhat`, `/epub`, `/cho-dich`, `/chinh-sach-bao-mat`): `title`, `description`, `canonical` sạch (bỏ query lọc), `CollectionPage`/`WebPage` + `BreadcrumbList`, `.hd-ssr` — **0 D1 reads**.
  - Trang tác giả `/tac-gia/:author`: giải mã UTF-8, escape XSS `</script>`, `ProfilePage` + `Person` + `BreadcrumbList`, `.hd-ssr` — **0 D1 reads**.
  - Route cá nhân/quản trị (`NOINDEX_ROUTE_RE`): chèn `<meta name="robots" content="noindex, nofollow" />` — **0 D1 reads**.
  - Social cards đầy đủ (`og:image`, `twitter:card`, `twitter:title`, `twitter:description`, `twitter:image`) với ảnh fallback `${origin}/og-banner.jpg`.
- [x] **Bổ sung `twitter:title` & `twitter:description` mặc định** ở [frontend/index.html](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/frontend/index.html#L22-L25).
- [x] **Bổ sung `useDocumentTitle`** theo bộ lọc `genre`/`#tag` ở [EpubCatalogPage.jsx](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/frontend/src/pages/EpubCatalogPage.jsx#L118-L125).
- [x] **Tạo skill `seo-turbo-hacdao` đồng bộ 2 bản:**
  - [.agents/skills/seo-turbo-hacdao/SKILL.md](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/.agents/skills/seo-turbo-hacdao/SKILL.md)
  - [.claude/skills/seo-turbo-hacdao/SKILL.md](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/.claude/skills/seo-turbo-hacdao/SKILL.md)
- [x] **Bổ sung & cập nhật unit test Worker:** [backend-upgrades.test.mjs](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tests/worker/backend-upgrades.test.mjs#L356-L361), [phase4-seo-security.test.mjs](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tests/worker/phase4-seo-security.test.mjs#L103-L162).

### Giai đoạn 2 — Chống Soft-404, Sitemap Tác giả R2 & Nâng cấp Schema/SSR *(Hoàn thành — 2026-12-09)*
- [x] **Chống Soft-404 có kiểm soát (0 D1 reads):** `injectNotFoundSeo()` trong [src/index.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/src/index.js#L583-L600) trả HTTP **404** kèm `<meta name="robots" content="noindex, nofollow" />`, `<title>Không tìm thấy trang (404) – Hắc Đạo Truyện</title>`, gỡ `canonical`, đồng thời giữ nguyên thân HTML SPA để `NotFoundPage` render mượt cho người dùng. Giữ nguyên hợp đồng test cho `/novel/:slug/read/<non-numeric>` và truyện ẩn.
- [x] **Sitemap Tác giả từ R2 Catalog Snapshot (`/sitemaps/authors-<n>.xml`) — 0 D1 reads:**
  - [tools/build_catalog_snapshot.py](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tools/build_catalog_snapshot.py#L64-L87) bổ sung `JUNK_AUTHORS` + `count_sitemap_authors()` ghi `total_authors` vào `manifest.json` (ở top-level, giữ nguyên tuyệt đối cấu trúc `manifest.stats`).
  - [src/index.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/src/index.js#L150-L206) bổ sung `extractSitemapAuthors()`, tự chèn `/sitemaps/authors-0.xml`… vào `<sitemapindex>` khi `manifest.total_authors > 0`, lọc bỏ nhãn nhiễu và tác giả < 2 truyện, sắp theo số truyện giảm dần, cache edge 24h.
- [x] **Nâng cấp `.hd-ssr` chương & `Book`/`Article` schema (0 D1 reads thêm):**
  - Mở rộng truy vấn PK có sẵn trong `injectNovelSeo()` thêm `has_epub, total_chapters` (vẫn 1 row read).
  - `Book` JSON-LD gắn `bookFormat: "https://schema.org/EBook"` khi `has_epub = 1`; `.hd-ssr` truyện gắn link `<a href="/tac-gia/...">Tác giả: ...</a>` và `Số chương`.
  - Trang chương `/novel/:slug/read/:chapter` sinh `Article` JSON-LD (gắn `isPartOf` về `Book`, không lặp `Book`) và thanh `<nav>` chương trước / mục lục / chương sau trong `.hd-ssr`.
- [x] **Kiểm thử Giai đoạn 2:** Đã bổ sung đầy đủ test Worker ở [phase4-seo-security.test.mjs](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tests/worker/phase4-seo-security.test.mjs#L164-L286) và Python ở [test_build_catalog_snapshot.py](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tests/test_build_catalog_snapshot.py#L145-L158).

### Giai đoạn 3 — Vận hành SEO bằng dữ liệu thật (GSC Free Mode) & Trang đích Thể loại *(Hoàn thành — 2026-12-09)*
- [x] **Công cụ CLI [tools/seo_gsc_striking.py](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tools/seo_gsc_striking.py) (+ unit test [tests/test_seo_gsc_striking.py](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/tests/test_seo_gsc_striking.py)):**
  - Thuần Python stdlib, đọc `Queries.csv` và `Pages.csv` xuất từ Google Search Console (hỗ trợ cả tiêu đề EN & VI, UTF-8 BOM, ngăn cách hàng nghìn `.`/`,` và số thập phân `.`/`,`).
  - Tự phân loại 3 nhóm: *Striking Distance* (vị trí `8–20`, xếp hạng theo tiềm năng `+click`), *CTR thấp* (top `1–8`, CTR `< 3%`), *Cannibalization* (`/read/N` chiếm ≥ 50% hiển thị so với `/novel/:slug`), kèm tùy chọn `--novels-dir` kiểm tra sức khỏe `novel.json` (tên tiếng Trung, synopsis ngắn, thiếu bìa/tác giả) và xuất Markdown/JSON.
- [x] **16 Trang đích Thể loại chuẩn SEO (`/the-loai/:genreSlug`) — 0 D1 reads:**
  - Worker (`SEO_GENRES` + `injectGenreSeo()` trong [src/index.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/src/index.js#L162-L180)) bơm `CollectionPage`, `BreadcrumbList` 3 cấp, canonical riêng, `.hd-ssr` có link thể loại liên quan; đưa toàn bộ 16 URL vào `/sitemaps/static.xml` và nhánh fallback D1; slug không hợp lệ trả HTTP 404 + `noindex`.
  - Frontend ([genreLabels.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/frontend/src/utils/genreLabels.js#L205-L240), [App.jsx](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/frontend/src/App.jsx#L86-L91), [EpubCatalogPage.jsx](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/frontend/src/pages/EpubCatalogPage.jsx#L94-L176), [analytics.js](file:///Users/sangpls/Documents/AI00/HacDaoTruyen/frontend/src/utils/analytics.js#L316)): tái dùng `EpubCatalogPage` lọc từ R2 Catalog, đồng bộ URL mượt khi đổi thể loại, nhận diện `page_type = 'genre'` trong GA4; slug lạ render `NotFoundPage`.

---

## 4. Đánh giá tác động tài nguyên (D1 / R2 / Worker)

| Thành phần | D1 `rows_read` phát sinh | R2 reads | Edge Cache |
|---|---|---|---|
| GĐ 1: Static pages + `/tac-gia/:author` + `noindex` | **0** | **0** | HTML `no-cache` (nhẹ, chạy `HTMLRewriter` streaming) |
| GĐ 2: Anti Soft-404 | **0** | **0** | HTML `no-cache` |
| GĐ 2: `/sitemaps/authors-*.xml` | **0** | **1 / 24h / shard** (đọc `catalog/index-<ver>.json`) | `24h` (`s-maxage=86400`) |
| GĐ 2: Bổ sung cột `has_epub` ở `injectNovelSeo` | **0 thêm** (vẫn 1 row PK `WHERE slug = ?`) | **0** | — |
| GĐ 3: `tools/seo_gsc_striking.py` | **0** (chạy local) | **0** | — |
| GĐ 3: `/the-loai/:genreSlug` | **0** (lọc R2 Catalog ở client) | **0** (tái dùng catalog cache) | — |

---

## 5. Kết quả kiểm chứng toàn bộ GĐ 1–3 (nhánh `dev`)

| Cổng kiểm tra | Lệnh | Kết quả |
|---|---|---|
| Lint Frontend + Worker syntax | `npm run lint` | **PASS** (ESLint `--max-warnings 0`, `node --check src/index.js` OK) |
| Unit test Worker (Miniflare + mock) | `npm run test:worker` | **198/198 PASS** |
| Unit test Frontend | `npm run test:frontend` | **241/241 PASS** |
| Kiểm tra Python (`seo_gsc_striking` & `build_catalog_snapshot`) | `py_compile` + self-test (cùng bộ pytest `tests/test_seo_gsc_striking.py`, `tests/test_build_catalog_snapshot.py`) | **PASS** (máy local không cài sẵn gói `pytest`, đã kiểm chứng trực tiếp mọi hàm & CLI) |
| Build Frontend production | `npm run build --prefix frontend` | **PASS** (2.61s) |
| Browser Smoke Test (Playwright + API giả lập) | `python3 tests/browser/smoke.py` | **PASS** (`local` + `cloud`: home, reader/navigation, admin login/detail, EPUB, cleanup) |

---

## 6. Checklist vận hành sau khi merge `dev` → `prod` & deploy

1. **Google Search Console → Sitemaps:** Gửi lại `https://hacdaotruyen.com/sitemap.xml`, kiểm tra trạng thái các shard `/sitemaps/static.xml` và `/sitemaps/novels-*.xml` (và `/sitemaps/authors-*.xml` sau GĐ 2).
2. **URL Inspection (Live Test):**
   - Kiểm tra `/epub`, `/cap-nhat`, `/cho-dich`, `/tac-gia/<tên-tác-giả>` có đúng `<title>`, `canonical`, JSON-LD và không báo trùng trang chủ.
   - Kiểm tra `/library` hoặc `/account` có `<meta name="robots" content="noindex, nofollow" />`.
3. **Rich Results Test / Social Debugger:** Kiểm tra 1 truyện có bìa và 1 truyện thiếu bìa xem `Book` + `BreadcrumbList` hợp lệ và `og:image`/`twitter:image` hiển thị đầy đủ.
4. **Sau 14–30 ngày:** Xuất `Queries.csv` + `Pages.csv` từ GSC và chạy quy trình `striking` qua skill `seo-turbo-hacdao` để tối ưu vòng tiếp theo.
