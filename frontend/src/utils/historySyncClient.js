/**
 * historySyncClient.js — nối createHistorySync (utils/historySync.js, thuần) với
 * localStorage + API Worker thật. Chưa đăng nhập → kéo/đẩy là no-op; dấu ✓ vẫn
 * ghi local như khách.
 *
 * API (src/index.js): userHistoryList, userHistorySync, userReadChaptersGet/Put,
 * userHistoryFinish, userHistoryRemove.
 */
import userApi, { isLoggedIn, getIdentityNamespace, getUserInfo } from '../userApi'
import {
  createHistorySync, clearAccountLocalData, applySyncPayload, notePushed, recentCacheKey, PUSH_INTERVAL_MS,
  needsOwnerDecision, resolveOwnerDecision, claimReadOwner, purgeSlugLocalData,
} from './historySync.js'
import { parseRanges } from './chapterRanges.js'
import { normalizeEditionCode } from './chapters.js'
import { expireCookie, listHistoryCookieNames } from './readingHistory.js'
import { QUICK_TIMEOUT_MS, fetchWithTimeout } from './requestTimeout.js'

/** Sự kiện cửa sổ bắn khi lịch sử/chương đã đọc ở máy vừa được cập nhật từ server. */
export const HISTORY_SYNC_EVENT = 'hd:history-sync'

function emit(detail) {
  try { window.dispatchEvent(new CustomEvent(HISTORY_SYNC_EVENT, { detail })) } catch { /* môi trường không có window */ }
}

const cookies = {
  list: () => listHistoryCookieNames(),
  remove: (name) => expireCookie(name),
  removeIfEquals: (name, value) => {
    const m = String(document.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`))
    if (m && decodeURIComponent(m.slice(name.length + 1)) === value) expireCookie(name)
  },
}

// PUT bằng fetch keepalive: gửi được cả lúc pagehide/đóng tab (axios không hỗ trợ
// keepalive). 401 ở đây KHÔNG xoá phiên (khác interceptor userApi) — chỉ bỏ lượt.
async function putReadChapters(slug, add) {
  const token = localStorage.getItem('userToken')
  if (!token) throw Object.assign(new Error('guest'), { status: 401 })
  const res = await fetchWithTimeout(
    `/api/user/read-chapters/${encodeURIComponent(slug)}`,
    {
      method: 'PUT',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ add }),
    },
    { timeoutMs: QUICK_TIMEOUT_MS },
  )
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, response: { status: res.status } })
  return res.json().catch(() => ({}))
}

const historySync = createHistorySync({
  storage: typeof localStorage !== 'undefined' ? localStorage : null,
  cookies,
  getIdentity: getIdentityNamespace,
  isLoggedIn,
  fetchSync: (since) => userApi.get('/user/history/sync', { params: since ? { since } : {} }).then(r => r.data),
  putReadChapters,
  onApplied: emit,
})

/** Kéo thay đổi từ server (mặc định ≤ 1 lần / 10 phút). Không ném lỗi. */
export function pullHistory(opts) {
  return historySync.pull(opts).catch(() => ({ error: true }))
}

/**
 * Ghi chương đã đọc (Reader gọi khi đọc thật / chạm cuối chương). Bản dịch phụ
 * → khoá riêng, không đồng bộ. Trả true nếu vừa đánh dấu mới.
 */
export function markChapterReadSynced(slug, chapterId, ban = null) {
  return historySync.markRead(slug, chapterId, { ban: normalizeEditionCode(ban) })
}

/** Đẩy chương đã đọc của 1 truyện (tôn trọng nhịp 1 lần / 2 phút). Không ném lỗi. */
export function flushReadChapters(slug, opts) {
  return historySync.flush(slug, opts).catch(() => ({ error: true }))
}

/** Đẩy mọi truyện còn chương chưa đẩy (tối đa 10 truyện / lượt). Không ném lỗi. */
export function flushAllReadChapters(opts) {
  return historySync.flushAll(opts).catch(() => [])
}

/** pagehide / tab ẩn: ≤ 5 PUT keepalive song song (tổng < 60 KB), không chờ. */
export function flushReadChaptersBurst(opts) {
  return historySync.flushBurst(opts).catch(() => [])
}

/** Khoảng chương chưa đẩy (dùng cho authMerge lần đầu đăng nhập). */
export const pendingReadRanges = (slug) => historySync.pendingFor(slug)

/** Ghi nhận server đã có các khoảng này (sau authMerge / GET read-chapters). */
export function markRangesPushed(slug, ranges) {
  if (!isLoggedIn()) return
  notePushed(localStorage, getIdentityNamespace(), slug, ranges, { at: Date.now() - PUSH_INTERVAL_MS })
}

let listenersInstalled = false
/**
 * Gọi sau khi có user (AuthContext): kéo nếu đến hạn, đẩy phần còn chờ, và cài
 * (1 lần) bộ nghe tab hiện lại → kéo (≥ 10 phút), tab ẩn/pagehide → đẩy.
 */
export async function startHistorySync() {
  if (!listenersInstalled && typeof document !== 'undefined') {
    listenersInstalled = true
    document.addEventListener('visibilitychange', () => {
      if (!isLoggedIn()) return
      // Tab ẩn có thể bị huỷ bất cứ lúc nào (điện thoại) → bắn song song, không tuần tự.
      if (document.visibilityState === 'hidden') flushReadChaptersBurst()
      else pullHistory()
    })
    window.addEventListener('pagehide', () => { if (isLoggedIn()) flushReadChaptersBurst({ force: true }) })
  }
  await pullHistory()
  await flushAllReadChapters()
}

// ── Chủ dữ liệu đọc trên máy dùng chung ───────────────────────────────────
/**
 * Đăng nhập userId trên máy còn lịch sử đọc của TÀI KHOẢN KHÁC (hd:readOwner) →
 * true: AuthContext phải hỏi "Xoá / Gộp" TRƯỚC authMerge. false → đã nhận chủ
 * (nếu máy trống hoặc dữ liệu là của khách / của chính user này).
 */
export function readOwnerDecisionNeeded(userId) {
  if (userId == null) return false
  const identity = `user:${userId}`
  try {
    if (needsOwnerDecision(localStorage, identity)) return true
    claimReadOwner(localStorage, identity)
  } catch { /* storage bị chặn → không có gì để gộp */ }
  return false
}

/** Áp lựa chọn 'clear' | 'merge' cho dữ liệu đọc của tài khoản khác. */
export function applyReadOwnerChoice(userId, choice) {
  try {
    resolveOwnerDecision(localStorage, { identity: `user:${userId}`, userId, choice, cookies })
  } catch { /* bỏ qua */ }
  if (choice === 'clear') emit({ changedSlugs: [], removedSlugs: [], readSlugs: [], cleared: true })
}

/**
 * Đăng xuất KHÔNG giữ lịch sử: xoá dữ liệu đọc ở máy. PHẢI gọi TRƯỚC khi xoá
 * phiên (cần danh tính 'user:<id>' để xoá hàng đợi tiến độ + mốc đồng bộ).
 */
export function clearReadingDataForLogout() {
  const info = getUserInfo()
  try {
    clearAccountLocalData(localStorage, { identity: getIdentityNamespace(), userId: info?.id, cookies })
  } catch { /* storage bị chặn */ }
  emit({ changedSlugs: [], removedSlugs: [], readSlugs: [], cleared: true })
}

// ── API lịch sử đọc ────────────────────────────────────────────────────────
/** GET /user/history → { items, next_before, unavailable }. Ném lỗi mạng/401. */
export async function fetchHistory({ status = 'all', limit = 24, before = null } = {}) {
  const params = { status, limit }
  if (before) params.before = before
  const { data } = await userApi.get('/user/history', { params })
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    next_before: data?.next_before || null,
    unavailable: Boolean(data?.unavailable),
  }
}

/**
 * Áp danh sách lịch sử server vào lịch sử local (để "Đọc tiếp" đúng đoạn +
 * Tủ truyện thấy truyện đọc ở máy khác). Chỉ ghi khi server MỚI HƠN.
 */
export function applyHistoryItemsLocally(items) {
  if (!isLoggedIn() || !Array.isArray(items) || !items.length) return
  try {
    const info = applySyncPayload(localStorage, { progress: items }, { identity: getIdentityNamespace(), cookies })
    if (info.changedSlugs.length || info.removedSlugs.length) emit(info)
  } catch { /* bỏ qua */ }
}

/** Cache "Truyện vừa đọc" từ server (hiện tức thì lần mở sau). */
export function readRecentCache() {
  if (!isLoggedIn()) return null
  try {
    const v = JSON.parse(localStorage.getItem(recentCacheKey(getIdentityNamespace())) || 'null')
    return Array.isArray(v) ? v : null
  } catch { return null }
}
export function writeRecentCache(items) {
  if (!isLoggedIn()) return
  try { localStorage.setItem(recentCacheKey(getIdentityNamespace()), JSON.stringify(items || [])) } catch { /* bỏ qua */ }
}

/** POST /user/history/:slug/finish. Ném lỗi. */
export async function setHistoryFinished(slug, finished) {
  const { data } = await userApi.post(`/user/history/${encodeURIComponent(slug)}/finish`, { finished: Boolean(finished) })
  return data
}

/** DELETE /user/history/:slug (ẩn; purge = xoá hẳn). Ném lỗi. */
export async function removeHistoryOnServer(slug, { purge = false } = {}) {
  const { data } = await userApi.delete(`/user/history/${encodeURIComponent(slug)}`, { params: purge ? { purge: 1 } : {} })
  return data
}

/**
 * "Xoá hẳn khỏi tài khoản": DELETE ?purge=1 (server để lại bia mộ cho máy khác)
 * rồi xoá sạch dữ liệu đọc truyện này ở máy (✓, vị trí, đã đẩy/bẩn). Ném lỗi.
 */
export async function purgeHistoryEverywhere(slug) {
  const data = await removeHistoryOnServer(slug, { purge: true })
  try {
    purgeSlugLocalData(localStorage, slug, { identity: getIdentityNamespace(), cookies })
  } catch { /* bỏ qua */ }
  emit({ changedSlugs: [], removedSlugs: [slug], readSlugs: [], purgedSlugs: [slug] })
  return data
}

/**
 * GET /user/read-chapters/:slug → hợp vào máy + đánh dấu "đã đẩy".
 * Trả mảng khoảng (rỗng nếu chưa đăng nhập / lỗi / chưa migration).
 */
export async function fetchReadChaptersFromServer(slug) {
  if (!isLoggedIn() || !slug) return []
  try {
    const { data } = await userApi.get(`/user/read-chapters/${encodeURIComponent(slug)}`)
    const parsed = parseRanges(data?.ranges || '') || []
    if (parsed.length) {
      applySyncPayload(localStorage, { read_chapters: [{ slug, ranges: data.ranges }] }, { identity: getIdentityNamespace() })
    }
    return parsed
  } catch {
    return []
  }
}
