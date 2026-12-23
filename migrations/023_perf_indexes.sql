-- HacDaoTruyen — Migration 023: index hiệu năng (audit 2026-12-22)
-- Chạy (người vận hành, sau khi merge lên prod):
--   npx wrangler d1 execute hacdao-db --file=migrations/023_perf_indexes.sql --remote
-- Chỉ thêm index (IF NOT EXISTS) → an toàn chạy lại, không đổi dữ liệu.

-- commentCreate: cooldown 20 giây `WHERE user_id = ? AND created_at > ...`
-- trước đây SCAN toàn bảng comments mỗi lần đăng bình luận.
CREATE INDEX IF NOT EXISTS idx_comments_user_created ON comments(user_id, created_at);

-- getViewRankings: `WHERE day >= ? GROUP BY slug` + SUM(views) — index phủ
-- (covering) để SQLite không phải quét toàn bộ lịch sử novel_views_daily.
CREATE INDEX IF NOT EXISTS idx_novel_views_daily_cov ON novel_views_daily(day, slug, views);
