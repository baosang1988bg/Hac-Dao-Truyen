/**
 * Catalog snapshot phía trình duyệt — tìm kiếm / lọc thể loại / sắp xếp danh
 * sách truyện NGAY TẠI MÁY thay vì bắt Worker quét toàn bảng `novels` trên D1.
 *
 * Bối cảnh (2026-12-01): mỗi lượt tìm kiếm LIKE / lọc thể loại / COUNT trên D1
 * đọc ~28,5k dòng; bot gọi từ nhiều colo làm cạn 5 triệu rows_read/ngày.
 * tools/build_catalog_snapshot.py chụp danh sách truyện lên R2; Worker phục vụ:
 *   GET /api/catalog/manifest            → { version, index_url, total_novels }
 *   GET /api/catalog/index/<version>     → { fields:[...], rows:[[...], ...] } (cache 1 năm)
 * Khi có catalog, Worker trả 409 cho khách gửi q/genre/sort=rating|title lên
 * /api/novels — các truy vấn đó PHẢI đi qua file này (apiCache.cachedGet tự chuyển).
 *
 * Trang kết quả được "làm đầy" (synopsis_short, latest_chapter_title...) bằng
 * GET /api/novels?slugs=... (tra khoá chính, ≤ 24 dòng D1/lô, có nhớ trong phiên).
 *
 * Hàm thuần (buildCatalog, queryCatalog, foldText, needsCatalog) không đụng
 * mạng/React → test bằng `node --test` (frontend/tests/catalog.test.mjs).
 */
import { genreLabel, isKnownBadGenre, splitGenres, splitTags } from './genreLabels.js'
import { CATALOG_TIMEOUT_MS } from './requestTimeout.js'

const MAX_LIMIT = 200
const DEFAULT_LIMIT = 48
const DETAIL_TTL = 5 * 60_000
const MANIFEST_TTL = 5 * 60_000

// ── Thuần ─────────────────────────────────────────────────────────────────────

/** Chữ thường, bỏ dấu tiếng Việt (đ → d), gộp khoảng trắng. */
export function foldText(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim()
}

function slugify(value) {
  return foldText(value).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Các tham số /api/novels mà Worker không trả cho khách khi đã có catalog. */
export function needsCatalog(params) {
  if (!params) return false
  if (params.slugs) return false
  const q = String(params.q ?? '').trim()
  const genre = String(params.genre ?? '').trim()
  const tag = String(params.tag ?? '').trim()
  const author = String(params.author ?? '').trim()
  const minChapters = Number(params.min_chapters) || 0
  const mode = String(params.content_mode ?? '').trim()
  return Boolean(
    q || genre || tag || author || minChapters > 0
    || mode === 'translated' || mode === 'epub_only'
    || params.sort === 'rating' || params.sort === 'title',
  )
}

/** {fields, rows} từ R2 → mảng object + khoá tìm kiếm/thể loại tính sẵn. */
export function buildCatalog(json) {
  const fields = Array.isArray(json?.fields) ? json.fields : []
  const rows = Array.isArray(json?.rows) ? json.rows : []
  const at = name => fields.indexOf(name)
  const idx = Object.fromEntries([
    'slug', 'title', 'original_title', 'author', 'genre', 'status', 'total_chapters',
    'chapter_count', 'views', 'updated_at', 'has_epub', 'rating', 'rating_count', 'cover_url', 'tags',
  ].map(name => [name, at(name)]))
  const get = (row, name, fallback) => (idx[name] >= 0 && row[idx[name]] != null ? row[idx[name]] : fallback)
  const novels = []
  for (const row of rows) {
    if (!Array.isArray(row)) continue
    const slug = String(get(row, 'slug', '') || '')
    if (!slug) continue
    const novel = {
      slug,
      title: String(get(row, 'title', '') || ''),
      original_title: String(get(row, 'original_title', '') || ''),
      author: String(get(row, 'author', '') || ''),
      genre: String(get(row, 'genre', '') || ''),
      tags: String(get(row, 'tags', '') || ''),
      status: String(get(row, 'status', 'ongoing') || 'ongoing'),
      total_chapters: Number(get(row, 'total_chapters', 0)) || 0,
      chapter_count: Number(get(row, 'chapter_count', 0)) || 0,
      views: Number(get(row, 'views', 0)) || 0,
      updated_epoch: Number(get(row, 'updated_at', 0)) || 0,
      has_epub: Number(get(row, 'has_epub', 0)) ? 1 : 0,
      rating: Number(get(row, 'rating', 0)) || 0,
      rating_count: Number(get(row, 'rating_count', 0)) || 0,
      cover_url: String(get(row, 'cover_url', '') || ''),
    }
    novel._search = `${foldText(`${novel.title} ${novel.original_title} ${novel.author} ${novel.tags}`)} ${slug}`
    novel._genres = genreKeys(novel.genre)
    novel._genreLabels = isKnownBadGenre(novel.genre) ? [] : splitGenres(novel.genre)
    novel._tagLabels = splitTags(novel.tags)
    novel._tags = tagKeys(novel._tagLabels)
    novel._authorFold = foldText(novel.author)
    novels.push(novel)
  }
  return { version: json?.version || '', novels }
}

function tagKeys(tagLabels) {
  const keys = new Set()
  for (const label of tagLabels || []) {
    const f = foldText(label)
    const s = slugify(label)
    if (f) keys.add(f)
    if (s) keys.add(s)
  }
  return keys
}

// Mọi khoá so khớp của chuỗi thể loại 1 truyện: nhãn hiển thị + từng phần thô
// (dạng gập dấu và dạng slug) — tương đương genreFilterVariants() của Worker.
function genreKeys(raw) {
  const keys = new Set()
  // Chuỗi thể loại sai do bug crawler cũ → coi như chưa có thể loại (giống hiển thị).
  if (isKnownBadGenre(raw)) return keys
  for (const label of splitGenres(raw)) {
    keys.add(foldText(label))
    keys.add(slugify(label))
  }
  for (const part of String(raw || '').split(/[,，、;；|/]+/)) {
    const label = genreLabel(part)
    if (!label) continue
    keys.add(foldText(part))
    keys.add(slugify(part))
    keys.add(foldText(label))
  }
  keys.delete('')
  return keys
}

// Bảng khoá thô → nhãn giống GENRE_ALIASES của Worker (src/index.js): chip thể
// loại lấy từ /api/novels/genres dùng nhãn của Worker (vd 'wuxia' → 'Kiếm Hiệp'),
// nên lọc phải hiểu đúng các khoá đó.
const WORKER_GENRE_ALIASES = {
  cultivation: 'Tu Tiên', 'tu-tien': 'Tu Tiên', xianxia: 'Tiên Hiệp', 'tien-hiep': 'Tiên Hiệp',
  fantasy: 'Huyền Huyễn', xuanhuan: 'Huyền Huyễn', 'huyen-huyen': 'Huyền Huyễn',
  urban: 'Đô Thị', 'do-thi': 'Đô Thị', romance: 'Ngôn Tình', 'ngon-tinh': 'Ngôn Tình',
  wuxia: 'Kiếm Hiệp', 'kiem-hiep': 'Kiếm Hiệp', 'martial-arts': 'Kiếm Hiệp',
  system: 'Hệ Thống', 'he-thong': 'Hệ Thống',
  'sci-fi': 'Khoa Huyễn', scifi: 'Khoa Huyễn', 'science-fiction': 'Khoa Huyễn', 'khoa-huyen': 'Khoa Huyễn',
  fanfiction: 'Đồng Nhân', fanfic: 'Đồng Nhân', 'dong-nhan': 'Đồng Nhân',
  game: 'Võng Du', gaming: 'Võng Du', litrpg: 'Võng Du', 'vong-du': 'Võng Du',
  history: 'Lịch Sử', historical: 'Lịch Sử', 'lich-su': 'Lịch Sử',
  horror: 'Kinh Dị', 'kinh-di': 'Kinh Dị', mystery: 'Linh Dị', supernatural: 'Linh Dị', 'linh-di': 'Linh Dị',
  military: 'Quân Sự', 'quan-su': 'Quân Sự', isekai: 'Dị Giới', 'di-gioi': 'Dị Giới',
  transmigration: 'Xuyên Không', 'xuyen-khong': 'Xuyên Không',
  reincarnation: 'Trọng Sinh', rebirth: 'Trọng Sinh', 'trong-sinh': 'Trọng Sinh',
  apocalypse: 'Mạt Thế', 'post-apocalyptic': 'Mạt Thế', 'mat-the': 'Mạt Thế', 'dam-my': 'Đam Mỹ',
  'tong-tai': 'Tổng Tài', ancient: 'Cổ Đại', 'co-dai': 'Cổ Đại',
  'official-career': 'Quan Trường', 'quan-truong': 'Quan Trường',
  other: 'Khác', others: 'Khác', misc: 'Khác', khac: 'Khác',
}

function genreTargetsFor(genre) {
  const raw = String(genre ?? '').trim()
  if (!raw) return null
  const labels = new Set([raw, genreLabel(raw)])
  const aliasLabel = WORKER_GENRE_ALIASES[slugify(raw)]
  if (aliasLabel) labels.add(aliasLabel)
  const targets = new Set()
  for (const label of labels) {
    if (!label) continue
    targets.add(foldText(label))
    targets.add(slugify(label))
    for (const [key, value] of Object.entries(WORKER_GENRE_ALIASES)) {
      if (foldText(value) === foldText(label)) { targets.add(key); targets.add(foldText(key.replace(/-/g, ' '))) }
    }
  }
  targets.delete('')
  return targets
}

const collator = typeof Intl !== 'undefined' ? new Intl.Collator('vi', { sensitivity: 'base', numeric: true }) : null

const SORTERS = {
  updated_at: n => n.updated_epoch,
  views: n => n.views,
  chapter_count: n => n.chapter_count || n.total_chapters,
  rating: n => n.rating,
}

/**
 * Cùng ngữ nghĩa GET /api/novels: q, genre, tag, author, status, has_epub,
 * min_chapters, content_mode ('translated'|'epub_only'), sort, order, page, limit.
 * Trả { items, total, page, limit, pages } (items = object catalog).
 */
export function queryCatalog(catalog, params = {}) {
  const list = catalog?.novels || []
  const q = foldText(params.q)
  const qSlug = slugify(params.q)
  const genreTargets = genreTargetsFor(params.genre)
  const tagFold = foldText(params.tag)
  const tagSlug = slugify(params.tag)
  const authorFold = foldText(params.author)
  const status = params.status === 'ongoing' || params.status === 'completed' ? params.status : ''
  const hasEpub = params.has_epub === '1' || params.has_epub === 1 || params.has_epub === true || params.has_epub === 'true'
  const minChapters = Math.max(0, parseInt(params.min_chapters, 10) || 0)
  const contentMode = params.content_mode === 'translated' || params.content_mode === 'epub_only' ? params.content_mode : ''

  const matched = list.filter(n => {
    if (status && n.status !== status) return false
    if (hasEpub && !n.has_epub) return false
    if (contentMode === 'translated' && !(n.chapter_count > 0)) return false
    if (contentMode === 'epub_only' && !(n.has_epub && !(n.chapter_count > 0))) return false
    if (minChapters > 0 && Math.max(n.chapter_count || 0, n.total_chapters || 0) < minChapters) return false
    if (authorFold && n._authorFold !== authorFold) return false
    if (genreTargets && ![...genreTargets].some(k => n._genres.has(k))) return false
    if (tagFold) {
      const hitTag = n._tags?.has(tagFold) || (tagSlug && n._tags?.has(tagSlug))
      // Tương thích snapshot cũ trước migration 020: tag có thể còn nằm trong genre.
      const hitGenreFallback = !hitTag && n._genres.has(tagFold)
      if (!hitTag && !hitGenreFallback) return false
    }
    if (q && !n._search.includes(q) && !(qSlug && n.slug.includes(qSlug))) return false
    return true
  })

  const sort = ['updated_at', 'views', 'chapter_count', 'rating', 'title'].includes(params.sort) ? params.sort : 'updated_at'
  const dir = params.order === 'asc' ? 1 : -1
  matched.sort((a, b) => {
    let diff
    if (sort === 'title') {
      diff = collator ? collator.compare(a.title || a.slug, b.title || b.slug) : (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)
    } else {
      const key = SORTERS[sort]
      diff = key(a) - key(b)
    }
    if (diff !== 0) return diff * dir
    return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0
  })

  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(params.limit, 10) || DEFAULT_LIMIT))
  const page = Math.max(1, parseInt(params.page, 10) || 1)
  const total = matched.length
  const items = matched.slice((page - 1) * limit, page * limit)
  return { items, total, page, limit, pages: Math.ceil(total / limit) }
}

/** Dạng novel tối thiểu (khi /api/novels?slugs lỗi) — cùng tên field với API. */
export function catalogNovelToApi(n) {
  return {
    slug: n.slug,
    title: n.title,
    original_title: n.original_title,
    author: n.author,
    genre: n.genre,
    tags: n.tags || '',
    status: n.status,
    total_chapters: n.total_chapters,
    chapter_count: n.chapter_count,
    views: n.views,
    has_epub: n.has_epub,
    rating: n.rating,
    rating_count: n.rating_count,
    cover_url: n.cover_url,
    updated_at: n.updated_epoch ? new Date(n.updated_epoch * 1000).toISOString().replace('T', ' ').slice(0, 19) : null,
    last_translated_at: n.updated_epoch || null,
    synopsis_short: '',
    latest_chapter_title: '',
    glossary_count: 0,
  }
}

// ── Mạng ──────────────────────────────────────────────────────────────────────

export class CatalogUnavailableError extends Error {
  constructor(message = 'Catalog chưa sẵn sàng') {
    super(message)
    this.name = 'CatalogUnavailableError'
  }
}

let manifestState = null // { promise, expires }
let catalogState = null // { version, promise }
const details = new Map() // slug -> { novel, expires }

function apiPath(url) {
  // index_url là đường dẫn tuyệt đối "/api/..." còn publicApi có baseURL "/api".
  return String(url || '').replace(/^\/api(?=\/)/, '')
}

async function loadManifest(http) {
  const now = Date.now()
  if (manifestState && manifestState.expires > now) return manifestState.promise
  const promise = http.get('/catalog/manifest').then(res => {
    const m = res?.data
    if (!m || typeof m.version !== 'string' || typeof m.index_url !== 'string') throw new CatalogUnavailableError()
    return m
  }).catch(err => {
    if (err?.response?.status === 404 || err instanceof CatalogUnavailableError) throw new CatalogUnavailableError()
    throw err
  })
  manifestState = { promise, expires: now + MANIFEST_TTL }
  promise.catch(() => { manifestState = null })
  return promise
}

/** Tải (1 lần/phiên/phiên bản) và trả catalog đã dựng. */
export async function loadCatalog(http) {
  const manifest = await loadManifest(http)
  if (catalogState && catalogState.version === manifest.version) return catalogState.promise
  const promise = http.get(apiPath(manifest.index_url), { timeout: CATALOG_TIMEOUT_MS }).then(res => {
    const catalog = buildCatalog(res?.data)
    if (!catalog.novels.length) throw new CatalogUnavailableError('Catalog rỗng')
    return catalog
  })
  catalogState = { version: manifest.version, promise }
  promise.catch(() => { if (catalogState?.promise === promise) catalogState = null })
  return promise
}

async function hydrate(http, items, fetchBySlugs) {
  const now = Date.now()
  const missing = items.map(n => n.slug).filter(slug => !(details.get(slug)?.expires > now))
  if (missing.length && fetchBySlugs) {
    try {
      const map = await fetchBySlugs(http, missing)
      if (details.size > 2000) details.clear()
      for (const [slug, novel] of map) details.set(slug, { novel, expires: now + DETAIL_TTL })
    } catch { /* hiện dạng tối thiểu từ catalog */ }
  }
  return items.map(n => {
    const full = details.get(n.slug)?.novel
    return full ? { ...catalogNovelToApi(n), ...full } : catalogNovelToApi(n)
  })
}

/**
 * Trả lời GET /api/novels bằng catalog — cùng shape {novels, total, page, limit, pages}.
 * Ném CatalogUnavailableError nếu chưa có catalog (caller rơi về API cũ).
 */
export async function catalogNovels(http, params, { fetchBySlugs } = {}) {
  const catalog = await loadCatalog(http)
  const { items, total, page, limit, pages } = queryCatalog(catalog, params)
  const novels = await hydrate(http, items, fetchBySlugs)
  return { novels, total, page, limit, pages, source: 'catalog' }
}

// Giá trị tác giả không dùng để nhóm "Truyện cùng tác giả" (nhiều truyện rác cùng tên này).
const UNKNOWN_AUTHORS = new Set([
  '', 'unknown', 'chua ro', 'khong ro', 'dang cap nhat', 'tac gia', 'nhieu tac gia', 'n/a', 'na', '-',
])

export function isMeaningfulAuthor(author) {
  const f = foldText(author)
  return Boolean(f && !UNKNOWN_AUTHORS.has(f))
}

/**
 * Truyện cùng tác giả từ catalog snapshot (0 lượt đọc D1).
 * Sắp theo lượt xem giảm dần, đánh giá, ngày cập nhật.
 */
export function findNovelsByAuthor(catalog, author, { excludeSlug = '', limit = 8 } = {}) {
  if (!isMeaningfulAuthor(author)) return []
  const target = foldText(author)
  const matched = (catalog?.novels || []).filter(
    n => n.slug !== excludeSlug && n._authorFold === target,
  )
  matched.sort((a, b) => (b.views - a.views) || (b.rating - a.rating) || (b.updated_epoch - a.updated_epoch))
  return matched.slice(0, Math.max(1, limit)).map(catalogNovelToApi)
}

/**
 * Truyện tương tự từ catalog snapshot (học từ TruyenTrung — 0 lượt đọc D1).
 * Chấm điểm giao nhau theo thể loại (+3) và tag (+2), cộng điểm nhẹ cho truyện
 * có chương dịch online và độ phổ biến log10(views).
 */
export function findSimilarNovels(catalog, targetNovel, { limit = 8 } = {}) {
  if (!targetNovel?.slug) return []
  const targetGenres = new Set((isKnownBadGenre(targetNovel.genre) ? [] : splitGenres(targetNovel.genre)).map(foldText).filter(Boolean))
  const targetTags = new Set(splitTags(targetNovel.tags).map(foldText).filter(Boolean))
  if (!targetGenres.size && !targetTags.size) return []
  const authorFold = isMeaningfulAuthor(targetNovel.author) ? foldText(targetNovel.author) : ''

  const scored = []
  for (const n of catalog?.novels || []) {
    if (n.slug === targetNovel.slug) continue
    // Không trùng với khối "Truyện cùng tác giả" nếu có tác giả rõ ràng.
    if (authorFold && n._authorFold === authorFold) continue
    let overlap = 0
    for (const g of n._genreLabels || []) {
      if (targetGenres.has(foldText(g))) overlap += 3
    }
    for (const t of n._tagLabels || []) {
      if (targetTags.has(foldText(t))) overlap += 2
    }
    if (overlap <= 0) continue
    const onlineBonus = n.chapter_count > 0 ? 0.6 : 0
    const popBonus = Math.min(1.5, Math.log10((n.views || 0) + 1) * 0.3)
    scored.push({ novel: n, score: overlap + onlineBonus + popBonus })
  }
  scored.sort((a, b) => (b.score - a.score) || (b.novel.views - a.novel.views) || (a.novel.slug < b.novel.slug ? -1 : 1))
  return scored.slice(0, Math.max(1, limit)).map(s => catalogNovelToApi(s.novel))
}

/** Khóa ngày YYYY-MM-DD theo múi giờ Việt Nam (giống D2 của LaziBook). */
export function vietnamDateKey(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date)
    const get = type => parts.find(p => p.type === type)?.value || '00'
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch {
    return new Date(date).toISOString().slice(0, 10)
  }
}

/** Băm FNV-1a ổn định trong ngày → giá trị [0, 1) để xoay vòng kệ sách nhẹ nhàng mỗi ngày. */
export function deterministicDayHash(slug, dateKey) {
  const input = `${dateKey || ''}:${slug || ''}`
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h = Math.imul(h ^ input.charCodeAt(i), 16777619)
  }
  h ^= h >>> 16
  h = Math.imul(h, 2246822507)
  h ^= h >>> 13
  h = Math.imul(h, 3266489909)
  h ^= h >>> 16
  return (h >>> 0) / 4294967296
}

/**
 * Gợi ý truyện cá nhân hoá từ lịch sử đọc × catalog snapshot (0 lượt đọc D1).
 * Trả { items: Novel[], topGenres: string[] }. Không có lịch sử khớp → rỗng.
 */
export function recommendFromHistory(catalog, historyItems, { limit = 8, dateKey = '' } = {}) {
  const list = Array.isArray(historyItems) ? historyItems : []
  const novels = catalog?.novels || []
  if (!list.length || !novels.length) return { items: [], topGenres: [] }

  const bySlug = new Map(novels.map(n => [n.slug, n]))
  const readSlugs = new Set(list.map(h => h?.slug).filter(Boolean))
  const genreWeights = new Map() // fold -> { label, weight }
  const tagWeights = new Map() // fold -> weight

  const recent = list.slice(0, 10)
  recent.forEach((entry, idx) => {
    const n = bySlug.get(entry?.slug)
    if (!n) return
    const recency = Math.max(0.5, 1.5 - idx * 0.1)
    for (const g of n._genreLabels || []) {
      const k = foldText(g)
      if (!k) continue
      const prev = genreWeights.get(k)
      genreWeights.set(k, { label: prev?.label || g, weight: (prev?.weight || 0) + 3 * recency })
    }
    for (const t of n._tagLabels || []) {
      const k = foldText(t)
      if (!k) continue
      tagWeights.set(k, (tagWeights.get(k) || 0) + 2 * recency)
    }
  })

  if (!genreWeights.size && !tagWeights.size) return { items: [], topGenres: [] }

  const scored = []
  for (const n of novels) {
    if (readSlugs.has(n.slug)) continue
    let score = 0
    for (const g of n._genreLabels || []) {
      const hit = genreWeights.get(foldText(g))
      if (hit) score += hit.weight
    }
    for (const t of n._tagLabels || []) {
      const w = tagWeights.get(foldText(t))
      if (w) score += w
    }
    if (score <= 0) continue
    const onlineBonus = n.chapter_count > 0 ? 1.0 : 0
    const ratingBonus = n.rating_count > 0 ? (n.rating || 0) * 0.4 : 0
    const popBonus = Math.min(2.0, Math.log10((n.views || 0) + 1) * 0.35)
    // Khi có dateKey: thêm biến thiên nhẹ (≤ 0.45 điểm) để danh sách xoay tươi mỗi ngày.
    const dayJitter = dateKey ? deterministicDayHash(n.slug, dateKey) * 0.45 : 0
    scored.push({ novel: n, score: score + onlineBonus + ratingBonus + popBonus + dayJitter })
  }

  scored.sort((a, b) => (b.score - a.score) || (b.novel.views - a.novel.views) || (a.novel.slug < b.novel.slug ? -1 : 1))
  const topGenres = [...genreWeights.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map(g => g.label)
  return {
    items: scored.slice(0, Math.max(1, limit)).map(s => catalogNovelToApi(s.novel)),
    topGenres,
  }
}

/**
 * Kệ biên tập tĩnh tính hoàn toàn trên R2 Catalog Snapshot (0 lượt đọc D1) —
 * dùng làm "Tinh Chọn Hôm Nay" cho khách mới hoặc kệ theo chủ đề xoay vòng theo ngày.
 */
export function buildCuratedShelves(catalog, { dateKey = vietnamDateKey(), limit = 6 } = {}) {
  const novels = catalog?.novels || []
  if (!novels.length) return []

  const spotlightPool = novels
    .filter(n => n.chapter_count >= 20 || (n.has_epub && n.views > 0))
    .map(n => {
      const onlineBonus = n.chapter_count >= 50 ? 2.2 : (n.chapter_count > 0 ? 1.2 : 0)
      const ratingBonus = n.rating_count > 0 ? (n.rating || 0) * 0.7 : 0
      const popBonus = Math.min(2.5, Math.log10((n.views || 0) + 1) * 0.5)
      const freshness = deterministicDayHash(n.slug, `${dateKey}:spotlight`) * 1.4
      return { novel: n, score: onlineBonus + ratingBonus + popBonus + freshness }
    })
    .sort((a, b) => b.score - a.score || (a.novel.slug < b.novel.slug ? -1 : 1))
    .slice(0, Math.max(1, limit))
    .map(s => catalogNovelToApi(s.novel))

  const completedPool = novels
    .filter(n => n.status === 'completed' && Math.max(n.chapter_count || 0, n.total_chapters || 0) >= 300)
    .map(n => {
      const ratingBonus = n.rating_count > 0 ? (n.rating || 0) * 0.7 : 0
      const popBonus = Math.min(2.5, Math.log10((n.views || 0) + 1) * 0.5)
      const freshness = deterministicDayHash(n.slug, `${dateKey}:completed`) * 1.3
      return { novel: n, score: ratingBonus + popBonus + freshness }
    })
    .sort((a, b) => b.score - a.score || (a.novel.slug < b.novel.slug ? -1 : 1))
    .slice(0, Math.max(1, limit))
    .map(s => catalogNovelToApi(s.novel))

  const shelves = []
  if (spotlightPool.length) {
    shelves.push({ id: 'tinh-chon-hom-nay', title: 'Tinh Chọn Hôm Nay', items: spotlightPool })
  }
  if (completedPool.length) {
    shelves.push({ id: 'hoan-thanh-dang-doc', title: 'Trọn Bộ Đáng Đọc', items: completedPool })
  }
  return shelves
}

/**
 * Lọc thu hẹp thông minh (Faceted Drilldown — học từ LaziBook U2):
 * Trên tập truyện khớp bộ lọc hiện tại, chỉ gợi ý thể loại / #tag / tác giả
 * thực sự thu hẹp kết quả (0 < count < total) và chưa đang được chọn.
 */
export function getRefiningFacets(catalog, params = {}, { maxGenres = 5, maxTags = 6, maxAuthors = 3 } = {}) {
  const list = catalog?.novels || []
  if (!list.length) return { total: 0, genres: [], tags: [], authors: [] }

  // Tái dùng đúng tiêu chí lọc của queryCatalog trên toàn bộ tập khớp.
  const q = foldText(params.q)
  const qSlug = slugify(params.q)
  const genreTargets = genreTargetsFor(params.genre)
  const tagFold = foldText(params.tag)
  const tagSlug = slugify(params.tag)
  const authorFold = foldText(params.author)
  const status = params.status === 'ongoing' || params.status === 'completed' ? params.status : ''
  const hasEpub = params.has_epub === '1' || params.has_epub === 1 || params.has_epub === true || params.has_epub === 'true'
  const minChapters = Math.max(0, parseInt(params.min_chapters, 10) || 0)
  const contentMode = params.content_mode === 'translated' || params.content_mode === 'epub_only' ? params.content_mode : ''

  const matched = list.filter(n => {
    if (status && n.status !== status) return false
    if (hasEpub && !n.has_epub) return false
    if (contentMode === 'translated' && !(n.chapter_count > 0)) return false
    if (contentMode === 'epub_only' && !(n.has_epub && !(n.chapter_count > 0))) return false
    if (minChapters > 0 && Math.max(n.chapter_count || 0, n.total_chapters || 0) < minChapters) return false
    if (authorFold && n._authorFold !== authorFold) return false
    if (genreTargets && ![...genreTargets].some(k => n._genres.has(k))) return false
    if (tagFold) {
      const hitTag = n._tags?.has(tagFold) || (tagSlug && n._tags?.has(tagSlug))
      const hitGenreFallback = !hitTag && n._genres.has(tagFold)
      if (!hitTag && !hitGenreFallback) return false
    }
    if (q && !n._search.includes(q) && !(qSlug && n.slug.includes(qSlug))) return false
    return true
  })

  const total = matched.length
  if (total < 2) return { total, genres: [], tags: [], authors: [] }

  const genreCounts = new Map()
  const tagCounts = new Map()
  const authorCounts = new Map()

  for (const n of matched) {
    const seenG = new Set()
    for (const g of n._genreLabels || []) {
      const k = foldText(g)
      if (!k || seenG.has(k) || (genreTargets && genreTargets.has(k))) continue
      seenG.add(k)
      const prev = genreCounts.get(k)
      genreCounts.set(k, { label: prev?.label || g, count: (prev?.count || 0) + 1 })
    }
    const seenT = new Set()
    for (const t of n._tagLabels || []) {
      const k = foldText(t)
      if (!k || seenT.has(k) || (tagFold && k === tagFold)) continue
      seenT.add(k)
      const prev = tagCounts.get(k)
      tagCounts.set(k, { label: prev?.label || t, count: (prev?.count || 0) + 1 })
    }
    if (!authorFold && isMeaningfulAuthor(n.author)) {
      const k = n._authorFold
      const prev = authorCounts.get(k)
      authorCounts.set(k, { label: prev?.label || n.author.trim(), count: (prev?.count || 0) + 1 })
    }
  }

  const pickNarrowing = (map, max) => [...map.values()]
    .filter(item => item.count > 0 && item.count < total)
    .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label, 'vi'))
    .slice(0, max)

  return {
    total,
    genres: pickNarrowing(genreCounts, maxGenres),
    tags: pickNarrowing(tagCounts, maxTags),
    authors: pickNarrowing(authorCounts, maxAuthors).filter(a => a.count >= 2),
  }
}

/** Top #tags phổ biến trong catalog snapshot (dùng cho chip gợi ý ở trang lọc). */
export function getPopularTags(catalog, { limit = 16 } = {}) {
  const counts = new Map() // fold -> { tag, count }
  for (const n of catalog?.novels || []) {
    for (const t of n._tagLabels || []) {
      const k = foldText(t)
      if (!k) continue
      const prev = counts.get(k)
      counts.set(k, { tag: prev?.tag || t, count: (prev?.count || 0) + 1 })
    }
  }
  return [...counts.values()]
    .sort((a, b) => (b.count - a.count) || a.tag.localeCompare(b.tag, 'vi'))
    .slice(0, Math.max(1, limit))
}

/** Chỉ dùng trong test. */
export function _resetCatalogForTests() {
  manifestState = null
  catalogState = null
  details.clear()
}
