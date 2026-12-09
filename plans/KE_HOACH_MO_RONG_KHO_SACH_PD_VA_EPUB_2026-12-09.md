# Kế Hoạch Mở Rộng Kho Sách Hợp Pháp (Wikisource, Project Gutenberg) & Tách Chương EPUB Sẵn Có

> **Ngày lập:** 2026-12-09
> **Mục tiêu:** Mở rộng nhanh kho sách/truyện đọc online chất lượng cao cho `hacdaotruyen.com` theo 3 hướng an toàn, chi phí **0đ** (tận dụng GitHub Actions Free, Gemini/Groq Free Tier, Cloudflare Free Tier), đạt **100% kiểm toán bản quyền** ([legal_audit_pd.py](../tools/legal_audit_pd.py)) và không vượt ngân sách D1/R2.

---

## 0. Hiện Trạng Thực Tế (đo ngày 2026-12-09)

Kết quả đối chiếu thực tế từ `tools/catalog_gap.py --targets tools/pd_sources.json`, `tools/legal_audit_pd.py`, và `tools/budget_status.py`:

| Nguồn | Tổng mục tiêu (`pd_sources.json`) | Đã có ở local | Đã có bản Việt | Đã online (`chapter_count > 0`) | Việc tồn đọng chính |
|---|---:|---:|---:|---:|---|
| **Hướng 1: Wikisource tiếng Việt** | 48 bộ | 48 bộ (1.255 ch) | 48 bộ | **2 bộ** (`viet-nam-su-luoc`, `viet-nam-phong-tuc`) | **46 bộ đã crawl & kiểm toán 100%, chỉ chờ công bố** + quét mở rộng thêm |
| **Hướng 2: Project Gutenberg (Anh → Việt + `?ban=en`)** | 30 bộ | 30 bộ `raw_en` (779 ch) | **0 bộ** | **0 bộ** | Dịch 0đ bằng Gemini/Groq Free + công bố song ngữ |
| **Hướng 3: Tách chương từ EPUB sẵn có** | 8 bộ ưu tiên | 0 bộ tách local (8/8 đã có trên Google Drive) | 0 bộ | **0 bộ** (mới có EPUB) | Tải/đọc EPUB → tách `.md` bằng `epub_to_chapters.py` → công bố theo lô |

- **Kiểm toán pháp lý hiện tại (`tools/legal_audit_pd.py`):** ✅ **100% PASS** cho cả 48 bộ Wikisource + 30 bộ Gutenberg (mốc năm mất tác giả & dịch giả ≤ 1975 theo Điều 27 Luật SHTT VN).
- **Ngân sách Cloudflare Free Tier (ngày 2026-12-09):**
  - D1 ghi hôm nay: `463 / 100.000` (0,5% — còn dư **99.537** dòng ghi).
  - R2 Class A (ghi) tháng: `234 / 1.000.000` (0,0% — còn dư **999.766** lượt ghi).
  - ⚠️ R2 dung lượng hiện tại: **25,3 GB / 10 GB Free** → **chỉ đẩy file `.md` nhẹ lên R2, tuyệt đối KHÔNG đẩy thêm file `.epub` mới lên R2** (giữ nguyên nguyên tắc trong `publish_pd_books.yml`).
- **Điều kiện tiên quyết trên GitHub Actions:**
  - Xác nhận repo variables/secrets: `ALLOW_CLOUD_WRITES=true`, `HACDAO_SYNC_KEY`, `GEMINI_API_KEY` (hoặc `GEMINI_API_KEYS` / `GROQ_API_KEY`), và bổ sung `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` nếu muốn `build_catalog.yml` tự động làm mới R2 Catalog Snapshot sau mỗi đợt công bố.
  - Luôn tuân thủ concurrency group `cloud-sync`: **chạy từng workflow một, chờ hoàn tất mới chạy tiếp**.

---

## 1. Bảng Tiến Độ Tổng Thể

| Giai đoạn | Hạng mục | Trạng thái | Sản lượng dự kiến |
|---|---|---|---|
| **Phase 1A** | Công bố 46 bộ Wikisource đã crawl sẵn (2 lô × 25 bộ) | ⬜ Chờ chạy | +46 đầu sách Việt (~1.255 chương), 0đ |
| **Phase 1B** | Quét mở rộng danh mục Wikisource mới + kiểm toán pháp lý + crawl | ⬜ Chờ chạy | +30–50 đầu sách Việt mới (Phạm vi Công cộng) |
| **Phase 2A** | Dịch 0đ lô mở đầu 5 cuốn Gutenberg ngắn (`starter_batch`) + đẩy song ngữ `?ban=en` | ⬜ Chờ chạy | +5 đầu sách kinh điển song ngữ |
| **Phase 2B** | Dịch cuốn chiếu 25 bộ Gutenberg còn lại (ưu tiên sách ≤ 15 chương trước) | ⬜ Chờ chạy | +25 đầu sách kinh điển (~779 chương tổng) |
| **Phase 2C** | Mở rộng danh sách Gutenberg (Tâm Lý, Kinh Doanh, Trinh Thám, Khoa Học) | ⬜ Chờ chạy | +20–30 đầu sách mới |
| **Phase 3A** | Tách chương & QA 8 bộ EPUB ưu tiên (`kiem-lai`, `muc-than-ky`, `tru-tien`...) | ⬜ Chờ chạy | +8 bộ truyện hot có chương đọc online & index SEO |
| **Phase 3B** | Chọn lọc & tách tiếp top 20–30 EPUB lượt xem cao nhất từ GA4/catalog | ⬜ Chờ chạy | +20–30 bộ truyện traffic cao |
| **Hậu kỳ** | Làm mới R2 Catalog Snapshot (`build_catalog.yml`) + ghi `.agents/WORKLOG.md` | ⬜ Sau mỗi đợt | Cập nhật `/epub`, `/the-loai/*`, `/tac-gia/*`, Sitemap Index |

---

## 2. Chi Tiết Triển Khai 3 Hướng

### Hướng 1: Mở Rộng Kho Sách Tiếng Việt Từ Wikisource (`vi.wikisource.org`)

Đây là hướng **nhanh nhất và sạch bản quyền 100%** — có thể lên sóng ngay 46 bộ trong hôm nay vì toàn bộ văn bản đã crawl sẵn ở `novels/<slug>/translated/`.

#### Phase 1A — Công bố ngay 46 bộ đã sẵn sàng (chạy qua GitHub Actions)
1. Kiểm tra lại trên nhánh `prod` đã có đủ 48 thư mục `novels/<slug>/translated/` và workflow `.github/workflows/publish_pd_books.yml` (nếu mới ở `dev` thì merge `dev` → `prod` trước).
2. Chạy đợt 1 (25 cuốn đầu) và chờ xong:
   ```bash
   gh workflow run publish_pd_books.yml --ref prod -f batch_limit=25 -f batch_offset=0 -f with_en_edition=false
   ```
3. Sau khi đợt 1 hoàn tất, chạy đợt 2 (các cuốn còn lại):
   ```bash
   gh workflow run publish_pd_books.yml --ref prod -f batch_limit=25 -f batch_offset=25 -f with_en_edition=false
   ```
4. **Ước lượng tài nguyên:** ~1.255 file `.md` → ~1.350 R2 Class A writes (< 0,2% tháng) và ~2.600 D1 writes (< 3% ngày).

#### Phase 1B — Mở rộng thêm 30–50 đầu sách mới từ Wikisource
1. Chạy discovery ở local (trên nhánh `feature/pd-wikisource-wave2`) để tìm ứng viên mới có ≥ 3 chương:
   ```bash
   python3 tools/discover_wikisource_categories.py \
     --min-subpages 3 \
     --limit 60 \
     --out plans/ws_candidates_wave2.json
   ```
   Có thể mở rộng thêm thể loại ngoài 7 thể loại mặc định: `"Thể loại:Truyện dài"`, `"Thể loại:Truyện ký"`, `"Thể loại:Ký sự"`, `"Thể loại:Truyện dịch"`, `"Thể loại:Triết học"`.
2. **Rà soát pháp lý bắt buộc trước khi gộp vào `tools/pd_sources.json`:**
   - Xác minh năm mất của **cả tác giả gốc VÀ dịch giả** (nếu là tác phẩm dịch) phải **≤ 1975** (trọn 50 năm theo Điều 27 Luật SHTT VN).
   - Điền đủ `author_death_year`, `translator_death_year` (nếu có), `rights` (ghi rõ `Phạm vi công cộng` + `CC BY-SA 4.0`), `genre` chuẩn theo `tools/genre_taxonomy.py`.
3. Kiểm toán cứng & crawl:
   ```bash
   python3 tools/legal_audit_pd.py
   python3 tools/crawl_wikisource.py --slug <slug-moi>   # test 1-2 cuốn trước
   python3 tools/crawl_wikisource.py --all --delay 1.0   # tự resume, bỏ qua cuốn đã có
   python3 tools/legal_audit_pd.py
   ```
4. Commit `tools/pd_sources.json` + `novels/<slug>/` (`git add -f novels/<slug>/translated`), mở PR/merge lên `prod`, rồi chạy `publish_pd_books.yml` cho các slug mới.

---

### Hướng 2: Mở Rộng Kho Sách Kinh Điển Thế Giới Song Ngữ Từ Project Gutenberg (0đ)

Toàn bộ 30 bộ trong `tools/pd_sources.json` đã tải sẵn `raw_en/*.md` (tổng **779 chương**), đã tách sạch boilerplate Gutenberg và đạt 100% `legal_audit_pd.py`. Điểm mạnh khác biệt của HacDaoTruyen là đọc được **cả bản dịch Việt lẫn nguyên tác Anh (`?ban=en`)**.

#### Phase 2A — Dịch & công bố lô mở đầu 5 cuốn ngắn (`starter_batch`)
- Danh sách 5 cuốn cấu hình sẵn trong `tools/translate_gutenberg.py`:
  1. `the-prince-machiavelli` (*Quân Vương*)
  2. `art-of-money-getting-barnum` (*Nghệ Thuật Kiếm Tiền*)
  3. `sherlock-holmes-study-in-scarlet` (*Chiếc Nhẫn Tình Cờ*)
  4. `sherlock-holmes-sign-of-four` (*Dấu Bộ Tứ*)
  5. `alice-in-wonderland` (*Alice Ở Xứ Sở Thần Tiên*)
- Cách chạy 0đ qua GitHub Actions (đã khóa cứng chỉ dùng Gemini Free / Groq Free, chặn DeepSeek trả phí):
  ```bash
  gh workflow run translate_gutenberg_free.yml --ref prod \
    -f starter_batch=true \
    -f limit=5 \
    -f publish=true \
    -f with_en_edition=true
  ```
- Mỗi lượt dịch tối đa `5` chương/cuốn (~25 chương/lượt) để vừa khít quota Gemini Free/ngày; lặp lại 2–3 ngày là xong trọn 5 cuốn kèm bản `?ban=en`.

#### Phase 2B — Dịch cuốn chiếu 25 bộ Gutenberg còn lại (ưu tiên ngắn → dài)
Ưu tiên theo số chương tăng dần để sớm có nhiều đầu sách hoàn chỉnh cho SEO:
1. **Nhóm rất ngắn (1–13 chương):** `time-machine-hg-wells` (1 ch), `aesops-fables` (5 ch), `andersens-fairy-tales` (6 ch), `arsene-lupin-gentleman-burglar` (9 ch), `the-republic-plato` (10 ch), `sherlock-holmes-adventures` (12 ch), `sherlock-holmes-memoirs` (12 ch), `art-of-war-sun-tzu-en` (13 ch).
2. **Nhóm trung bình (14–30 chương):** `meditations-marcus-aurelius`, `the-crowd-gustave-le-bon`, `self-help-samuel-smiles`, `origin-of-species-darwin`, `relativity-einstein`, `dracula-bram-stoker`, `frankenstein-mary-shelley`, `around-the-world-80-days`...
3. **Nhóm dài (> 30 chương):** `count-of-monte-cristo`, `three-musketeers`, `crime-and-punishment`, `pride-and-prejudice`, `wealth-of-nations-adam-smith`, `twenty-thousand-leagues-verne`.

Lệnh chạy từng cuốn qua GitHub Actions:
```bash
gh workflow run translate_gutenberg_free.yml --ref prod \
  -f slug=time-machine-hg-wells \
  -f limit=10 \
  -f publish=true \
  -f with_en_edition=true
```

#### Phase 2C — Mở rộng thêm 20–30 cuốn Gutenberg mới (đợt 2)
Ưu tiên các tác phẩm kinh điển nổi tiếng, tác giả mất ≤ 1955 (an toàn cả Luật SHTT VN lẫn luật bản quyền quốc tế):
- **Tâm lý / Triết học / Kỹ năng:** *Think and Grow Rich* (chỉ chọn ấn bản PD xác minh kỹ — hoặc ưu tiên *As a Man Thinketh* của James Allen m.1912, *The Science of Getting Rich* của Wallace D. Wattles m.1911, *Letters from a Stoic* / *On the Shortness of Life* của Seneca, *Enchiridion* của Epictetus, *Nicomachean Ethics* của Aristotle).
- **Trinh thám / Kinh dị:** Các tập *Arsène Lupin* khác, *Edgar Allan Poe*, *Agatha Christie* (chỉ các đầu sách xuất bản trước 1929 đã hết hạn tại Mỹ, lưu ý tác giả mất 1976 → **chưa qua mốc 1975 của Luật SHTT VN** → **KHÔNG đưa vào trước năm 2027**!).
- **Văn học / Khoa huyễn:** *The War of the Worlds* (H.G. Wells, m.1946), *The Invisible Man* (H.G. Wells), *Journey to the Center of the Earth* (Jules Verne, m.1905), *The Picture of Dorian Gray* (Oscar Wilde, m.1900), *The Metamorphosis* (Franz Kafka, m.1924).

Quy trình thêm mới: cập nhật `tools/pd_sources.json` → `python3 tools/legal_audit_pd.py` → `python3 tools/crawl_gutenberg.py --slug <slug>` → kiểm tra số chương tách ra có sạch không (đặc biệt tránh sách tách nhầm thành 1 chương quá dài) → commit và chạy `translate_gutenberg_free.yml`.

---

### Hướng 3: Tách Chương Từ Kho EPUB Sẵn Có Của HacDaoTruyen

Mục tiêu: biến các bộ truyện hot đang chỉ có file EPUB (`chapter_count = 0`) thành truyện đọc online từng chương trên `Reader.jsx` (có index từng chương trên Google, hỗ trợ Sửa Name, TTS, tiến độ đoạn, gợi ý).

#### Phase 3A — Xử lý 8 bộ ưu tiên (`epub_extract_priority`)
Cả 8 bộ đều đã được xác nhận tồn tại trên Google Drive trong `tools/upload_state.json`:
`kiem-lai`, `muc-than-ky`, `khanh-du-nien`, `tru-tien`, `tuyet-trung-han-dao-hanh`, `tam-tan-ky`, `tuong-da`, `trach-thien-ky`.

**Quy trình làm từng bộ (tránh nghẽn D1/R2 & đảm bảo chất lượng mục lục):**
1. **Lấy file EPUB nguồn:**
   - Nếu đang ở máy Windows có kho gốc (`D:\epub_library`) hoặc macOS (`~/Downloads/epub_library`), trỏ thẳng `--epub-path` tới file `.epub`.
   - Nếu không có bản local, tải lại từ Google Drive theo `folder_id` / `files` trong `tools/upload_state.json` (hoặc lưu tạm vào thư mục không track git như `backups/epubs/`).
2. **Tách thử (dry-run) & kiểm tra chất lượng mục lục:**
   ```bash
   python3 tools/epub_to_chapters.py --slug tru-tien --epub-path /path/to/tru-tien.epub --dry-run
   ```
   Kiểm tra kỹ:
   - Số chương có hợp lý không (không bị gộp cả cuốn thành 1–5 chương, không bị lẫn trang bìa/mục lục/quảng cáo thành Chương 1).
   - Tiêu đề chương sạch (không dính rác HTML/ký tự lỗi).
   - Trường `"title"` trong `novels/<slug>/novel.json` luôn là **Tiếng Việt có dấu**.
3. **Tách chương thật & QA nhanh:**
   ```bash
   python3 tools/epub_to_chapters.py --slug tru-tien --epub-path /path/to/tru-tien.epub --chapters-only
   ```
   Chạy kiểm tra nhanh số file, kích thước trung bình/chương (lọc bỏ file rỗng < 200 ký tự nếu có), rồi commit `novels/<slug>/` lên nhánh và merge `prod`.
4. **Công bố từng dải chương an toàn qua GitHub Actions (`publish_range.yml`):**
   - Với bộ dài (như *Kiếm Lai*, *Mục Thần Ký*, *Tương Dạ* có 1.000–2.000+ chương), chia lô **300–500 chương/lần chạy** để an toàn timeout và ngân sách:
     ```bash
     gh workflow run publish_range.yml --ref prod -f slug=tru-tien -f from=1 -f to=300
     ```
   - Chờ xong mới chạy lô tiếp theo (`from=301`, `to=600`...).
   - **Ước lượng ngân sách:** mỗi bộ ~1.000 chương ≈ ~1.000 R2 Class A writes + ~2.000 D1 writes → hoàn toàn thoải mái trong hạn mức Free Tier ngày (100.000 D1 writes/ngày, 1.000.000 R2 Class A/tháng) nếu đẩy tối đa 1–2 bộ/ngày.

#### Phase 3B — Mở rộng top 20–30 bộ EPUB hot tiếp theo
- Sau khi hoàn tất 8 bộ ưu tiên, lọc từ GA4 / `novel_views_daily` danh sách 20–30 truyện EPUB (`chapter_count = 0`) có lượt xem cao nhất trên `hacdaotruyen.com` để tách tiếp theo đúng quy trình Phase 3A.

---

### Hậu Kỳ Bắt Buộc Sau Mỗi Đợt Công Bố

1. **Làm mới R2 Catalog Snapshot** (để sách mới hiện ngay ở `/epub`, `/the-loai/*`, `/tac-gia/*`, và Sitemap Index với 0 lượt đọc D1):
   ```bash
   gh workflow run build_catalog.yml --ref prod
   ```
2. **Kiểm tra lại gap & ngân sách:**
   ```bash
   python3 tools/catalog_gap.py --targets tools/pd_sources.json
   python3 tools/budget_status.py
   ```
3. **Ghi nhật ký** 1 dòng tóm tắt vào `.agents/WORKLOG.md` (số bộ đã đẩy, số chương, trạng thái snapshot).

---

## 3. Đánh Giá Rủi Ro Bản Quyền & DMCA Của LaziBook (`book.lazidi.vn`)

> **Phương pháp kiểm tra:** Chỉ đọc các trang công khai được `robots.txt` cho phép rõ ràng (`/robots.txt`, `/library/llms.txt`, `/library/sitemap.xml`, `/quy-tac-gui-sach`). **Không** giải mã hay tải tệp EPUB từ đường dẫn bị chặn (`/api/books/`, `/library/`).

### 3.1. Các bằng chứng kỹ thuật & pháp lý từ chính `book.lazidi.vn`
1. **Tệp sách được mã hóa & chặn crawl:** Trong `robots.txt`, LaziBook ghi rõ `# Kho sách: tệp dữ liệu của app (sách mã hoá, danh sách)` và đặt `Disallow: /library/` cùng `Disallow: /api/books/`.
2. **Mô hình "Kho cộng đồng" có cơ chế gỡ DMCA:** Tại `/quy-tac-gui-sach`, LaziBook tự yêu cầu người gửi *tránh dùng bìa NXB*, *xóa chữ ký nhóm dịch*, và thiết lập quy trình **"Khiếu nại bản quyền"** (ẩn sách khi chủ sở hữu gửi hợp đồng/giấy chứng nhận NXB). Điều này cho thấy bản thân kho sách của họ **không hề được lọc sạch bản quyền trước khi đăng**, mà vận hành theo kiểu *notice-and-takedown* (ai kiện thì gỡ).

### 3.2. Phân loại rủi ro DMCA trên 173 đầu sách công khai trong `/library/llms.txt`

| Nhóm sách trên `book.lazidi.vn` | Ví dụ thực tế thấy trên `/library/llms.txt` & sitemap | Tình trạng bản quyền | Mức rủi ro DMCA |
|---|---|---|---|
| **1. Kiếm hiệp Kim Dung, Cổ Long** | *Thiên Long Bát Bộ*, *Thần Điêu Hiệp Lữ*, *Xạ Điêu*, *Ỷ Thiên*, *Tiếu Ngạo*, *Lộc Đỉnh Ký*, *Lục Tiểu Phụng*… | Kim Dung mất **2018** (bảo hộ tới **2068** VN / **2088** QT); Cổ Long mất **1985** (tới **2035** VN). Nhiều NXB VN mua bản quyền in & ebook. | 🔴 **RẤT CAO** |
| **2. Sách kỹ năng / biên khảo tác giả đương đại hoặc mới mất < 50 năm** | *Trí Tuệ Do Thái* (Eran Katz — còn sống, Alpha Books), *Việt Nam – Quốc hiệu & cương vực* (Nguyễn Đình Đầu — mất **2024**), *Việt Nam – Kho tàng dã sử* (Vũ Ngọc Khánh — mất **2012**), *Việt Sử Toàn Thư* (Phạm Văn Sơn — mất **1978**) | Đang trong thời hạn bảo hộ rõ ràng theo cả Luật SHTT VN (Điều 27) và DMCA Mỹ. | 🔴 **RẤT CAO** |
| **3. Sách nước ngoài dịch thương mại** | *Lịch Sử Trung Quốc 5000 Năm* (Lâm Hán Đạt), *Văn Minh Phương Tây* (Edward McNall Burns) | Dù nguyên tác cũ hay mới, **bản dịch tiếng Việt của NXB/dịch giả hiện đại vẫn có bản quyền riêng** (quyền tác giả phái sinh). | 🔴 **CAO** |
| **4. Truyện mạng Trung Quốc hiện đại** | *Mục Thần Ký* (Trạch Trư)… | Bản quyền gốc thuộc Qidian/Yuewen; phần dịch cộng đồng cũng không phải Public Domain. | 🟠 **TRUNG BÌNH – CAO** |
| **5. Cổ điển / Sử cổ (nguyên tác hết hạn, NHƯNG phụ thuộc bản dịch)** | *Tam Quốc Chí*, *Thủy Hử*, *Tây Du Ký*, *Phong Thần*, *Sử Ký*… | Nguyên tác đã hết hạn, nhưng nếu EPUB lấy **bản dịch sau năm 1975** (dịch giả còn sống hoặc mới mất < 50 năm) thì **vẫn dính bản quyền bản dịch**. | 🟡 **PHỤ THUỘC BẢN DỊCH** |
| **6. Phạm vi Công cộng thật sự** | *Việt Nam Sử Lược* (Trần Trọng Kim, m.1953), *Đại Việt Sử Ký Toàn Thư* (bản dịch Mạc Bảo Thần, m.1960), *Hoàng Lê Nhất Thống Chí* (dịch Ngô Tất Tố, m.1954)… | Tác giả & dịch giả đều mất ≤ 1975. **HacDaoTruyen ĐÃ CÓ SẴN bản sạch 100% từ Wikisource tiếng Việt!** | 🟢 **AN TOÀN** |

### 3.3. Kết luận thực tế
- **CÓ dính DMCA nghiêm trọng** nếu lấy hàng loạt sách từ LaziBook đưa lên `hacdaotruyen.com`: ít nhất 3 nhóm đầu (Kim Dung, sách hiện đại/biên khảo VN, sách dịch NXB như *Trí Tuệ Do Thái*) đều thuộc diện **bị khiếu nại DMCA rất mạnh** từ NXB Việt Nam và đối tác quốc tế, có thể dẫn đến Google Lumen de-index domain hoặc cảnh báo Cloudflare Abuse.
- **Không đáng đánh đổi**, vì toàn bộ nhóm 6 (sách cổ/sử Việt/kinh điển sạch bản quyền) bạn **đã có sẵn 48 bộ trên Wikisource + 30 bộ Gutenberg** trong repo, còn các bộ truyện mạng hot như *Mục Thần Ký* thì **chính kho EPUB Google Drive của bạn đã có sẵn** (Hướng 3).
