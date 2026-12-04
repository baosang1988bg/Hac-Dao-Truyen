-- HacDaoTruyen — Migration 022: Trang Truyện Chờ Dịch công khai + bình chọn ưu tiên dịch
-- Chạy: npx wrangler d1 execute hacdao-db --file=migrations/022_novel_request_votes.sql --remote

ALTER TABLE novel_requests ADD COLUMN title TEXT DEFAULT '';
ALTER TABLE novel_requests ADD COLUMN source_site TEXT DEFAULT '';
ALTER TABLE novel_requests ADD COLUMN vote_count INTEGER DEFAULT 1;

CREATE TABLE IF NOT EXISTS novel_request_votes (
  request_id INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (request_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_novel_requests_votes ON novel_requests(status, vote_count DESC, id DESC);
