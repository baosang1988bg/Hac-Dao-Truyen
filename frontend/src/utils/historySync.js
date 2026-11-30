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
 * - ĐẨY: chương được tính đã đọc → ghi local ngay; gom rồi PUT
 *   /user/read-chapters/:slug {add} khi rời chương / ẩn tab / pagehide, tối đa
 *   1 lần / 2 phút / truyện. "Đã đẩy" lưu ở `hd:rcPushed:<identity>` để không
 *   gửi lại. 503 (migration 018 chưa chạy) → ngừng đẩy trong phiên.
 * - Đăng xuất không giữ lịch sử → clearAccountLocalData xoá mọi dữ liệu đọc ở máy.
 */
import {
  parseRanges, formatRanges, unionRanges, subtractRanges, idsToRanges, rangesToIds, capRanges, countRanges,
} from './chapterRanges.js'

export const SYNC_INTERVAL_MS = 10 * 60 * 1000
export const PUSH_INTERVAL_MS = 2 * 60 * 1000
export const HISTORY_LIMIT = 50
export const FLUSH_ALL_MAX_SLUGS = 10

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
  recentCachePrefix: 'hd:recentCache:',
  mergeFlagPrefix: 'authMerged:',
}

export const syncAtKey = identity => `${KEYS.syncAtPrefix}${identity}`
export const pushedKey = identity => `${KEYS.pushedPrefix}${identity}`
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
 * → { list (mới nhất trước, ≤ limit), changed: [entry], removed: [slug] }
 * Quy tắc: hidden → bỏ; EPUB bỏ qua (Reader EPUB tự lo); bản nào có thời điểm
 * MỚI HƠN thắng; giữ tên/bìa local (server sync không trả); đoạn văn chỉ dùng
 * khi "N#pM" đúng chương; bản dịch phụ (ban) chỉ giữ khi vẫn cùng chương.
 */
export function mergeServerProgress(localList, progress, { limit = HISTORY_LIMIT } = {}) {
  const map = new Map()
  for (const e of Array.isArray(localList) ? localList : []) {
    if (e && typeof e.slug === 'string' && e.slug && !map.has(e.slug)) map.set(e.slug, e)
  }
  const changed = []
  const removed = []
  for (const p of Array.isArray(progress) ? progress : []) {
    if (!p || typeof p.slug !== 'string' || !p.slug) continue
    if (p.hidden) {
      if (map.has(p.slug)) { map.delete(p.slug); removed.push(p.slug) }
      continue
    }
    if (p.type && p.type !== 'chapter') continue
    const chapter = Number(p.chapter)
    if (!Number.isSafeInteger(chapter) || chapter <= 0) continue
    const clientAt = Number(p.client_updated_at)
    const at = Number.isFinite(clientAt) && clientAt > 0 ? clientAt : serverTimeMs(p.updated_at)
    const local = map.get(p.slug)
    // Mốc local = lúc mở chương HOẶC lúc ghi đoạn gần nhất (paragraph_at) —
    // server nhận đoạn trễ hơn máy (gom ≥ 60 giây) nên không được đè lùi.
    const localAt = Math.max(Number(local?.timestamp) || 0, Number(local?.paragraph_at) || 0)
    if (local && localAt >= at) continue
    const sameChapter = local && String(local.chapter) === String(chapter)
    const pos = parsePosition(p.position)
    const entry = {
      slug: p.slug,
      chapter: String(chapter),
      title: local?.title || p.title || null,
      cover_url: local?.cover_url || p.cover_url || null,
      timestamp: at || Date.now(),
    }
    if (pos.chapter === chapter && validParagraph(pos.paragraph)) entry.paragraph = pos.paragraph
    else if (sameChapter && validParagraph(local.paragraph)) {
      entry.paragraph = local.paragraph
      if (Number.isFinite(local.paragraph_at)) entry.paragraph_at = local.paragraph_at
    }
    if (sameChapter && local.ban) entry.ban = local.ban
    map.set(p.slug, entry)
    changed.push(entry)
  }
  const list = [...map.values()]
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
    .slice(0, limit)
  return { list, changed, removed }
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

/** Đánh dấu các khoảng là "server đã có" (sau PUT thành công / sau khi kéo về). */
export function notePushed(storage, identity, slug, ranges, { at } = {}) {
  const map = readPushedMap(storage, identity)
  const cur = map[slug] || {}
  const merged = unionRanges(parseRanges(cur.r || '') || [], typeof ranges === 'string' ? (parseRanges(ranges) || []) : ranges)
  map[slug] = { r: formatRanges(merged), at: at ?? cur.at ?? 0 }
  writePushedMap(storage, identity, map)
}

// ── Áp gói đồng bộ vào storage ─────────────────────────────────────────────
/**
 * Áp kết quả GET /user/history/sync (hoặc danh sách /user/history) vào storage.
 * cookies (tuỳ chọn): { remove(name) } — bỏ cookie last_read_* của truyện bị ẩn.
 * → { changedSlugs: string[], removedSlugs: string[], readSlugs: string[] }
 */
export function applySyncPayload(storage, payload, { identity, cookies } = {}) {
  const progress = Array.isArray(payload?.progress) ? payload.progress : []
  const localList = sJson(storage, KEYS.history, [])
  const { list, changed, removed } = mergeServerProgress(Array.isArray(localList) ? localList : [], progress)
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
  const readSlugs = []
  for (const rc of Array.isArray(payload?.read_chapters) ? payload.read_chapters : []) {
    if (!rc || typeof rc.slug !== 'string' || !rc.slug) continue
    const parsed = parseRanges(rc.ranges || '')
    if (!parsed || !parsed.length) continue
    const next = unionLocalIds(readLocalIds(storage, rc.slug), parsed)
    if (next) { sSet(storage, `${KEYS.readSetPrefix}${rc.slug}`, JSON.stringify(next)); readSlugs.push(rc.slug) }
    if (identity) notePushed(storage, identity, rc.slug, parsed)
  }
  return { changedSlugs: changed.map(e => e.slug), removedSlugs: removed, readSlugs }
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
  const exact = new Set([KEYS.history, KEYS.lastNovel])
  if (identity) {
    exact.add(syncAtKey(identity))
    exact.add(pushedKey(identity))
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

  async function pull({ force = false, minIntervalMs = SYNC_INTERVAL_MS } = {}) {
    if (!loggedIn()) return { skipped: 'guest' }
    if (pulling) return pulling
    const identity = deps.getIdentity()
    const key = syncAtKey(identity)
    const state = sJson(deps.storage, key, null)
    if (!force && !shouldPull(state, now(), minIntervalMs)) return { skipped: 'fresh' }
    pulling = (async () => {
      const payload = await deps.fetchSync(state?.server_time || null)
      // Đăng xuất / đổi tài khoản trong lúc chờ → bỏ kết quả.
      if (!loggedIn() || deps.getIdentity() !== identity) return { skipped: 'identity-changed' }
      const info = applySyncPayload(deps.storage, payload || {}, { identity, cookies: deps.cookies })
      if (payload?.server_time) sSet(deps.storage, key, JSON.stringify({ server_time: payload.server_time, at: now() }))
      if (info.changedSlugs.length || info.removedSlugs.length || info.readSlugs.length) {
        try { deps.onApplied?.(info) } catch { /* bỏ qua */ }
      }
      return info
    })()
    try {
      return await pulling
    } finally {
      pulling = null
    }
  }

  /** Ghi chương đã đọc vào máy (ban → khoá riêng, không đẩy). Trả true nếu mới. */
  function markRead(slug, chapterId, { ban = null } = {}) {
    if (!slug || chapterId === null || chapterId === undefined || chapterId === '') return false
    const key = ban ? `${KEYS.readBanPrefix}${ban}:${slug}` : `${KEYS.readSetPrefix}${slug}`
    const list = sJson(deps.storage, key, [])
    const arr = Array.isArray(list) ? list.map(String) : []
    const id = String(chapterId)
    if (arr.includes(id)) return false
    arr.push(id)
    return sSet(deps.storage, key, JSON.stringify(arr))
  }

  /** Khoảng chưa đẩy của 1 truyện (theo danh tính hiện tại). */
  function pendingFor(slug) {
    const identity = deps.getIdentity()
    const entry = readPushedMap(deps.storage, identity)[slug] || {}
    return computePending(readLocalIds(deps.storage, slug), entry.r || '')
  }

  async function flush(slug, { force = false } = {}) {
    if (!slug) return { skipped: 'no-slug' }
    if (!loggedIn()) return { skipped: 'guest' }
    if (pushDisabled) return { skipped: 'disabled' }
    if (inFlight.has(slug)) return { skipped: 'in-flight' }
    const identity = deps.getIdentity()
    const map = readPushedMap(deps.storage, identity)
    const entry = map[slug] || { r: '', at: 0 }
    const pending = computePending(readLocalIds(deps.storage, slug), entry.r || '')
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

  /** Các truyện có chương chưa đẩy (theo thứ tự lịch sử đọc mới nhất trước). */
  function pendingSlugs() {
    if (!loggedIn()) return []
    const order = []
    const seen = new Set()
    const hist = sJson(deps.storage, KEYS.history, [])
    for (const e of Array.isArray(hist) ? hist : []) {
      if (e?.slug && !seen.has(e.slug)) { seen.add(e.slug); order.push(e.slug) }
    }
    for (const k of storageKeys(deps.storage)) {
      if (k.startsWith(KEYS.readSetPrefix)) {
        const slug = k.slice(KEYS.readSetPrefix.length)
        if (slug && !seen.has(slug)) { seen.add(slug); order.push(slug) }
      }
    }
    return order.filter(slug => pendingFor(slug).length > 0)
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

  return {
    pull,
    markRead,
    flush,
    flushAll,
    pendingFor,
    pendingSlugs,
    isPushDisabled: () => pushDisabled,
  }
}
