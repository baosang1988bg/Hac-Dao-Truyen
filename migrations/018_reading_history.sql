-- HacDaoTruyen — Migration 018: lịch sử đọc đồng bộ theo tài khoản
-- Kế hoạch: plans/KE_HOACH_DONG_BO_LICH_SU_DOC_2026-11-27.md
--
-- reading_progress.chapters_read : số chương đã đọc (hiện "X/Y") — Worker cập nhật khi đồng bộ dấu ✓.
-- reading_progress.finished_at   : người dùng đánh dấu "đã đọc xong".
-- reading_progress.hidden        : "xoá khỏi lịch sử" (giữ tiến độ; đọc lại thì hiện lại).
-- reading_progress.sync_at       : lần đổi finished/hidden/chapters_read — để /history/sync báo cho
--                                  máy khác mà KHÔNG đổi updated_at (thứ tự "đọc gần đây").
-- user_read_chapters             : chương đã đọc dạng khoảng nén "1-120,125,130-142",
--                                  1 dòng / user / truyện (mỗi lần đồng bộ = 1 dòng ghi).
--
-- Chi phí: ADD COLUMN (metadata) + 1 bảng rỗng → vài dòng ghi. CỐ Ý KHÔNG tạo index theo
-- updated_at: cột đổi mỗi lần lưu tiến độ → mỗi index là +1 dòng ghi trên đường ghi nhiều nhất;
-- mọi truy vấn đã lọc theo khoá chính (user_id, ...) và mỗi user chỉ vài trăm dòng.
-- Worker tự dò cột/bảng nên chạy được trước/sau migration.
-- Chạy (người dùng tự chạy, TRƯỚC npm run deploy):
--   npx wrangler d1 execute hacdao-db --file=migrations/018_reading_history.sql --remote
-- ALTER không có IF NOT EXISTS: chạy lại báo "duplicate column" — bỏ qua được.

ALTER TABLE reading_progress ADD COLUMN chapters_read INTEGER DEFAULT 0;
ALTER TABLE reading_progress ADD COLUMN finished_at TEXT;
ALTER TABLE reading_progress ADD COLUMN hidden INTEGER DEFAULT 0;
ALTER TABLE reading_progress ADD COLUMN sync_at TEXT;

CREATE TABLE IF NOT EXISTS user_read_chapters (
  user_id           INTEGER NOT NULL,
  slug              TEXT NOT NULL,
  ranges            TEXT NOT NULL DEFAULT '',
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  client_updated_at INTEGER,
  PRIMARY KEY (user_id, slug)
) WITHOUT ROWID;

