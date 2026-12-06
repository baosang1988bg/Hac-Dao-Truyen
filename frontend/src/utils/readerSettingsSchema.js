/**
 * readerSettingsSchema.js — Giá trị mặc định + kiểm tra hợp lệ cài đặt đọc.
 * Tách khỏi hooks/useReaderSettings.js (không import React) để dùng chung với
 * utils/userPrefsSync.js và test bằng node --test.
 */
import { normalizeHex, readableCombo, bestReadableFg } from './contrast.js'

export const DEFAULT_SETTINGS = {
  fontSize: 21,
  fontFamily: 'Times New Roman, serif',
  theme: 'sepia',
  contentWidth: 800,
  lineHeight: 1.7,
  textAlign: 'left',
  paragraphSpacing: 1.0,
  customBg: '#f8f1e3',
  customFg: '#3d2c1e',
  readMode: 'scroll',
  infiniteScroll: false,
  doubleTapEditName: false,
  ttsVoice: '',
  ttsRate: 1,
  // TTS: hết chương tự sang chương kế đọc tiếp; tự cuộn theo đoạn đang đọc.
  // Đồng bộ qua /api/user/prefs như các khoá khác (chỉ ttsVoice là theo thiết bị).
  ttsAutoNext: true,
  ttsAutoScroll: true,
}

// Font đọc web (Google Fonts, có dấu tiếng Việt) — [giá trị CSS, nhãn hiển thị].
// Settings cũ lưu font hệ thống (vd 'Times New Roman, serif') vẫn giữ nguyên.
export const READER_FONTS = [
  ["'Literata', 'Noto Serif', Georgia, serif", 'Literata (đọc sách)'],
  ["'Noto Serif', Georgia, serif", 'Noto Serif'],
]

// Danh sách duy nhất; màu lấy từ .reader--<id> trong index.css (riêng custom tính từ customBg/customFg).
export const THEMES = {
  white: 'Trắng',
  sepia: 'Giấy',
  green: 'Xanh lá',
  dark: 'Tối',
  blue: 'Xanh lam',
  custom: 'Tuỳ chỉnh',
}

// C06: dữ liệu localStorage có thể hỏng/lạ (field không mong đợi, kiểu sai,
// giá trị từ phiên bản cũ/mới hơn) — validate từng field, KHÔNG spread thẳng
// object đọc được (tránh crash hoặc field rác lọt vào state khi giá trị lưu
// không phải object thuần, ví dụ chuỗi/số/null/array).
export function sanitizeSettings(saved) {
  const out = { ...DEFAULT_SETTINGS }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return out
  if (Number.isFinite(saved.fontSize) && saved.fontSize >= 10 && saved.fontSize <= 60) {
    out.fontSize = saved.fontSize
  }
  if (typeof saved.fontFamily === 'string' && saved.fontFamily.trim()) {
    out.fontFamily = saved.fontFamily
  }
  if (typeof saved.theme === 'string' && Object.prototype.hasOwnProperty.call(THEMES, saved.theme)) {
    out.theme = saved.theme
  }
  if (Number.isFinite(saved.contentWidth) && saved.contentWidth >= 300 && saved.contentWidth <= 2000) {
    out.contentWidth = saved.contentWidth
  }
  if (Number.isFinite(saved.lineHeight) && saved.lineHeight >= 1 && saved.lineHeight <= 3) {
    out.lineHeight = saved.lineHeight
  }
  if (saved.textAlign === 'left' || saved.textAlign === 'justify') {
    out.textAlign = saved.textAlign
  }
  if (Number.isFinite(saved.paragraphSpacing) && saved.paragraphSpacing >= 0.4 && saved.paragraphSpacing <= 2.5) {
    out.paragraphSpacing = Math.round(saved.paragraphSpacing * 10) / 10
  }
  const bg = normalizeHex(saved.customBg)
  if (bg) out.customBg = bg
  const fg = normalizeHex(saved.customFg)
  if (fg && readableCombo(out.customBg, fg)) out.customFg = fg
  else if (bg && !readableCombo(out.customBg, out.customFg)) out.customFg = bestReadableFg(out.customBg)
  if (saved.readMode === 'scroll' || saved.readMode === 'paged') {
    out.readMode = saved.readMode
  }
  if (typeof saved.infiniteScroll === 'boolean') out.infiniteScroll = saved.infiniteScroll
  if (typeof saved.doubleTapEditName === 'boolean') out.doubleTapEditName = saved.doubleTapEditName
  if (typeof saved.ttsVoice === 'string') out.ttsVoice = saved.ttsVoice
  if (Number.isFinite(saved.ttsRate) && saved.ttsRate >= 0.5 && saved.ttsRate <= 3) {
    out.ttsRate = saved.ttsRate
  }
  if (typeof saved.ttsAutoNext === 'boolean') out.ttsAutoNext = saved.ttsAutoNext
  if (typeof saved.ttsAutoScroll === 'boolean') out.ttsAutoScroll = saved.ttsAutoScroll
  return out
}
