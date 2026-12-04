/**
 * contrast.js — Kiểm tra độ tương phản màu WCAG 2.1 cho Reader (học từ
 * truyentrung.com `readableCombo`). Hàm thuần, không import React/DOM.
 */

export const WCAG_AA_MIN = 4.5

export const CUSTOM_BG_SWATCHES = [
  { hex: '#ffffff', label: 'Trắng tinh' },
  { hex: '#f8f1e3', label: 'Giấy ấm' },
  { hex: '#e6f2e6', label: 'Xanh dịu' },
  { hex: '#e8eff7', label: 'Xanh nhạt' },
  { hex: '#1c1917', label: 'Than ấm' },
  { hex: '#0f172a', label: 'Đêm xanh' },
  { hex: '#000000', label: 'Đen OLED' },
]

export const CUSTOM_FG_SWATCHES = [
  { hex: '#111827', label: 'Đen mực' },
  { hex: '#3d2c1e', label: 'Nâu trầm' },
  { hex: '#1e3a2f', label: 'Xanh rêu đậm' },
  { hex: '#1e293b', label: 'Xanh đá đậm' },
  { hex: '#cbd5e1', label: 'Xám sáng' },
  { hex: '#e7e5e4', label: 'Trắng ngà' },
  { hex: '#fef3c7', label: 'Vàng kem' },
]

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i

export function normalizeHex(hex) {
  if (typeof hex !== 'string') return null
  const s = hex.trim()
  const m = s.match(HEX_RE)
  if (!m) return null
  let body = m[1].toLowerCase()
  if (body.length === 3) body = body.split('').map(c => c + c).join('')
  return `#${body}`
}

export function parseHexRgb(hex) {
  const norm = normalizeHex(hex)
  if (!norm) return null
  return {
    r: parseInt(norm.slice(1, 3), 16),
    g: parseInt(norm.slice(3, 5), 16),
    b: parseInt(norm.slice(5, 7), 16),
  }
}

function linearize(channel) {
  const c = channel / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function relativeLuminance(hex) {
  const rgb = parseHexRgb(hex)
  if (!rgb) return NaN
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b)
}

export function contrastRatio(bgHex, fgHex) {
  const l1 = relativeLuminance(bgHex)
  const l2 = relativeLuminance(fgHex)
  if (!Number.isFinite(l1) || !Number.isFinite(l2)) return 0
  const light = Math.max(l1, l2)
  const dark = Math.min(l1, l2)
  return (light + 0.05) / (dark + 0.05)
}

export function readableCombo(bgHex, fgHex, minRatio = WCAG_AA_MIN) {
  return contrastRatio(bgHex, fgHex) >= minRatio
}

/** Chọn màu chữ có tương phản cao nhất từ danh sách swatch khi đổi màu nền. */
export function bestReadableFg(bgHex, candidates = CUSTOM_FG_SWATCHES) {
  let best = candidates[0]?.hex || '#111827'
  let bestRatio = -1
  for (const item of candidates) {
    const r = contrastRatio(bgHex, item.hex)
    if (r > bestRatio) {
      bestRatio = r
      best = item.hex
    }
  }
  return best
}

/** Sinh CSS variables cho theme `custom` của Reader/EpubReader. */
export function customThemeStyle(bgHex, fgHex) {
  const bg = normalizeHex(bgHex) || '#f8f1e3'
  const fg = readableCombo(bg, fgHex) ? normalizeHex(fgHex) : bestReadableFg(bg)
  const isDark = relativeLuminance(bg) < 0.25
  return {
    '--reader-bg': bg,
    '--reader-text': fg,
    '--reader-panel': isDark ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.92)',
    '--reader-border': isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.14)',
    '--reader-muted': isDark ? 'rgba(226, 232, 240, 0.68)' : 'rgba(30, 41, 59, 0.68)',
  }
}
