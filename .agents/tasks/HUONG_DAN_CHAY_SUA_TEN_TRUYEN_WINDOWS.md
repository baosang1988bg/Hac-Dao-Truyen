# Hướng Dẫn Chạy Sửa Tên Truyện Tiếng Việt Có Dấu (Máy Windows)

> **Mục tiêu**: Cập nhật tiêu đề tiếng Việt có dấu, tác giả chuẩn, thể loại chính xác và lọc giới thiệu cho ~28.500 truyện EPUB trên Cloudflare D1 bằng cách đọc trực tiếp từ metadata OPF (`dc:title`, `dc:creator`) của các file `.epub` lưu tại `D:\epub_library\epubs`.

---

## Cách 1: Giao Toàn Bộ Cho Antigravity Tự Làm (Khuyên dùng)

Khi bạn mở **Antigravity** trên máy Windows (`DESKTOP-BDSL142`), chỉ cần gửi tin nhắn sau vào khung chat:

```text
Chạy task sửa metadata EPUB theo runbook .agents/tasks/HUONG_DAN_CHAY_SUA_TEN_TRUYEN_WINDOWS.md. Mình đã uỷ quyền chạy cả dry-run và apply lên Cloudflare D1 (đợt đầu tiên 2.500 truyện). Hãy tự thực hiện từ A-Z, kiểm tra kết quả và ghi WORKLOG giúp mình.
```

Agent Antigravity trên Windows sẽ tự động chạy lệnh, đọc file EPUB tại `D:\epub_library`, sinh SQL và apply đợt 1 lên D1 an toàn.

---

## Cách 2: Chạy Bằng Lệnh Thủ Công (cmd.exe)

Nếu bạn muốn tự gõ lệnh trong cửa sổ **Command Prompt (cmd)** tại thư mục gốc repo `HacDaoTruyen`:

### Bước 1: Cập nhật code mới nhất
```cmd
git pull --rebase
```

### Bước 2: Lấy dữ liệu hiện tại từ Cloudflare D1 (chỉ đọc)
Tạo thư mục `out` và xuất dữ liệu `novels` hiện tại:
```cmd
mkdir out 2>nul
npx wrangler d1 execute hacdao-db --remote --json --command "SELECT slug,title,author,genre,source_url,synopsis FROM novels" > out\current.json
```

### Bước 3: Dry-run — Sinh các file SQL cập nhật (chưa ghi cloud)
```cmd
python tools\fix_epub_metadata.py ^
  --epub-dir D:\epub_library\epubs ^
  --meta-dir D:\epub_library\meta ^
  --catalog D:\epub_library\catalog_full.jsonl ^
  --current-json out\current.json ^
  --out-sql out\fix_meta ^
  --fix-synopsis
```
*Kết quả sinh ra nằm ở thư mục `out\fix_meta\` gồm các file `update_0001.sql`, `update_0002.sql`, ... (500 câu/lô), các file `rollback_*.sql` dự phòng và báo cáo `report.csv`.*

### Bước 4: Apply đợt 1 lên Cloudflare D1 (2.500 truyện)
Bật cờ cho phép ghi và giới hạn 2.500 dòng/lượt để không tràn hạn ngạch gói Free của D1:
```cmd
set HACDAO_ALLOW_CLOUD_WRITES=true
set HACDAO_D1_WRITE_BUDGET=6000
set HACDAO_R2_WRITE_BUDGET=0
set HACDAO_MAX_OPS_PER_RUN=2500
python tools\fix_epub_metadata.py --out-sql out\fix_meta --apply --max-rows-per-run 2500
```

### Bước 5: Lưu trạng thái và ghi WORKLOG
1. Commit file lưu tiến độ để lần sau chạy tiếp mà không bị trùng:
   ```cmd
   git add tools\.fix_epub_metadata_state.json
   git commit -m "chore: fix_epub_metadata luot 1"
   git push
   ```
2. Thêm 1 dòng vào file `.agents/WORKLOG.md` theo mẫu:
   ```markdown
   YYYY-MM-DD HH:MM | antigravity@DESKTOP-BDSL142 | fix_epub_metadata lượt 1: update_0001–0005 (~2.500 dòng ghi D1) | còn ... lô; mai chạy tiếp
   ```

---

## Các ngày tiếp theo chạy tiếp như thế nào?

Tool có cơ chế **tự ghi nhớ file đã chạy** qua file `tools\.fix_epub_metadata_state.json`. Mỗi ngày tiếp theo, bạn chỉ cần mở cmd và chạy lại lệnh ở **Bước 4**:

```cmd
set HACDAO_ALLOW_CLOUD_WRITES=true
python tools\fix_epub_metadata.py --out-sql out\fix_meta --apply --max-rows-per-run 2500
```
Tool sẽ tự bỏ qua các lô đã apply và chạy tiếp các lô tiếp theo cho tới khi hoàn tất toàn bộ 28.500 truyện (~11-12 ngày, mỗi ngày tốn chỉ ~2-3 phút chạy).

---

## Trường hợp muốn khôi phục lại (Rollback)

Nếu vì lý do gì bạn muốn hoàn tác một đợt chạy:
```cmd
set HACDAO_ALLOW_CLOUD_WRITES=true
python tools\fix_epub_metadata.py --out-sql out\fix_meta --apply --rollback --max-rows-per-run 2500
```
Lệnh sẽ chạy các file `rollback_*.sql` tương ứng để trả lại dữ liệu cũ như ban đầu.
