// ── Nhãn thể loại ────────────────────────────────────────────────────────────
// Cột `genre` trong DB lẫn lộn nhiều kiểu: chuỗi gộp "Tiên Hiệp, Huyền Huyễn",
// mã tiếng Anh do crawler đặt ("cultivation", "other"), đôi khi tiếng Trung
// ("玄幻") hoặc "Unknown". File này gom về MỘT bộ nhãn tiếng Việt để hiển thị
// chip/badge/bảng cho đồng nhất. Hàm thuần — không import React/API, test được
// bằng `node --test`.
//
// Giá trị gửi lên API (`?genre=`) cũng dùng nhãn tiếng Việt: Worker hiểu cả
// nhãn Việt lẫn mã thô.

// GenreChips (trang chủ) và EpubCatalogPage gọi cachedGet(GENRES_URL, {ttl})
// với cùng tham số → apiCache gộp thành 1 request.
export const GENRES_URL = '/novels/genres'
export const GENRES_TTL = 10 * 60_000

const RAW_TO_VI = {
  // Mã tiếng Anh từ crawler / nguồn
  cultivation: 'Tu Tiên',
  xianxia: 'Tiên Hiệp',
  xuanhuan: 'Huyền Huyễn',
  fantasy: 'Huyền Huyễn',
  wuxia: 'Võ Hiệp',
  urban: 'Đô Thị',
  city: 'Đô Thị',
  romance: 'Ngôn Tình',
  scifi: 'Khoa Huyễn',
  'sci-fi': 'Khoa Huyễn',
  'science fiction': 'Khoa Huyễn',
  history: 'Lịch Sử',
  historical: 'Lịch Sử',
  game: 'Võng Du',
  games: 'Võng Du',
  military: 'Quân Sự',
  mystery: 'Huyền Nghi',
  horror: 'Linh Dị',
  sports: 'Thể Thao',
  literature: 'Văn Học',
  classic: 'Văn Học',
  detective: 'Trinh Thám',
  crime: 'Trinh Thám',
  philosophy: 'Triết Học',
  psychology: 'Tâm Lý',
  'self-help': 'Kỹ Năng',
  business: 'Kinh Doanh',
  economics: 'Kinh Doanh',
  science: 'Khoa Học',
  culture: 'Văn Hóa',
  'fairy-tale': 'Cổ Tích',
  other: 'Khác',
  others: 'Khác',
  // Tiếng Trung (giản thể + phồn thể phổ biến)
  '玄幻': 'Huyền Huyễn',
  '仙侠': 'Tiên Hiệp',
  '仙俠': 'Tiên Hiệp',
  '修真': 'Tu Chân',
  '武侠': 'Võ Hiệp',
  '武俠': 'Võ Hiệp',
  '都市': 'Đô Thị',
  '言情': 'Ngôn Tình',
  '历史': 'Lịch Sử',
  '歷史': 'Lịch Sử',
  '科幻': 'Khoa Huyễn',
  '游戏': 'Võng Du',
  '遊戲': 'Võng Du',
  '网游': 'Võng Du',
  '奇幻': 'Kỳ Huyễn',
  '军事': 'Quân Sự',
  '軍事': 'Quân Sự',
  '悬疑': 'Huyền Nghi',
  '懸疑': 'Huyền Nghi',
  '灵异': 'Linh Dị',
  '靈異': 'Linh Dị',
  '体育': 'Thể Thao',
  '體育': 'Thể Thao',
  '其他': 'Khác',
}

// Giá trị coi như "không có thể loại" hoặc nhãn trạng thái/nguồn nhiễu → bỏ hẳn,
// không hiện chip/badge rỗng (đồng bộ với GENRE_IGNORED ở Worker & _DROP ở genre_taxonomy.py).
const EMPTY_VALUES = new Set([
  '', 'unknown', 'none', 'null', 'undefined', 'n/a', 'na', '-', '—',
  'chưa rõ', 'chua ro', 'không rõ', 'khong ro', 'đang cập nhật', 'dang cap nhat',
  'hoàn thành', 'hoan thanh', 'đã hoàn thành', 'da hoan thanh', 'full', 'completed',
  'đang ra', 'dang ra', 'ongoing', 'đang dịch', 'dang dich', 'tạm ngưng', 'tam ngung',
  'truyện convert', 'truyen convert', 'nhiều converter', 'nhieu converter',
  'tất cả', 'tat ca', 'tiểu thuyết', 'tieu thuyet', 'tạp phiến', 'tap phien',
])

// Dấu phân tách gặp trong dữ liệu: phẩy (ASCII/toàn khổ), dấu 、, chấm phẩy, gạch đứng, gạch chéo.
const SEPARATORS = /[,，、;；|/]+/

/** Ánh xạ 1 nhãn thô → nhãn tiếng Việt ('' nếu là giá trị rỗng/Unknown). */
export function genreLabel(raw) {
  if (raw === null || raw === undefined) return ''
  const text = String(raw).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const key = text.toLowerCase()
  if (EMPTY_VALUES.has(key)) return ''
  if (Object.prototype.hasOwnProperty.call(RAW_TO_VI, key)) return RAW_TO_VI[key]
  if (Object.prototype.hasOwnProperty.call(RAW_TO_VI, text)) return RAW_TO_VI[text]
  // Nhãn đã là tiếng Việt (hoặc mã lạ chưa biết) → giữ nguyên, không đoán.
  return text
}

/**
 * Tách chuỗi/mảng thể loại thành danh sách nhãn tiếng Việt, bỏ trùng
 * (không phân biệt hoa thường) và bỏ giá trị rỗng/Unknown.
 *   splitGenres('Tiên Hiệp, Huyền Huyễn, fantasy') → ['Tiên Hiệp', 'Huyền Huyễn']
 */
// Chuỗi thể loại SAI do bug crawler cũ (download_epubs.fetch_genres lấy cả menu
// điều hướng) — bị gán cho gần như MỌI truyện EPUB. Coi như chưa có thể loại
// cho tới khi tools/fix_epub_metadata.py sửa xong dữ liệu D1 (không hiển thị
// thông tin sai cho người đọc).
const KNOWN_BAD_COMBOS = new Set(['tiên hiệp, huyền huyễn, đô thị'])

export function isKnownBadGenre(value) {
  return typeof value === 'string' && KNOWN_BAD_COMBOS.has(value.replace(/\s+/g, ' ').trim().toLowerCase())
}

export function splitGenres(value) {
  if (isKnownBadGenre(value)) return []
  const parts = Array.isArray(value)
    ? value.flatMap(v => String(v ?? '').split(SEPARATORS))
    : String(value ?? '').split(SEPARATORS)
  const seen = new Set()
  const out = []
  for (const part of parts) {
    const label = genreLabel(part)
    if (!label) continue
    const k = label.toLocaleLowerCase('vi')
    if (seen.has(k)) continue
    seen.add(k)
    out.push(label)
  }
  return out
}

/** Cột tags (migration 020): "A, B" → ['A', 'B'] (giữ nguyên nhãn, bỏ trùng/rỗng). */
export function splitTags(value) {
  const seen = new Set()
  const out = []
  for (const part of String(value ?? '').split(SEPARATORS)) {
    const t = part.replace(/\s+/g, ' ').trim()
    if (!t) continue
    const k = t.toLocaleLowerCase('vi')
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
  }
  return out
}

/** Thể loại đầu tiên (dùng cho badge/cột bảng), '' nếu không có. */
export function primaryGenre(value) {
  return splitGenres(value)[0] || ''
}

/**
 * Chuẩn hoá response GET /api/novels/genres thành mảng nhãn tiếng Việt duy nhất.
 * Chịu được cả response cũ (mảng chuỗi thô, có chuỗi gộp nhiều thể loại) lẫn
 * response mới (mảng nhãn đã tách, hoặc mảng object {label|name|genre}, hoặc
 * bọc trong {genres: [...]}).
 */
export function normalizeGenreList(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.genres) ? data.genres : [])
  const raw = list.map(item => {
    if (item && typeof item === 'object') return item.label ?? item.name ?? item.genre ?? ''
    return item
  })
  return splitGenres(raw)
}

/** Nhóm 9 thể loại Sách & Văn học (đồng bộ với tools/genre_taxonomy.py BOOK_GENRES). */
export const BOOK_GENRES = [
  'Văn Học', 'Trinh Thám', 'Triết Học', 'Tâm Lý',
  'Kỹ Năng', 'Kinh Doanh', 'Khoa Học', 'Văn Hóa', 'Cổ Tích',
]
const BOOK_GENRE_SET = new Set(BOOK_GENRES.map(g => g.toLocaleLowerCase('vi')))

export function isBookGenre(label) {
  return BOOK_GENRE_SET.has(String(label || '').trim().toLocaleLowerCase('vi'))
}

/**
 * Tách danh sách thể loại từ /api/novels/genres thành 2 nhóm gọn:
 *   - webnovel: 15 thể loại truyện mạng truyền thống
 *   - book:     9 thể loại Sách & Văn học (và Cổ Điển / Mưu Lược nếu có)
 */
export function partitionGenres(genres) {
  const webnovel = []
  const book = []
  for (const g of Array.isArray(genres) ? genres : []) {
    const clean = String(g || '').trim()
    if (!clean) continue
    const lower = clean.toLocaleLowerCase('vi')
    if (BOOK_GENRE_SET.has(lower) || lower === 'cổ điển' || lower === 'mưu lược') {
      book.push(clean)
    } else {
      webnovel.push(clean)
    }
  }
  return { webnovel, book }
}

/**
 * 16 thể loại cốt lõi có trang đích SEO riêng (/the-loai/:slug).
 * Đồng bộ 1-1 với SEO_GENRES trong src/index.js.
 */
export const SEO_GENRE_SLUGS = {
  'tien-hiep': 'Tiên Hiệp',
  'huyen-huyen': 'Huyền Huyễn',
  'do-thi': 'Đô Thị',
  'kiem-hiep': 'Kiếm Hiệp',
  'vo-hiep': 'Võ Hiệp',
  'ngon-tinh': 'Ngôn Tình',
  'khoa-huyen': 'Khoa Huyễn',
  'vong-du': 'Võng Du',
  'lich-su': 'Lịch Sử',
  'quan-su': 'Quân Sự',
  'huyen-nghi': 'Huyền Nghi',
  'linh-di': 'Linh Dị',
  'ky-huyen': 'Kỳ Huyễn',
  'tu-tien': 'Tu Tiên',
  'trinh-tham': 'Trinh Thám',
  'van-hoc': 'Văn Học',
}

const LABEL_TO_SEO_SLUG = new Map(
  Object.entries(SEO_GENRE_SLUGS).map(([slug, label]) => [label.toLocaleLowerCase('vi'), slug])
)

/** /the-loai/:slug → nhãn thể loại tiếng Việt ('' nếu slug không hợp lệ). */
export function genreLabelFromSlug(slug) {
  const key = String(slug || '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(SEO_GENRE_SLUGS, key) ? SEO_GENRE_SLUGS[key] : ''
}

/** Nhãn thể loại tiếng Việt → slug SEO ('' nếu không thuộc danh sách trang đích). */
export function genreSlugFromLabel(label) {
  const key = String(label || '').trim().toLocaleLowerCase('vi')
  return LABEL_TO_SEO_SLUG.get(key) || ''
}

export default genreLabel
