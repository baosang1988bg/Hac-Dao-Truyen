/**
 * copyAttribution.js — Bảo vệ copy mềm + chèn nguồn khi người đọc sao chép đoạn văn
 * trong trình đọc (học từ LaziBook R2).
 *
 * Nguyên tắc UX:
 * - KHÔNG chặn bôi đen (giữ nguyên tính năng Sửa Name / tra từ).
 * - Cụm ngắn (< 40 ký tự, ví dụ bôi tên nhân vật để tìm kiếm/sửa name) được giữ nguyên
 *   không thêm nguồn để không gây phiền.
 * - Đoạn dài hơn được giới hạn tối đa `maxChars` ký tự (cắt đẹp theo ranh giới từ) và
 *   kèm dòng ghi nguồn cuối đoạn.
 */

export const DEFAULT_COPY_MAX_CHARS = 500
export const DEFAULT_MIN_ATTRIBUTION_CHARS = 40
export const DEFAULT_SITE_LABEL = 'Hắc Đạo Truyện (hacdaotruyen.com)'

export function formatReaderCopy(rawText, options = {}) {
  const {
    novelTitle = '',
    chapterLabel = '',
    maxChars = DEFAULT_COPY_MAX_CHARS,
    minAttributionChars = DEFAULT_MIN_ATTRIBUTION_CHARS,
    siteLabel = DEFAULT_SITE_LABEL,
  } = options

  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.length < minAttributionChars) return trimmed

  let body = trimmed
  if (trimmed.length > maxChars) {
    const sliced = trimmed.slice(0, maxChars)
    const boundary = sliced.replace(/\s+\S*$/, '').trimEnd()
    body = `${boundary.length >= Math.floor(maxChars * 0.6) ? boundary : sliced.trimEnd()}…`
  }

  const titlePart = String(novelTitle || '').trim()
  const chapPart = String(chapterLabel || '').trim()
  const sourceRef = titlePart
    ? (chapPart ? `${titlePart} (${chapPart})` : titlePart)
    : chapPart

  const footer = sourceRef
    ? `— ${sourceRef}, đọc tại ${siteLabel}`
    : `— Đọc tại ${siteLabel}`

  return `${body}\n${footer}`
}
