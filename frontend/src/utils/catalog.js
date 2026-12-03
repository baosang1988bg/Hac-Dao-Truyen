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
import { genreLabel, isKnownBadGenre, splitGenres } from './genreLabels.js'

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
  return Boolean(q || genre || params.sort === 'rating' || params.sort === 'title')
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
    novels.push(novel)
  }
  return { version: json?.version || '', novels }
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
 * Cùng ngữ nghĩa GET /api/novels: q, genre, status, has_epub, sort, order,
 * page, limit. Trả { items, total, page, limit, pages } (items = object catalog).
 */
export function queryCatalog(catalog, params = {}) {
  const list = catalog?.novels || []
  const q = foldText(params.q)
  const qSlug = slugify(params.q)
  const genreTargets = genreTargetsFor(params.genre)
  const status = params.status === 'ongoing' || params.status === 'completed' ? params.status : ''
  const hasEpub = params.has_epub === '1' || params.has_epub === 1 || params.has_epub === true || params.has_epub === 'true'

  const matched = list.filter(n => {
    if (status && n.status !== status) return false
    if (hasEpub && !n.has_epub) return false
    if (genreTargets && ![...genreTargets].some(k => n._genres.has(k))) return false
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
  const promise = http.get(apiPath(manifest.index_url)).then(res => {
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

/** Chỉ dùng trong test. */
export function _resetCatalogForTests() {
  manifestState = null
  catalogState = null
  details.clear()
}
