-- HacDaoTruyen — Migration 021: Bình luận v2 (cấp truyện, trả lời 1 cấp, thích, ghim, báo cáo, badge chương đang đọc)
-- Chạy: npx wrangler d1 execute hacdao-db --file=migrations/021_comments_v2.sql --remote

ALTER TABLE comments ADD COLUMN parent_id INTEGER DEFAULT NULL;
ALTER TABLE comments ADD COLUMN reading_chapter INTEGER DEFAULT NULL;
ALTER TABLE comments ADD COLUMN pinned_at TEXT DEFAULT NULL;
ALTER TABLE comments ADD COLUMN likes_count INTEGER DEFAULT 0;
ALTER TABLE comments ADD COLUMN hidden INTEGER DEFAULT 0;

CREATE TABLE IF NOT EXISTS comment_reactions (
  comment_id INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'like',
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (comment_id, user_id)
);

CREATE TABLE IF NOT EXISTS comment_reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dismissed')),
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(comment_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_comments_slug_parent ON comments(slug, chapter, parent_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_comment_reports_status ON comment_reports(status, id DESC);
