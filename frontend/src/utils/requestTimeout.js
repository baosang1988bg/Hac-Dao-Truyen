/**
 * requestTimeout.js — Quy chuẩn timeout dùng chung cho mọi request mạng ở frontend
 * (đọc chương, chi tiết truyện, catalog snapshot, EPUB, tài khoản, quản trị...).
 *
 * File thuần JS (KHÔNG import axios/React) để test trực tiếp bằng `node --test`.
 */

/** Timeout mặc định cho các API thường (đọc chương, mục lục, tìm kiếm, auth, admin...). */
export const API_TIMEOUT_MS = 15_000

/** Catalog snapshot R2 (~5–6 MB JSON) cần dư dả hơn cho mạng di động chậm. */
export const CATALOG_TIMEOUT_MS = 30_000

/** Mỗi lát HTTP Range của EPUB (64 KB – vài trăm KB) khi stream từng chương. */
export const EPUB_RANGE_TIMEOUT_MS = 20_000

/** Tải nguyên file EPUB (10–30 MB) cho chế độ fallback epub.js hoặc lưu offline. */
export const EPUB_DOWNLOAD_TIMEOUT_MS = 60_000

/** Request nền / nhanh (sync lịch sử, version.json, logout...). */
export const QUICK_TIMEOUT_MS = 8_000

/** Thời gian chờ tối đa giữa các chunk log của công cụ admin streaming. */
export const ADMIN_TOOL_IDLE_TIMEOUT_MS = 120_000

export const DEFAULT_TIMEOUT_MESSAGE = 'Tải quá lâu (hết thời gian chờ). Kiểm tra kết nối mạng rồi bấm Thử lại.'

/** Tạo Error chuẩn cho trường hợp hết thời gian chờ (tương thích mã lỗi axios). */
export function createTimeoutError(timeoutMs = API_TIMEOUT_MS, message = DEFAULT_TIMEOUT_MESSAGE) {
  const err = new Error(message)
  err.name = 'TimeoutError'
  err.code = 'ECONNABORTED'
  err.isTimeout = true
  err.timeoutMs = timeoutMs
  return err
}

/** Nhận diện mọi loại lỗi timeout (axios ECONNABORTED/ETIMEDOUT, AbortSignal.timeout, fetchWithTimeout). */
export function isTimeoutError(err) {
  if (!err || typeof err !== 'object') return false
  if (err.isTimeout === true) return true
  if (err.name === 'TimeoutError') return true
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') return true
  const msg = typeof err.message === 'string' ? err.message : ''
  return /timeout of \d+ms exceeded|timed out|quá thời gian chờ/i.test(msg)
}

/** Chuyển lỗi mạng thành thông báo tiếng Việt rõ ràng cho người đọc. */
export function formatNetworkError(err, fallback = 'Lỗi kết nối. Vui lòng thử lại.', { timeoutMessage } = {}) {
  if (isTimeoutError(err)) return timeoutMessage || DEFAULT_TIMEOUT_MESSAGE
  if (err?.response?.status === 429) {
    return 'Bạn thao tác hơi nhanh — chờ vài giây rồi thử lại nhé.'
  }
  return fallback
}

/**
 * Tạo AbortSignal kết hợp giữa timer timeout và parentSignal (vd unmount).
 * Không phụ thuộc AbortSignal.any() để chạy ổn định cả Safari cũ.
 */
export function createTimeoutSignal(timeoutMs, parentSignal) {
  const controller = new AbortController()
  let timedOut = false
  let timer = null

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason)
  }

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason)
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const ms = Number(timeoutMs)
  if (Number.isFinite(ms) && ms > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(createTimeoutError(ms))
    }, ms)
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup,
  }
}

/**
 * Gọi fetch() kèm timeout bắt buộc. Hỗ trợ truyền sẵn `options.signal` từ caller.
 * Nếu hết giờ (chứ không phải caller hủy), ném TimeoutError chuẩn (`isTimeout: true`).
 */
export async function fetchWithTimeout(
  url,
  options = {},
  { timeoutMs = API_TIMEOUT_MS, fetchFn = globalThis.fetch, message } = {},
) {
  const { signal, isTimedOut, cleanup } = createTimeoutSignal(timeoutMs, options.signal)
  try {
    return await fetchFn(url, { ...options, signal })
  } catch (err) {
    if (isTimedOut()) {
      throw createTimeoutError(timeoutMs, message)
    }
    throw err
  } finally {
    cleanup()
  }
}

/**
 * Giới hạn thời gian chờ cho bất kỳ Promise nào không hỗ trợ AbortSignal
 * (vd render/navigation của epub.js hoặc reader.read() trên ReadableStream).
 */
export function withPromiseTimeout(promise, timeoutMs, message = DEFAULT_TIMEOUT_MESSAGE) {
  const ms = Number(timeoutMs)
  if (!Number.isFinite(ms) || ms <= 0) return promise
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(createTimeoutError(ms, message)), ms)
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}
