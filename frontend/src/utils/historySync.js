/**
 * historySync.js — đồng bộ lịch sử đọc + chương đã đọc giữa máy này và tài khoản
 * (plans/KE_HOACH_DONG_BO_LICH_SU_DOC_2026-11-27.md mục 5).
 *
 * THUẦN: mọi I/O (localStorage, mạng, đồng hồ) tiêm qua tham số → test bằng
 * node --test (frontend/tests/reading-history-sync.test.mjs). Nối dây thật ở
 * utils/historySyncClient.js.
 *
 * - KÉO: GET /user/history/sync?since=<server_time lần trước> khi đăng nhập / mở
 *   app (≤ 1 lần / 10 phút, mốc `historySyncAt:<identity>`) và khi tab hiện lại
 *   sau ≥ 10 phút. Gộp vào localStorage: lịch sử (bản có thời điểm MỚI HƠN thắng,
 *   giữ tên/bìa local), đoạn "N#pM", `hidden` → bỏ khỏi lịch sử máy này,
 *   ranges → HỢP vào read_chapters_<slug>.
 *   Server trả `has_more` → kéo tiếp với since = server_time (≤ 10 vòng / lần);
 *   CHỈ khi has_more=false mới lưu mốc `historySyncAt`. Dòng "bia mộ" (hidden +
 *   position null — người dùng "Xoá hẳn khỏi tài khoản" ở máy khác) → xoá sạch
 *   dữ liệu đọc của truyện đó ở máy này (purgeSlugLocalData).
 * - ĐẨY: chương được tính đã đọc → ghi local ngay + ghi vào TẬP BẨN
 *   `hd:rcDirty:<identity>` ({slug: "khoảng"}); gom rồi PUT
 *   /user/read-chapters/:slug {add} khi rời chương / ẩn tab / pagehide, tối đa
 *   1 lần / 2 phút / truyện. CHỈ đẩy phần trong tập bẩn của ĐÚNG danh tính đang
 *   đăng nhập (dấu ✓ cũ của tài khoản khác / của khách trên máy dùng chung không
 *   bao giờ bị flush đẩy lên — gộp dữ liệu khách chỉ do authMerge, 1 lần).
 *   "Đã đẩy" lưu ở `hd:rcPushed:<identity>`. 503 (migration 018 chưa chạy) →
 *   ngừng đẩy trong phiên. pagehide → flushBurst: tối đa 5 PUT keepalive song song.
 * - CHỦ dữ liệu đọc trên máy: `hd:readOwner` = danh tính cuối cùng đã đọc/đồng bộ.
 *   Đăng nhập bằng tài khoản KHÁC chủ (chủ không phải khách) → AuthContext hỏi
 *   "Xoá / Gộp" trước khi authMerge (needsOwnerDecision).
 * - Đăng xuất không giữ lịch sử → clearAccountLocalData xoá mọi dữ liệu đọc ở máy.
 */
import {
  parseRanges, formatRanges, unionRanges, subtractRanges, idsToRanges, rangesToIds, capRanges, countRanges,
} from './chapterRanges.js'

export const SYNC_INTERVAL_MS = 10 * 60 * 1000
export const PUSH_INTERVAL_MS = 2 * 60 * 1000
export const HISTORY_LIMIT = 50
export const FLUSH_ALL_MAX_SLUGS = 10
export const PULL_MAX_ROUNDS = 10
// pagehide: trình duyệt giới hạn tổng body keepalive đang bay ~64 KB.
export const BURST_MAX_REQUESTS = 5
export const BURST_MAX_BYTES = 60_000

// Khoá localStorage — PHẢI khớp utils/readingHistory.js + pages/Reader.jsx.
export const KEYS = {
  history: 'reading_history_v2',
  lastNovel: 'last_read_novel',
  chapterPrefix: 'last_read_chapter_',
  timePrefix: 'last_read_time_',
  readSetPrefix: 'read_chapters_',
  readBanPrefix: 'hd:readBan:',
  editionPrefix: 'hd:ban:',
  scrollPrefix: 'readerPos_',
  progressQueuePrefix: 'progressQueue_',
  syncAtPrefix: 'historySyncAt:',
  pushedPrefix: 'hd:rcPushed:',
  dirtyPrefix: 'hd:rcDirty:',
  readOwner: 'hd:readOwner',
  recentCachePrefix: 'hd:recentCache:',
  mergeFlagPrefix: 'authMerged:',
}

export const syncAtKey = identity => `${KEYS.syncAtPrefix}${identity}`
export const pushedKey = identity => `${KEYS.pushedPrefix}${identity}`
export const dirtyKey = identity => `${KEYS.dirtyPrefix}${identity}`
export const recentCacheKey = identity => `${KEYS.recentCachePrefix}${identity}`

// ── Tiện ích storage an toàn ───────────────────────────────────────────────
function sGet(storage, key) {
  try { return storage.getItem(key) } catch { return null }
}
function sSet(storage, key, value) {
  try { storage.setItem(key, value); return true } catch { return false }
}
function sRemove(storage, key) {
  try { storage.removeItem(key) } catch { /* bỏ qua */ }
}
function sJson(storage, key, fallback) {
  try {
    const v = JSON.parse(sGet(storage, key) ?? 'null')
    return v === null || v === undefined ? fallback : v
  } catch { return fallback }
}
/** Mọi khoá hiện có (chụp trước — xoá trong lúc duyệt không làm lệch chỉ số). */
export function storageKeys(storage) {
  const out = []
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i)
      if (k) out.push(k)
    }
  } catch { /* storage bị chặn */ }
  return out
}

// ── Thời gian / vị trí ─────────────────────────────────────────────────────
/** 'YYYY-MM-DD HH:MM:SS' (UTC, D1) / ISO / epoch → ms; không đọc được → 0. */
export function serverTimeMs(value) {
  if (value == null || value === '') return 0
  if (typeof value === 'number') return Number.isFinite(value) ? (value < 1e12 ? value * 1000 : value) : 0
  const s = String(value).trim()
  if (/^\d+$/.test(s)) return serverTimeMs(Number(s))
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

/** "12#p34" → { chapter: 12, paragraph: 34 }; "12" → { chapter: 12, paragraph: null }. */
export function parsePosition(position) {
  const m = String(position ?? '').match(/^(\d{1,7})(?:#p(\d{1,6}))?$/)
  if (!m) return { chapter: null, paragraph: null }
  return { chapter: Number(m[1]), paragraph: m[2] === undefined ? null : Number(m[2]) }
}

/** Mốc "lần kéo trước" → có nên kéo nữa không. */
export function shouldPull(state, now, minIntervalMs = SYNC_INTERVAL_MS) {
  if (!state || !Number.isFinite(state.at)) return true
  return now - state.at >= minIntervalMs || now < state.at // đồng hồ máy bị lùi → kéo lại
}

function validParagraph(v) {
  return Number.isInteger(v) && v >= 0 && v <= 100_000
}

// ── Gộp lịch sử local ↔ server ─────────────────────────────────────────────
/**
 * Gộp tiến độ server vào lịch sử local (reading_history_v2).
 * localList: [{slug, chapter, paragraph?, title, cover_url, timestamp, ban?}]
 * progress:  [{slug, chapter, position, type, updated_at, client_updated_at?, hidden?, title?, cover_url?}]
 * → { list (mới nhất trước, ≤ limit), changed: [entry], removed: [slug], purged: [slug] }
 * Quy tắc: hidden → bỏ khỏi lịch sử; hidden + position null = "bia mộ" (xoá hẳn)
 * → thêm vào `purged` (applySyncPayload xoá sạch dữ liệu đọc truyện đó); EPUB bỏ
 * qua (Reader EPUB tự lo); giữ tên/bìa local (server sync không trả); bản dịch
 * phụ (ban) chỉ giữ khi vẫn cùng chương.
 * Chống LÙI ĐOẠN khi đồng hồ các máy lệch nhau — server chỉ thắng khi:
 *  (a) server ở CHƯƠNG KHÁC và `updated_at` (giờ server) mới hơn mốc local
 *      (max(timestamp, paragraph_at)); hoặc
 *  (b) CÙNG CHƯƠNG, server có đoạn, và `client_updated_at` server > mốc
 *      `paragraph_at` local (local chưa có đoạn → nhận đoạn server).
 * Ngoài ra giữ nguyên bản local.
 */
export function mergeServerProgress(localList, progress, { limit = HISTORY_LIMIT } = {}) {
  const map = new Map()
  for (const e of Array.isArray(localList) ? localList : []) {
    if (e && typeof e.slug === 'string' && e.slug && !map.has(e.slug)) map.set(e.slug, e)
  }
  const changed = []
  const removed = []
  const purged = []
  for (const p of Array.isArray(progress) ? progress : []) {
    if (!p || typeof p.slug !== 'string' || !p.slug) continue
    if (p.hidden) {
      if (isTombstone(p) && !purged.includes(p.slug)) purged.push(p.slug)
      if (map.has(p.slug)) { map.delete(p.slug); removed.push(p.slug) }
      continue
    }
    if (p.type && p.type !== 'chapter') continue
    const chapter = Number(p.chapter)
    if (!Number.isSafeInteger(chapter) || chapter <= 0) continue
    const rawClientAt = Number(p.client_updated_at)
    const clientAt = Number.isFinite(rawClientAt) && rawClientAt > 0 ? rawClientAt : 0
    const serverAt = serverTimeMs(p.updated_at)
    const pos = parsePosition(p.position)
    const serverPara = pos.chapter === chapter && validParagraph(pos.paragraph) ? pos.paragraph : null
    const local = map.get(p.slug)
    let entry
    if (!local) {
      entry = baseEntry(p, chapter, null, serverAt || clientAt || Date.now())
      if (serverPara !== null) {
        entry.paragraph = serverPara
        if (clientAt) entry.paragraph_at = clientAt
      }
    } else if (String(local.chapter) !== String(chapter)) {
      // (a) Khác chương: so GIỜ SERVER với mốc local — server nhận đoạn trễ hơn máy
      // (gom ≥ 60 giây) nên mốc local gồm cả paragraph_at.
      const localAt = Math.max(Number(local.timestamp) || 0, Number(local.paragraph_at) || 0)
      const at = serverAt || clientAt
      if (!(at > localAt)) continue
      entry = baseEntry(p, chapter, local, at)
      if (serverPara !== null) {
        entry.paragraph = serverPara
        if (clientAt) entry.paragraph_at = clientAt
      }
    } else {
      // (b) Cùng chương: chỉ đoạn có thể đổi.
      const localHasPara = validParagraph(local.paragraph)
      const serverWins = serverPara !== null && serverPara !== local.paragraph
        && (!localHasPara || (clientAt > 0 && clientAt > (Number(local.paragraph_at) || 0)))
      if (!serverWins) continue
      entry = baseEntry(p, chapter, local, Math.max(Number(local.timestamp) || 0, serverAt || 0) || Date.now())
      entry.paragraph = serverPara
      if (clientAt) entry.paragraph_at = clientAt
      if (local.ban) entry.ban = local.ban
    }
    map.set(p.slug, entry)
    changed.push(entry)
  }
  const list = [...map.values()]
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
    .slice(0, limit)
  return { list, changed, removed, purged }
}

function baseEntry(p, chapter, local, timestamp) {
  return {
    slug: p.slug,
    chapter: String(chapter),
    title: local?.title || p.title || null,
    cover_url: local?.cover_url || p.cover_url || null,
    timestamp,
  }
}

/** Dòng tiến độ "bia mộ" do DELETE /user/history/:slug?purge=1: ẩn + không còn vị trí. */
export function isTombstone(p) {
  return Boolean(p && p.hidden && (p.position === null || p.position === undefined || p.position === ''))
}

/** Hợp ranges server vào mảng id local; trả mảng mới, hoặc null nếu không đổi. */
export function unionLocalIds(localIds, ranges) {
  const list = Array.isArray(localIds) ? localIds.map(String) : []
  const parsed = typeof ranges === 'string' ? parseRanges(ranges) : ranges
  if (!parsed || !parsed.length) return null
  const have = new Set(list)
  let added = false
  for (const id of rangesToIds(parsed)) {
    if (!have.has(id)) { have.add(id); list.push(id); added = true }
  }
  return added ? list : null
}

// ── Chương đã đọc: phần chưa đẩy ───────────────────────────────────────────
/** Đọc bản đồ "đã đẩy" { slug: { r: "1-3", at: ms } }. */
export function readPushedMap(storage, identity) {
  const m = sJson(storage, pushedKey(identity), {})
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {}
}
function writePushedMap(storage, identity, map) {
  sSet(storage, pushedKey(identity), JSON.stringify(map))
}

export function readLocalIds(storage, slug) {
  const v = sJson(storage, `${KEYS.readSetPrefix}${slug}`, [])
  return Array.isArray(v) ? v.map(String) : []
}

/** Khoảng chương có ở máy mà chưa đẩy lên server. */
export function computePending(localIds, pushedRanges) {
  const pushed = typeof pushedRanges === 'string' ? (parseRanges(pushedRanges) || []) : (pushedRanges || [])
  return subtractRanges(idsToRanges(localIds), pushed)
}

/** Quyết định đẩy: có phần chưa đẩy VÀ (force hoặc đã qua ≥ 2 phút từ lần thử trước). */
export function shouldPush({ pending, lastPushAt, now, force = false, minIntervalMs = PUSH_INTERVAL_MS }) {
  if (!Array.isArray(pending) || pending.length === 0) return false
  if (force) return true
  const last = Number(lastPushAt) || 0
  return !last || now - last >= minIntervalMs || now < last
}

/** Đánh dấu các khoảng là "server đã có" (sau PUT thành công / sau khi kéo về) — gỡ luôn khỏi tập bẩn. */
export function notePushed(storage, identity, slug, ranges, { at } = {}) {
  const map = readPushedMap(storage, identity)
  const cur = map[slug] || {}
  const list = typeof ranges === 'string' ? (parseRanges(ranges) || []) : (ranges || [])
  const merged = unionRanges(parseRanges(cur.r || '') || [], list)
  map[slug] = { r: formatRanges(merged), at: at ?? cur.at ?? 0 }
  writePushedMap(storage, identity, map)
  removeDirty(storage, identity, slug, list)
}

// ── Tập bẩn: chương đánh dấu đọc BỞI danh tính này, chưa đẩy ────────────────
/** { slug: "1-3,5" } của danh tính. */
export function readDirtyMap(storage, identity) {
  const m = sJson(storage, dirtyKey(identity), {})
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {}
}
function writeDirtyMap(storage, identity, map) {
  if (Object.keys(map).length) sSet(storage, dirtyKey(identity), JSON.stringify(map))
  else sRemove(storage, dirtyKey(identity))
}
/** Thêm khoảng vào tập bẩn của danh tính. */
export function addDirty(storage, identity, slug, ranges) {
  const list = typeof ranges === 'string' ? (parseRanges(ranges) || []) : (ranges || [])
  if (!identity || !slug || !list.length) return
  const map = readDirtyMap(storage, identity)
  map[slug] = formatRanges(unionRanges(parseRanges(map[slug] || '') || [], list))
  writeDirtyMap(storage, identity, map)
}
/** Gỡ khoảng khỏi tập bẩn (ranges null → gỡ cả truyện). */
export function removeDirty(storage, identity, slug, ranges = null) {
  if (!identity || !slug) return
  const map = readDirtyMap(storage, identity)
  if (!(slug in map)) return
  if (ranges === null) delete map[slug]
  else {
    const list = typeof ranges === 'string' ? (parseRanges(ranges) || []) : ranges
    const left = subtractRanges(parseRanges(map[slug] || '') || [], list)
    if (left.length) map[slug] = formatRanges(left)
    else delete map[slug]
  }
  writeDirtyMap(storage, identity, map)
}

// ── Chủ dữ liệu đọc trên máy ───────────────────────────────────────────────
const READING_DATA_PREFIXES = [KEYS.chapterPrefix, KEYS.readSetPrefix, KEYS.readBanPrefix, KEYS.scrollPrefix]

/** Máy còn dữ liệu đọc (lịch sử / dấu ✓ / vị trí cuộn) hay không. */
export function hasLocalReadingData(storage) {
  const hist = sJson(storage, KEYS.history, [])
  if (Array.isArray(hist) && hist.length) return true
  return storageKeys(storage).some(k => READING_DATA_PREFIXES.some(p => k.startsWith(p)))
}

/**
 * Danh tính sở hữu dữ liệu đọc trên máy: 'user:<id>' | 'guest' | null (chưa rõ).
 * Dữ liệu từ trước khi có khoá `hd:readOwner` → suy từ cờ authMerged:<id> mới
 * nhất (tài khoản đã đăng nhập gần nhất trên máy này).
 */
export function getReadOwner(storage) {
  const v = sGet(storage, KEYS.readOwner)
  if (v) return v
  if (!hasLocalReadingData(storage)) return null
  let best = null
  let bestAt = -1
  for (const k of storageKeys(storage)) {
    if (!k.startsWith(KEYS.mergeFlagPrefix)) continue
    const at = Number(sGet(storage, k)) || 0
    if (at > bestAt) { bestAt = at; best = `user:${k.slice(KEYS.mergeFlagPrefix.length)}` }
  }
  return best
}

/**
 * Ghi chủ = identity khi chủ hiện tại trống / là khách / chính nó. Không bao giờ
 * cướp quyền của tài khoản KHÁC (chờ người dùng chọn Xoá/Gộp). Khách chỉ ghi khi
 * chưa có chủ. → true nếu identity là chủ sau lời gọi.
 */
export function claimReadOwner(storage, identity) {
  if (!identity) return false
  const cur = getReadOwner(storage)
  if (cur === identity) {
    if (!sGet(storage, KEYS.readOwner)) sSet(storage, KEYS.readOwner, identity)
    return true
  }
  if (identity === 'guest') {
    if (cur) return false
    sSet(storage, KEYS.readOwner, 'guest')
    return true
  }
  if (cur && cur !== 'guest') return false
  sSet(storage, KEYS.readOwner, identity)
  return true
}

/** Đăng nhập identity trên máy còn dữ liệu đọc của tài khoản KHÁC → phải hỏi Xoá/Gộp. */
export function needsOwnerDecision(storage, identity) {
  if (!identity || identity === 'guest') return false
  const owner = getReadOwner(storage)
  return Boolean(owner) && owner !== 'guest' && owner !== identity && hasLocalReadingData(storage)
}

/**
 * Áp lựa chọn của người dùng cho dữ liệu đọc của tài khoản khác:
 * 'clear' → xoá sạch dữ liệu đọc ở máy (cả hàng đợi/mốc của chủ cũ);
 * 'merge' → giữ, gỡ cờ authMerged:<userId> để authMerge gộp lên tài khoản mới.
 * Cả hai → chủ mới = identity.
 */
export function resolveOwnerDecision(storage, { identity, userId, choice, cookies } = {}) {
  const owner = getReadOwner(storage)
  if (choice === 'clear') {
    const ownerId = typeof owner === 'string' && owner.startsWith('user:') ? owner.slice(5) : undefined
    clearAccountLocalData(storage, { identity: owner && owner !== 'guest' ? owner : undefined, userId: ownerId, cookies })
  } else if (choice === 'merge') {
    if (userId !== undefined && userId !== null && userId !== '') sRemove(storage, `${KEYS.mergeFlagPrefix}${userId}`)
  } else return false
  sSet(storage, KEYS.readOwner, identity)
  return true
}

/**
 * Xoá sạch dấu vết đọc của 1 truyện ở máy (purge / bia mộ): mục lịch sử + khoá
 * per-slug + cookie, read_chapters_<slug>, dấu ✓ bản dịch phụ, bản dịch đã chọn,
 * vị trí cuộn, và "đã đẩy"/"bẩn" của identity (để không đẩy ✓ cũ lên lại).
 */
export function purgeSlugLocalData(storage, slug, { identity, cookies } = {}) {
  if (!slug) return
  const hist = sJson(storage, KEYS.history, [])
  if (Array.isArray(hist) && hist.some(e => e?.slug === slug)) {
    sSet(storage, KEYS.history, JSON.stringify(hist.filter(e => e?.slug !== slug)))
  }
  removeSlugKeys(storage, slug, cookies)
  sRemove(storage, `${KEYS.readSetPrefix}${slug}`)
  sRemove(storage, `${KEYS.scrollPrefix}${slug}`)
  sRemove(storage, `${KEYS.editionPrefix}${slug}`)
  for (const k of storageKeys(storage)) {
    if (!k.startsWith(KEYS.readBanPrefix)) continue
    const rest = k.slice(KEYS.readBanPrefix.length)
    if (rest.slice(rest.indexOf(':') + 1) === slug && rest.includes(':')) sRemove(storage, k)
  }
  if (identity) {
    const pushed = readPushedMap(storage, identity)
    if (slug in pushed) { delete pushed[slug]; writePushedMap(storage, identity, pushed) }
    removeDirty(storage, identity, slug)
  }
}

// ── Áp gói đồng bộ vào storage ─────────────────────────────────────────────
/**
 * Áp kết quả GET /user/history/sync (hoặc danh sách /user/history) vào storage.
 * cookies (tuỳ chọn): { remove(name) } — bỏ cookie last_read_* của truyện bị ẩn.
 * → { changedSlugs, removedSlugs, readSlugs, purgedSlugs } (mảng slug)
 */
export function applySyncPayload(storage, payload, { identity, cookies } = {}) {
  const progress = Array.isArray(payload?.progress) ? payload.progress : []
  const localList = sJson(storage, KEYS.history, [])
  const { list, changed, removed, purged } = mergeServerProgress(Array.isArray(localList) ? localList : [], progress)
  if (changed.length || removed.length) sSet(storage, KEYS.history, JSON.stringify(list))
  for (const e of changed) {
    // getAllHistory lấy chương từ khoá per-slug trước → phải cập nhật cả khoá này.
    sSet(storage, `${KEYS.chapterPrefix}${e.slug}`, String(e.chapter))
    sSet(storage, `${KEYS.timePrefix}${e.slug}`, String(Math.floor(e.timestamp)))
  }
  for (const slug of removed) removeSlugKeys(storage, slug, cookies)
  // Truyện bị ẩn nhưng không có trong reading_history_v2 (dữ liệu cũ chỉ có khoá per-slug).
  for (const p of progress) {
    if (p?.hidden && typeof p.slug === 'string' && !removed.includes(p.slug) && sGet(storage, `${KEYS.chapterPrefix}${p.slug}`) !== null) {
      removeSlugKeys(storage, p.slug, cookies)
      removed.push(p.slug)
    }
  }
  // Bia mộ (xoá hẳn ở máy khác) → xoá cả ✓, vị trí cuộn, "đã đẩy"/"bẩn" của truyện.
  // Làm TRƯỚC khi hợp read_chapters: khoảng server trả sau bia mộ (đọc lại) vẫn được nhận.
  for (const slug of purged) {
    purgeSlugLocalData(storage, slug, { identity, cookies })
    if (!removed.includes(slug)) removed.push(slug)
  }
  const readSlugs = []
  for (const rc of Array.isArray(payload?.read_chapters) ? payload.read_chapters : []) {
    if (!rc || typeof rc.slug !== 'string' || !rc.slug) continue
    const parsed = parseRanges(rc.ranges || '')
    if (!parsed || !parsed.length) continue
    const next = unionLocalIds(readLocalIds(storage, rc.slug), parsed)
    if (next) { sSet(storage, `${KEYS.readSetPrefix}${rc.slug}`, JSON.stringify(next)); readSlugs.push(rc.slug) }
    if (identity) notePushed(storage, identity, rc.slug, parsed)
  }
  return { changedSlugs: changed.map(e => e.slug), removedSlugs: removed, readSlugs, purgedSlugs: purged }
}

function removeSlugKeys(storage, slug, cookies) {
  sRemove(storage, `${KEYS.chapterPrefix}${slug}`)
  sRemove(storage, `${KEYS.timePrefix}${slug}`)
  if (sGet(storage, KEYS.lastNovel) === slug) {
    sRemove(storage, KEYS.lastNovel)
    try { cookies?.removeIfEquals?.(KEYS.lastNovel, slug) } catch { /* bỏ qua */ }
  }
  try { cookies?.remove?.(`${KEYS.chapterPrefix}${slug}`) } catch { /* bỏ qua */ }
}

// ── Đăng xuất: xoá dữ liệu đọc gắn tài khoản ───────────────────────────────
/**
 * Xoá khỏi máy: lịch sử đọc, mọi read_chapters_* (cả bản dịch phụ), bản dịch đã
 * chọn, vị trí cuộn, hàng đợi tiến độ offline CỦA TÀI KHOẢN, mốc đồng bộ, cache
 * "Truyện vừa đọc", cờ authMerged của user. Không đụng cài đặt đọc / giao diện.
 * identity: 'user:<id>'; userId: id thô (cờ authMerged:<id>).
 * cookies (tuỳ chọn): { list(): string[], remove(name) } cho cookie last_read_*.
 * → số khoá đã xoá.
 */
export function clearAccountLocalData(storage, { identity, userId, cookies } = {}) {
  // hd:readOwner: dữ liệu đọc đã xoá hết → máy không còn "chủ".
  const exact = new Set([KEYS.history, KEYS.lastNovel, KEYS.readOwner])
  if (identity) {
    exact.add(syncAtKey(identity))
    exact.add(pushedKey(identity))
    exact.add(dirtyKey(identity))
    exact.add(recentCacheKey(identity))
  }
  if (userId !== undefined && userId !== null && userId !== '') exact.add(`${KEYS.mergeFlagPrefix}${userId}`)
  const prefixes = [
    KEYS.chapterPrefix, KEYS.timePrefix, KEYS.readSetPrefix, KEYS.readBanPrefix, KEYS.editionPrefix, KEYS.scrollPrefix,
  ]
  if (identity) prefixes.push(`${KEYS.progressQueuePrefix}${identity}_`)
  let n = 0
  for (const k of storageKeys(storage)) {
    if (exact.has(k) || prefixes.some(p => k.startsWith(p))) { sRemove(storage, k); n++ }
  }
  try {
    for (const name of cookies?.list?.() || []) cookies.remove(name)
  } catch { /* bỏ qua */ }
  return n
}

// ── Bộ điều phối ───────────────────────────────────────────────────────────
/**
 * deps: {
 *   storage, cookies?,
 *   getIdentity: () => 'user:<id>' | 'guest',
 *   isLoggedIn: () => boolean,
 *   fetchSync: (since|null) => Promise<{server_time, progress, read_chapters, unavailable}>,
 *   putReadChapters: (slug, add) => Promise<{ok, ranges?, count?}>   // lỗi: err.response.status
 *   now?: () => ms,
 *   onApplied?: (info) => void,   // sau khi gộp có thay đổi (để UI vẽ lại)
 * }
 */
export function createHistorySync(deps) {
  const now = deps.now || (() => Date.now())
  let pushDisabled = false
  let pulling = null
  const inFlight = new Set()

  const loggedIn = () => {
    try { return Boolean(deps.isLoggedIn()) } catch { return false }
  }

  // Kéo dở (has_more sau PULL_MAX_ROUNDS vòng / server không tiến được): nhớ con
  // trỏ TRONG PHIÊN để lần kéo sau đi tiếp; KHÔNG ghi historySyncAt (mốc chỉ lưu
  // khi đã kéo hết), nên tải lại trang thì kéo lại từ mốc cũ — đúng, chỉ tốn thêm.
  let cursor = null // { identity, since }

  async function pull({ force = false, minIntervalMs = SYNC_INTERVAL_MS, maxRounds = PULL_MAX_ROUNDS } = {}) {
    if (!loggedIn()) return { skipped: 'guest' }
    if (pulling) return pulling
    const identity = deps.getIdentity()
    const key = syncAtKey(identity)
    const state = sJson(deps.storage, key, null)
    const resuming = cursor && cursor.identity === identity
    if (!force && !resuming && !shouldPull(state, now(), minIntervalMs)) return { skipped: 'fresh' }
    pulling = (async () => {
      let since = resuming ? cursor.since : (state?.server_time || null)
      const total = { changedSlugs: [], removedSlugs: [], readSlugs: [], purgedSlugs: [], rounds: 0, complete: false }
      for (let round = 0; round < maxRounds; round++) {
        const payload = await deps.fetchSync(since)
        // Đăng xuất / đổi tài khoản trong lúc chờ → bỏ kết quả.
        if (!loggedIn() || deps.getIdentity() !== identity) return { skipped: 'identity-changed' }
        total.rounds += 1
        const info = applySyncPayload(deps.storage, payload || {}, { identity, cookies: deps.cookies })
        for (const k of ['changedSlugs', 'removedSlugs', 'readSlugs', 'purgedSlugs']) {
          for (const s of info[k] || []) if (!total[k].includes(s)) total[k].push(s)
        }
        const next = payload?.server_time || null
        if (!payload?.has_more) {
          if (next) sSet(deps.storage, key, JSON.stringify({ server_time: next, at: now() }))
          cursor = null
          total.complete = true
          break
        }
        // has_more nhưng mốc không tiến (trang toàn dòng trùng giây) → dừng, tránh lặp vô hạn.
        if (!next || next === since) break
        since = next
        cursor = { identity, since }
      }
      claimReadOwner(deps.storage, identity)
      if (total.changedSlugs.length || total.removedSlugs.length || total.readSlugs.length) {
        try { deps.onApplied?.(total) } catch { /* bỏ qua */ }
      }
      return total
    })()
    try {
      return await pulling
    } finally {
      pulling = null
    }
  }

  /**
   * Ghi chương đã đọc vào máy (ban → khoá riêng, không đẩy). Đã đăng nhập +
   * chương dạng số → thêm vào tập bẩn của ĐÚNG danh tính này. Trả true nếu mới.
   */
  function markRead(slug, chapterId, { ban = null } = {}) {
    if (!slug || chapterId === null || chapterId === undefined || chapterId === '') return false
    const key = ban ? `${KEYS.readBanPrefix}${ban}:${slug}` : `${KEYS.readSetPrefix}${slug}`
    const list = sJson(deps.storage, key, [])
    const arr = Array.isArray(list) ? list.map(String) : []
    const id = String(chapterId)
    const identity = loggedIn() ? deps.getIdentity() : 'guest'
    claimReadOwner(deps.storage, identity)
    if (arr.includes(id)) return false
    arr.push(id)
    const ok = sSet(deps.storage, key, JSON.stringify(arr))
    if (ok && !ban && identity !== 'guest') addDirty(deps.storage, identity, slug, idsToRanges([id]))
    return ok
  }

  /** Khoảng chưa đẩy của 1 truyện = tập bẩn (danh tính hiện tại) − đã đẩy. */
  function pendingFor(slug) {
    if (!loggedIn()) return []
    const identity = deps.getIdentity()
    const dirty = parseRanges(readDirtyMap(deps.storage, identity)[slug] || '') || []
    const entry = readPushedMap(deps.storage, identity)[slug] || {}
    return subtractRanges(dirty, parseRanges(entry.r || '') || [])
  }

  async function flush(slug, { force = false } = {}) {
    if (!slug) return { skipped: 'no-slug' }
    if (!loggedIn()) return { skipped: 'guest' }
    if (pushDisabled) return { skipped: 'disabled' }
    if (inFlight.has(slug)) return { skipped: 'in-flight' }
    const identity = deps.getIdentity()
    const map = readPushedMap(deps.storage, identity)
    const entry = map[slug] || { r: '', at: 0 }
    const pending = pendingFor(slug)
    if (!pending.length) removeDirty(deps.storage, identity, slug) // dọn mục bẩn đã nằm trọn trong "đã đẩy"
    const t = now()
    if (!shouldPush({ pending, lastPushAt: entry.at, now: t, force })) {
      return { skipped: pending.length ? 'throttled' : 'nothing' }
    }
    const send = capRanges(pending)
    const add = formatRanges(send)
    // Ghi mốc TRƯỚC khi gửi: 2 sự kiện liền nhau (visibilitychange + pagehide) không bắn 2 PUT.
    map[slug] = { r: entry.r || '', at: t }
    writePushedMap(deps.storage, identity, map)
    inFlight.add(slug)
    try {
      const res = await deps.putReadChapters(slug, add)
      const serverRanges = parseRanges(res?.ranges || '') || []
      notePushed(deps.storage, identity, slug, unionRanges(send, serverRanges), { at: t })
      // Server trả tập đã HỢP (gồm chương đọc ở máy khác) → bổ sung vào máy này.
      if (serverRanges.length) {
        const next = unionLocalIds(readLocalIds(deps.storage, slug), serverRanges)
        if (next) {
          sSet(deps.storage, `${KEYS.readSetPrefix}${slug}`, JSON.stringify(next))
          try { deps.onApplied?.({ changedSlugs: [], removedSlugs: [], readSlugs: [slug] }) } catch { /* bỏ qua */ }
        }
      }
      return { pushed: add, count: countRanges(send) }
    } catch (err) {
      const status = err?.response?.status ?? err?.status ?? 0
      if (status === 503) pushDisabled = true // migration 018 chưa chạy → giữ local, thôi đẩy trong phiên
      // Lỗi vĩnh viễn với dữ liệu này (truyện bị gỡ, khoảng hỏng, quá lớn) → coi như đã đẩy, khỏi gửi mãi.
      else if (status === 400 || status === 404 || status === 413) notePushed(deps.storage, identity, slug, send, { at: t })
      // 401 / lỗi mạng / 5xx khác: giữ "chưa đẩy", lần sau (≥ 2 phút) thử lại.
      return { error: status || 'network' }
    } finally {
      inFlight.delete(slug)
    }
  }

  /**
   * Các truyện trong TẬP BẨN của danh tính hiện tại còn chương chưa đẩy (theo
   * thứ tự lịch sử đọc mới nhất trước). Không quét read_chapters_* — dấu ✓ của
   * khách / tài khoản khác trên máy không bao giờ lọt vào đây.
   */
  function pendingSlugs() {
    if (!loggedIn()) return []
    const dirty = readDirtyMap(deps.storage, deps.getIdentity())
    const slugs = Object.keys(dirty)
    if (!slugs.length) return []
    const rank = new Map()
    const hist = sJson(deps.storage, KEYS.history, [])
    ;(Array.isArray(hist) ? hist : []).forEach((e, i) => { if (e?.slug && !rank.has(e.slug)) rank.set(e.slug, i) })
    return slugs
      .sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity))
      .filter(slug => pendingFor(slug).length > 0)
  }

  /** Đẩy lần lượt (tuần tự — mỗi PUT = 1 lượt ghi D1) các truyện còn chương chưa đẩy. */
  async function flushAll({ force = false, maxSlugs = FLUSH_ALL_MAX_SLUGS } = {}) {
    const results = []
    for (const slug of pendingSlugs().slice(0, maxSlugs)) {
      if (pushDisabled) break
      results.push([slug, await flush(slug, { force })])
    }
    return results
  }

  /**
   * pagehide / tab ẩn: trang có thể bị huỷ ngay sau sự kiện nên KHÔNG chờ tuần
   * tự — bắn ĐỒNG THỜI tối đa `max` PUT (keepalive) với tổng body < `maxBytes`
   * (trình duyệt chặn keepalive vượt ~64 KB). Mỗi fetch được phát đồng bộ ngay
   * trong lời gọi; truyện còn lại để lần sau. Trả Promise (để test chờ được).
   */
  function flushBurst({ force = false, max = BURST_MAX_REQUESTS, maxBytes = BURST_MAX_BYTES } = {}) {
    if (!loggedIn() || pushDisabled) return Promise.resolve([])
    const jobs = []
    let bytes = 0
    for (const slug of pendingSlugs()) {
      if (jobs.length >= max) break
      const size = formatRanges(capRanges(pendingFor(slug))).length + 16 // {"add":"…"}
      if (bytes + size > maxBytes) continue
      bytes += size
      jobs.push(flush(slug, { force }).then(r => [slug, r], () => [slug, { error: true }]))
    }
    return Promise.all(jobs)
  }

  return {
    pull,
    markRead,
    flush,
    flushAll,
    flushBurst,
    pendingFor,
    pendingSlugs,
    isPushDisabled: () => pushDisabled,
  }
}
