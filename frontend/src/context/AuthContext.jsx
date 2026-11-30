import PropTypes from 'prop-types'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import userApi, {
  AUTH_CHANGE_EVENT, clearUserSession, getUserInfo, isLoggedIn,
} from '../userApi'
import { AuthContext } from './useAuth'
import { createLoginGate } from '../utils/loginGate'
import { runAuthMerge } from '../utils/authMerge'
import { fetchMe, logoutServer, logoutAllSessions, revokeSession } from '../utils/authApi'
import { getAllHistory, getReadParagraph, getReadChapters, READ_SET_PREFIX } from '../utils/readingHistory'
import {
  startHistorySync, flushAllReadChapters, clearReadingDataForLogout, markRangesPushed,
  readOwnerDecisionNeeded, applyReadOwnerChoice,
} from '../utils/historySyncClient'
import { startPrefsSync } from '../utils/prefsSyncClient'
import { trackEvent } from '../utils/analytics'
import { runWhenIdle } from '../utils/idle'
import { lazyWithReload } from '../utils/lazyWithReload'

// Hộp đăng nhập chỉ tải khi cần (đa số khách không mở) — giữ bundle trang chủ nhẹ.
const LoginDialog = lazyWithReload(() => import('../components/LoginDialog'))
const LogoutDialog = lazyWithReload(() => import('../components/LogoutDialog'))
const ReadOwnerDialog = lazyWithReload(() => import('../components/ReadOwnerDialog'))

function readUser() {
  return isLoggedIn() ? getUserInfo() : null
}

// Chống chạy gộp 2 lần song song cho cùng user (StrictMode gọi effect 2 lần,
// hoặc đăng nhập liên tiếp) — cờ authMerged chỉ được đặt khi chạy xong.
const mergeInFlight = new Set()

// Truyện có chương đã đọc ở máy: theo thứ tự lịch sử (mới nhất trước), rồi các
// khoá read_chapters_<slug> còn lại (truyện đã rơi khỏi 50 mục lịch sử).
function localReadChapterEntries() {
  const slugs = []
  const seen = new Set()
  for (const h of getAllHistory()) {
    if (h.slug && !seen.has(h.slug)) { seen.add(h.slug); slugs.push(h.slug) }
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(READ_SET_PREFIX)) {
        const slug = k.slice(READ_SET_PREFIX.length)
        if (slug && !seen.has(slug)) { seen.add(slug); slugs.push(slug) }
      }
    }
  } catch { /* storage bị chặn */ }
  return slugs.map(slug => ({ slug, ids: [...getReadChapters(slug)] }))
}

function mergeLocalHistory(userId) {
  if (userId == null || mergeInFlight.has(userId)) return Promise.resolve()
  mergeInFlight.add(userId)
  return runAuthMerge(userId, {
    storage: window.localStorage,
    getLocalHistory: () => getAllHistory().slice(0, 50).map(h => ({
      ...h,
      paragraph: getReadParagraph(h.slug, h.chapter),
    })),
    fetchProgress: () => userApi.get('/user/progress').then(res => res.data),
    putProgress: (slug, body) => userApi.put(`/user/progress/${encodeURIComponent(slug)}`, body),
    // Lần đầu đăng nhập trên máy: đẩy cả dấu ✓ chương đã đọc (≤ 50 truyện).
    getLocalReadChapters: localReadChapterEntries,
    putReadChapters: (slug, add) => userApi.put(`/user/read-chapters/${encodeURIComponent(slug)}`, { add })
      .then(res => res.data),
    onReadChaptersPushed: (slug, add, res) => {
      markRangesPushed(slug, add)
      if (res?.ranges) markRangesPushed(slug, res.ranges)
    },
  })
    .catch(() => { /* lỗi mạng khi lấy tiến độ — chưa đặt cờ, lần sau thử lại */ })
    .finally(() => mergeInFlight.delete(userId))
}

// Chờ tối đa ms rồi đi tiếp (đẩy nốt chương đã đọc trước khi đăng xuất không được làm treo nút).
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms))])
}

/**
 * AuthProvider — trạng thái đăng nhập dùng chung cho toàn app (header, bình
 * luận, theo dõi, góp ý name, yêu cầu truyện, trang Tài khoản).
 * - Nguồn sự thật vẫn là localStorage (userToken/userInfo, xem userApi.js):
 *   nghe AUTH_CHANGE_EVENT (cùng tab) + `storage` (tab khác) để đồng bộ.
 * - requireLogin(reason): đã đăng nhập → resolve ngay; chưa → mở LoginDialog,
 *   đăng nhập xong resolve(user) để nơi gọi chạy tiếp thao tác đang dở; đóng
 *   hộp → reject (code LOGIN_CANCELLED, xem utils/loginGate.js).
 * - Sau khi có user (đăng nhập mới hoặc phiên cũ): kéo prefs đọc + gộp lịch sử
 *   đọc local lên tài khoản đúng 1 lần / máy (utils/authMerge.js), rồi đồng bộ
 *   lịch sử đọc 2 chiều (utils/historySyncClient.js).
 * - requestLogout({ scope }): mở LogoutDialog hỏi "Giữ lịch sử đọc trên máy này"
 *   (mặc định KHÔNG giữ → xoá dữ liệu đọc ở máy). Phiên bị thu hồi từ máy khác
 *   (401) chỉ xoá phiên, KHÔNG xoá lịch sử — chỉ xoá khi người dùng chủ động.
 * - Máy dùng chung: đăng nhập trên máy còn lịch sử đọc của TÀI KHOẢN KHÁC
 *   (hd:readOwner) → hỏi ReadOwnerDialog "Xoá / Gộp" (mặc định Xoá) TRƯỚC
 *   authMerge; đóng hộp = để sau (không gộp, không đồng bộ lịch sử phiên này).
 */
export default function AuthProvider({ children }) {
  const [user, setUser] = useState(readUser)
  const [dialog, setDialog] = useState({ open: false, reason: null })
  const [logoutReq, setLogoutReq] = useState(null) // { scope, sessionId, resolve } | null
  const [ownerReq, setOwnerReq] = useState(null) // { userId, resolve } | null — hộp Xoá/Gộp lịch sử tài khoản khác
  const gateRef = useRef(null)
  if (!gateRef.current) gateRef.current = createLoginGate(setDialog)

  // Đọc lại phiên từ localStorage; giữ nguyên object nếu nội dung không đổi
  // (tránh render lại cả cây khi sự kiện bắn mà dữ liệu y hệt).
  const syncFromStorage = useCallback(() => {
    const next = readUser()
    setUser(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
    return next
  }, [])

  useEffect(() => {
    const onStorage = (e) => {
      // e.key === null: tab khác gọi localStorage.clear()
      if (e.key === null || e.key === 'userToken' || e.key === 'userInfo') syncFromStorage()
    }
    window.addEventListener(AUTH_CHANGE_EVENT, syncFromStorage)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(AUTH_CHANGE_EVENT, syncFromStorage)
      window.removeEventListener('storage', onStorage)
    }
  }, [syncFromStorage])

  // Đăng nhập ở TAB KHÁC trong lúc hộp đăng nhập tab này đang mở → coi như xong.
  useEffect(() => {
    if (user && gateRef.current.pendingCount() > 0) gateRef.current.resolveAll(user)
  }, [user])

  const refreshMe = useCallback(async () => {
    if (!isLoggedIn()) return null
    try {
      await fetchMe()
    } catch { /* 401 → interceptor đã xoá phiên; lỗi mạng → giữ thông tin cũ */ }
    return syncFromStorage()
  }, [syncFromStorage])

  // Có user (mới đăng nhập hoặc phiên cũ từ lần trước) → việc nền khi rảnh.
  const userId = user?.id ?? null
  const needsMe = Boolean(user) && !Object.prototype.hasOwnProperty.call(user, 'has_password')
  // Máy còn dữ liệu đọc của tài khoản khác → hỏi trước. → Promise<boolean>
  // (true = được phép gộp + đồng bộ; false = người dùng để sau).
  const ensureReadOwner = useCallback((uid) => {
    if (!readOwnerDecisionNeeded(uid)) return Promise.resolve(true)
    return new Promise(resolve => {
      setOwnerReq(prev => {
        prev?.resolve(false)
        return { userId: uid, resolve }
      })
    })
  }, [])

  // Đăng xuất / đổi tài khoản khi hộp Xoá/Gộp đang mở → đóng hộp, coi như để sau.
  useEffect(() => {
    setOwnerReq(prev => {
      if (prev && prev.userId !== userId) { prev.resolve(false); return null }
      return prev
    })
  }, [userId])

  useEffect(() => {
    if (userId == null) return undefined
    return runWhenIdle(() => {
      startPrefsSync()
      // Hỏi chủ dữ liệu (máy dùng chung) → gộp lần đầu (đẩy local lên) XONG mới kéo
      // về — tránh kéo bản cũ đè bản local mới hơn.
      ensureReadOwner(userId)
        .then(ok => (ok ? mergeLocalHistory(userId).then(() => startHistorySync()) : null))
        .catch(() => {})
      // Phiên đăng nhập từ bản cũ chưa có avatar/has_password → hỏi /user/me 1 lần.
      if (needsMe) refreshMe()
    }, { timeout: 4000 })
  }, [userId, needsMe, refreshMe, ensureReadOwner])

  const completeLogin = useCallback((loggedInUser) => {
    const current = syncFromStorage() || loggedInUser || null
    if (current) gateRef.current.resolveAll(current)
  }, [syncFromStorage])

  const requireLogin = useCallback((reason, { feature } = {}) => {
    const current = readUser()
    if (current) return Promise.resolve(current)
    // Phễu "muốn làm X nhưng chưa có tài khoản" → đo tỉ lệ đăng nhập.
    if (feature) trackEvent('login_prompt', { feature })
    return gateRef.current.request(reason || null)
  }, [])

  const openLogin = useCallback((reason) => {
    requireLogin(reason).catch(() => { /* người dùng đóng hộp */ })
  }, [requireLogin])

  const cancelLogin = useCallback(() => { gateRef.current.rejectAll() }, [])

  const endLocalSession = useCallback(() => {
    clearUserSession()
    syncFromStorage()
  }, [syncFromStorage])

  const logout = useCallback(async () => {
    await logoutServer()
    trackEvent('logout') // gửi TRƯỚC khi xoá user_id → event còn gắn đúng người
    endLocalSession()
  }, [endLocalSession])

  // Hộp xác nhận đăng xuất. scope: 'this' (máy này) | 'all' (mọi thiết bị) |
  // 'session' (thu hồi phiên hiện tại từ danh sách thiết bị, cần sessionId).
  // → Promise<boolean>: true = đã đăng xuất, false = huỷ.
  const requestLogout = useCallback(({ scope = 'this', sessionId = null } = {}) => new Promise(resolve => {
    setLogoutReq(prev => {
      prev?.resolve(false)
      return { scope, sessionId, resolve }
    })
  }), [])

  const performLogout = useCallback(async (req, keepHistory) => {
    // Đẩy nốt dấu ✓ chưa gửi khi còn token (tối đa 3 giây).
    await withTimeout(flushAllReadChapters({ force: true }), 3000)
    if (req.scope === 'all') {
      await logoutAllSessions() // lỗi → LogoutDialog báo, không xoá gì
      trackEvent('logout_all')
    } else if (req.scope === 'session' && req.sessionId != null) {
      await revokeSession(req.sessionId)
      trackEvent('session_revoke', { current: true })
    } else {
      await logoutServer()
      trackEvent('logout')
    }
    if (!keepHistory) clearReadingDataForLogout() // trước endLocalSession: cần danh tính user:<id>
    endLocalSession()
  }, [endLocalSession])

  const value = useMemo(() => ({
    user, requireLogin, openLogin, completeLogin, refreshMe, logout, endLocalSession, requestLogout,
  }), [user, requireLogin, openLogin, completeLogin, refreshMe, logout, endLocalSession, requestLogout])

  return (
    <AuthContext.Provider value={value}>
      {children}
      {dialog.open && (
        <Suspense fallback={null}>
          <LoginDialog reason={dialog.reason} onClose={cancelLogin} onSuccess={completeLogin} />
        </Suspense>
      )}
      {ownerReq && (
        <Suspense fallback={null}>
          <ReadOwnerDialog
            onChoose={(choice) => {
              if (choice === 'clear' || choice === 'merge') applyReadOwnerChoice(ownerReq.userId, choice)
              trackEvent('read_owner_choice', { choice })
              ownerReq.resolve(choice === 'clear' || choice === 'merge')
              setOwnerReq(null)
            }}
          />
        </Suspense>
      )}
      {logoutReq && (
        <Suspense fallback={null}>
          <LogoutDialog
            scope={logoutReq.scope}
            onCancel={() => { logoutReq.resolve(false); setLogoutReq(null) }}
            onConfirm={async (keep) => {
              await performLogout(logoutReq, keep)
              logoutReq.resolve(true)
              setLogoutReq(null)
            }}
          />
        </Suspense>
      )}
    </AuthContext.Provider>
  )
}
AuthProvider.propTypes = {
  children: PropTypes.node,
}
