/**
 * readerFonts.js — Tải lười font đọc sách (Literata, Noto Serif — subset tiếng Việt)
 * chỉ khi người đọc thực sự mở Reader hoặc EpubReader, tránh tải thừa ở Trang chủ / Danh mục.
 */
const LINK_ID = 'hd-reader-fonts-css'
const READER_FONTS_HREF = 'https://fonts.googleapis.com/css2?family=Literata:ital,opsz,wght@0,7..72,400;0,7..72,700;1,7..72,400&family=Noto+Serif:ital,wght@0,400;0,700;1,400&subset=vietnamese&display=swap'

let loaded = false

export function ensureReaderFonts() {
  if (loaded || typeof document === 'undefined' || !document.head) return false
  if (document.getElementById(LINK_ID)) {
    loaded = true
    return false
  }
  const link = document.createElement('link')
  link.id = LINK_ID
  link.rel = 'stylesheet'
  link.href = READER_FONTS_HREF
  document.head.appendChild(link)
  loaded = true
  return true
}

/** Chỉ dùng trong unit test. */
export function _resetReaderFontsForTests() {
  loaded = false
}
