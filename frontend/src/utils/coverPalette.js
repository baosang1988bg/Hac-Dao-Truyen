/**
 * coverPalette.js — Trích xuất màu bìa cứng (--book-board, --book-board-edge,
 * --book-board-dim) từ ảnh bìa truyện để tô viền sách trong chế độ Lật trang 2 cột
 * (học từ LaziBook lb.board.v1).
 *
 * - Phần thuần (deriveBoardPalette, rgbToHex, rgbToHsl, hslToRgb) test bằng node --test.
 * - Khi ảnh bìa bị chặn CORS hoặc tải lỗi → trả về DEFAULT_BOARD_PALETTE (vàng cổ điển).
 */

const CACHE_KEY = 'hd:board:v1'
const MAX_CACHE_ENTRIES = 60

export const DEFAULT_BOARD_PALETTE = {
  board: '#9e7f3a',
  edge: '#685223',
  dim: '#7a612b',
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

export function rgbToHex(r, g, b) {
  const toHex = n => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

export function rgbToHsl(r, g, b) {
  const rn = clamp(r, 0, 255) / 255
  const gn = clamp(g, 0, 255) / 255
  const bn = clamp(b, 0, 255) / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6
  else if (max === gn) h = ((bn - rn) / d + 2) / 6
  else h = ((rn - gn) / d + 4) / 6
  return { h: h * 360, s, l }
}

export function hslToRgb(h, s, l) {
  const hn = ((h % 360) + 360) % 360 / 360
  const sn = clamp(s, 0, 1)
  const ln = clamp(l, 0, 1)
  if (sn === 0) {
    const v = Math.round(ln * 255)
    return { r: v, g: v, b: v }
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn
  const p = 2 * ln - q
  const hue2rgb = (t) => {
    let tn = t
    if (tn < 0) tn += 1
    if (tn > 1) tn -= 1
    if (tn < 1 / 6) return p + (q - p) * 6 * tn
    if (tn < 1 / 2) return q
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6
    return p
  }
  return {
    r: Math.round(hue2rgb(hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(hn) * 255),
    b: Math.round(hue2rgb(hn - 1 / 3) * 255),
  }
}

/**
 * Từ màu RGB trung bình của bìa → tính bộ màu bìa cứng trầm sang (không chói mắt).
 */
export function deriveBoardPalette({ r, g, b } = {}) {
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return { ...DEFAULT_BOARD_PALETTE }
  }
  const { h, s, l } = rgbToHsl(r, g, b)
  if (s < 0.08) {
    // Bìa xám/đen trắng → giữ tông xám ấm dịu
    const baseL = clamp(l, 0.32, 0.52)
    const main = hslToRgb(35, 0.12, baseL)
    const edge = hslToRgb(35, 0.14, clamp(baseL - 0.15, 0.18, 0.36))
    const dim = hslToRgb(35, 0.12, clamp(baseL - 0.08, 0.24, 0.44))
    return {
      board: rgbToHex(main.r, main.g, main.b),
      edge: rgbToHex(edge.r, edge.g, edge.b),
      dim: rgbToHex(dim.r, dim.g, dim.b),
    }
  }
  const sat = clamp(s, 0.28, 0.56)
  const lum = clamp(l, 0.36, 0.50)
  const main = hslToRgb(h, sat, lum)
  const edge = hslToRgb(h, clamp(sat + 0.04, 0.28, 0.62), clamp(lum - 0.14, 0.18, 0.36))
  const dim = hslToRgb(h, clamp(sat - 0.04, 0.22, 0.52), clamp(lum - 0.08, 0.24, 0.42))
  return {
    board: rgbToHex(main.r, main.g, main.b),
    edge: rgbToHex(edge.r, edge.g, edge.b),
    dim: rgbToHex(dim.r, dim.g, dim.b),
  }
}

function readCache() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeCache(map) {
  try {
    const entries = Object.entries(map)
    const trimmed = entries.length > MAX_CACHE_ENTRIES
      ? Object.fromEntries(entries.slice(entries.length - MAX_CACHE_ENTRIES))
      : map
    localStorage.setItem(CACHE_KEY, JSON.stringify(trimmed))
  } catch { /* bỏ qua nếu storage đầy */ }
}

/**
 * Lấy màu bìa cứng cho 1 truyện theo ảnh bìa (có cache localStorage).
 * Luôn resolve — không bao giờ reject.
 */
export function extractBookBoardPalette(slug, coverUrl) {
  if (!slug || !coverUrl || typeof window === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve({ ...DEFAULT_BOARD_PALETTE })
  }
  const cache = readCache()
  if (cache[slug]?.board && cache[slug]?.edge) {
    return Promise.resolve(cache[slug])
  }
  const src = /^https?:\/\//i.test(coverUrl) && !coverUrl.startsWith(window.location.origin)
    ? `/api/proxy-cover?url=${encodeURIComponent(coverUrl)}`
    : coverUrl

  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    const done = (palette) => {
      if (palette !== DEFAULT_BOARD_PALETTE) {
        const next = readCache()
        next[slug] = palette
        writeCache(next)
      }
      resolve(palette)
    }
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        const w = 24
        const h = 36
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) { resolve({ ...DEFAULT_BOARD_PALETTE }); return }
        ctx.drawImage(img, 0, 0, w, h)
        const { data } = ctx.getImageData(0, 0, w, h)
        let rSum = 0
        let gSum = 0
        let bSum = 0
        let weightSum = 0
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i]
          const g = data[i + 1]
          const b = data[i + 2]
          const a = data[i + 3]
          if (a < 180) continue
          const { s, l } = rgbToHsl(r, g, b)
          // Bỏ pixel quá trắng hoặc quá đen
          if (l < 0.12 || l > 0.90) continue
          const wgt = 0.5 + s * 2.0
          rSum += r * wgt
          gSum += g * wgt
          bSum += b * wgt
          weightSum += wgt
        }
        if (weightSum <= 0) {
          resolve({ ...DEFAULT_BOARD_PALETTE })
          return
        }
        done(deriveBoardPalette({
          r: rSum / weightSum,
          g: gSum / weightSum,
          b: bSum / weightSum,
        }))
      } catch {
        resolve({ ...DEFAULT_BOARD_PALETTE })
      }
    }
    img.onerror = () => resolve({ ...DEFAULT_BOARD_PALETTE })
    img.src = src
  })
}
