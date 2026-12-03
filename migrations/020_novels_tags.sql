-- HacDaoTruyen — Migration 020: cột tags tách khỏi genre
-- genre: tối đa 3 thể loại chính (danh sách cố định trong tools/genre_taxonomy.py)
-- tags : nhãn phụ (motif, tính cách nhân vật chính, văn phong, góc nhìn), cách nhau ", "
-- Chỉ ADD COLUMN (SQLite không ghi lại các dòng) — chạy TRƯỚC tools/split_genre_tags.py --apply.
-- Chạy: npx wrangler d1 execute hacdao-db --file=migrations/020_novels_tags.sql --remote
ALTER TABLE novels ADD COLUMN tags TEXT DEFAULT '';
