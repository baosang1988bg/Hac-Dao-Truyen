/**
 * frontend/src/utils/pwaInstall.js
 * Bắt sự kiện `beforeinstallprompt` sớm ở cấp module và tính điều kiện hiển thị
 * banner mời cài PWA thông minh (chỉ sau khi độc giả hoàn thành >= 3 chương, 0 D1 reads).
 */
import { getAllHistory, getReadChapters } from './readingHistory.js'

export const PWA_MIN_CHAPTERS = 3
export const PWA_DISMISS_KEY = 'hd_pwa_install_dismissed_at'
export const PWA_DISMISS_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000
const COMPLETED_COUNT_KEY = 'hd_chapters_completed'

let deferredPrompt = null
let listenerInstalled = false
const subscribers = new Set()

function notify() {
  for (const fn of subscribers) {
    try { fn(deferredPrompt) } catch { /* ignore */ }
  }
}

/** Gọi 1 lần ở main.jsx để không bỏ lỡ `beforeinstallprompt` ngay lúc trang tải xong. */
export function initPwaInstallListener() {
  if (listenerInstalled || typeof window === 'undefined') return
  listenerInstalled = true
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferredPrompt = e
    notify()
  })
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    notify()
  })
}

export function getDeferredInstallPrompt() {
  return deferredPrompt
}

export function subscribeInstallPrompt(fn) {
  subscribers.add(fn)
  return () => subscribers.delete(fn)
}

export async function triggerNativeInstall() {
  if (!deferredPrompt) return 'unavailable'
  const promptEvent = deferredPrompt
  deferredPrompt = null
  notify()
  try {
    await promptEvent.prompt()
    const choice = await promptEvent.userChoice
    return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed'
  } catch {
    return 'dismissed'
  }
}

export function isStandaloneDisplay(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false
  if (win.navigator?.standalone === true) return true
  try {
    return Boolean(win.matchMedia?.('(display-mode: standalone)')?.matches)
  } catch {
    return false
  }
}

export function isIosSafari(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  const s = String(ua || '')
  const isIos = /iPad|iPhone|iPod/i.test(s)
  const isWebKit = /WebKit/i.test(s)
  const isOtherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(s)
  return isIos && isWebKit && !isOtherBrowser
}

/** Ước lượng tổng số chương người đọc đã đọc từ cả hd_chapters_completed lẫn readingHistory. */
export function getCompletedChaptersEstimate(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  let completed = 0
  try {
    if (storage) {
      completed = Math.max(0, parseInt(storage.getItem(COMPLETED_COUNT_KEY) || '0', 10) || 0)
    }
  } catch { /* ignore */ }
  try {
    const history = getAllHistory()
    let readTotal = 0
    for (const item of history) {
      if (item?.slug) readTotal += getReadChapters(item.slug).size
    }
    return Math.max(completed, readTotal)
  } catch {
    return completed
  }
}

export function readPwaDismissedAt(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    return Number(storage?.getItem(PWA_DISMISS_KEY) || 0) || 0
  } catch {
    return 0
  }
}

export function dismissPwaPrompt(now = Date.now(), storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    storage?.setItem(PWA_DISMISS_KEY, String(now))
  } catch { /* ignore */ }
}

/**
 * Quyết định loại banner mời cài PWA:
 * - 'native': Chrome/Edge/Android có deferredPrompt
 * - 'ios': iOS Safari (hướng dẫn Chia sẻ → Thêm vào MH chính)
 * - null: chưa đủ >= 3 chương, đã cài standalone, hoặc đang trong cooldown 14 ngày
 */
export function shouldShowPwaPrompt({
  completedChapters,
  isStandalone,
  hasDeferredPrompt,
  isIos,
  dismissedAt = 0,
  now = Date.now(),
}) {
  if (isStandalone) return null
  if ((Number(completedChapters) || 0) < PWA_MIN_CHAPTERS) return null
  if (dismissedAt > 0 && now - dismissedAt < PWA_DISMISS_COOLDOWN_MS) return null
  if (hasDeferredPrompt) return 'native'
  if (isIos) return 'ios'
  return null
}
