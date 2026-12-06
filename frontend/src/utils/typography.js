/**
 * typography.js — Hàm thuần chuẩn hóa trình bày văn bản tiếng Việt & hình học
 * trình đọc sách 2 trang (học từ LaziBook).
 */

const NBSP = '\u00A0'

// Các hư từ / giới từ ngắn tiếng Việt dễ bị treo lẻ ở cuối dòng khi căn đều (justify).
const SHORT_LEADING_RE = /(^|[\s(«“"'])((?:và|là|có|ở|từ|về|tại|của|cho|với|một|các|những|này|kia|đó|đã|đang|sẽ|vẫn|cũng|không|chỉ|ra|vào|lên|xuống|đi|lại))\s+(?=[\p{L}\d])/giu

// Dính 2 âm tiết cuối câu ngắn (tránh 1 chữ đơn độc rớt sang dòng cuối đoạn).
const ORPHAN_TAIL_RE = /([\p{L}]{2,})\s+([\p{L}]{1,4}[.!?…"”»)]*)$/u

/**
 * Gắn khoảng trắng không ngắt (\u00A0) tinh tế cho văn bản căn đều tiếng Việt:
 * - Giữ cụm "một người", "ra khỏi", "đi vào"... không bị gãy rời vô duyên;
 * - Giữ 2 âm tiết cuối đoạn gắn với nhau để không rơi 1 chữ mồ côi sang dòng cuối.
 */
export function polishVietnameseJustify(text) {
  if (typeof text !== 'string' || text.length < 18) return text
  let out = text.replace(SHORT_LEADING_RE, `$1$2${NBSP}`)
  out = out.replace(ORPHAN_TAIL_RE, `$1${NBSP}$2`)
  return out
}

// Nhận diện dòng chỉ chứa chữ Hán / dấu câu CJK (vd phụ đề "惊蛰", "第一章 惊蛰").
// Dùng để gắn data-noread="1" cho TTS bỏ qua, vẫn hiển thị làm phụ đề đầu chương.
const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/
const LATIN_OR_VIET_RE = /[A-Za-zÀ-ỹ]/

export function isCjkOnlyLine(text) {
  const s = String(text ?? '').trim()
  if (!s || s.length > 80) return false
  return CJK_CHAR_RE.test(s) && !LATIN_OR_VIET_RE.test(s)
}

/**
 * Tính hình học phân trang CSS Multi-Column cho trình đọc Lật trang:
 * - Desktop rộng (>= 920px): 2 trang đối xứng (spread = 2) với rãnh gáy sách ở giữa.
 * - Màn nhỏ (< 920px): 1 trang gọn full chiều rộng.
 */
export function computePagedMetrics({ containerWidth, containerHeight }) {
  const w = Math.max(280, Math.floor(Number(containerWidth) || 360))
  const h = Math.max(320, Math.floor(Number(containerHeight) || 560))
  const isSpread = w >= 920
  const columnsPerView = isSpread ? 2 : 1
  const columnGap = isSpread ? Math.round(Math.min(112, Math.max(72, w * 0.09))) : 32
  const padX = isSpread ? Math.round(Math.min(56, Math.max(28, w * 0.045))) : Math.round(Math.min(24, Math.max(14, w * 0.04)))
  const innerWidth = Math.max(240, w - padX * 2)
  const columnWidth = isSpread
    ? Math.max(220, Math.floor((innerWidth - columnGap) / 2))
    : innerWidth
  // Bước nhảy mỗi lần lật = đúng bề rộng 1 khung trang (2 cột + 2 gap trên spread, hoặc 1 cột + 1 gap).
  const stepPx = isSpread
    ? (columnWidth * 2 + columnGap * 2)
    : (columnWidth + columnGap)
  return {
    isSpread,
    columnsPerView,
    columnWidth,
    columnGap,
    padX,
    innerWidth,
    viewportHeight: h,
    stepPx,
  }
}

/**
 * Độ dày xấp giấy bên trái & bên phải (px) tỉ lệ với vị trí trang đang đọc
 * trong chế độ sách bìa cứng 2 trang (0..14px).
 */
export function computePaperEdges(pageIndex, totalPages) {
  const total = Math.max(1, Number(totalPages) || 1)
  const idx = Math.max(0, Math.min(total - 1, Number(pageIndex) || 0))
  if (total <= 1) return { leftPx: 4, rightPx: 4 }
  const ratio = idx / (total - 1)
  const leftPx = Math.round(2 + ratio * 12)
  const rightPx = Math.round(2 + (1 - ratio) * 12)
  return { leftPx, rightPx }
}
