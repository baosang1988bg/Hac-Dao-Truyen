/**
 * readerRealm.js — Cảnh giới đọc truyện tính 100% từ dữ liệu thật (học từ
 * truyentrung.com, không tiền ảo, không số liệu giả).
 * Điểm tu vi = số chương đã đọc thật + (số góp ý name được duyệt × 10).
 */

export const READER_REALMS = [
  { level: 1, name: 'Luyện Khí', min: 0, color: '#94a3b8' },
  { level: 2, name: 'Trúc Cơ', min: 20, color: '#38bdf8' },
  { level: 3, name: 'Kim Đan', min: 80, color: '#34d399' },
  { level: 4, name: 'Nguyên Anh', min: 200, color: '#a78bfa' },
  { level: 5, name: 'Hóa Thần', min: 450, color: '#f472b6' },
  { level: 6, name: 'Luyện Hư', min: 900, color: '#fb923c' },
  { level: 7, name: 'Hợp Thể', min: 1600, color: '#facc15' },
  { level: 8, name: 'Đại Thừa', min: 2800, color: '#f87171' },
  { level: 9, name: 'Độ Kiếp', min: 5000, color: '#fbbf24' },
]

export function calcReaderRealm(chaptersRead = 0, approvedSuggestions = 0) {
  const ch = Math.max(0, Math.floor(Number(chaptersRead) || 0))
  const sg = Math.max(0, Math.floor(Number(approvedSuggestions) || 0))
  const points = ch + sg * 10
  let idx = 0
  for (let i = READER_REALMS.length - 1; i >= 0; i--) {
    if (points >= READER_REALMS[i].min) {
      idx = i
      break
    }
  }
  const cur = READER_REALMS[idx]
  const next = READER_REALMS[idx + 1] || null
  const progressPct = next
    ? Math.min(100, Math.round(((points - cur.min) / Math.max(1, next.min - cur.min)) * 100))
    : 100
  return {
    level: cur.level,
    name: cur.name,
    color: cur.color,
    points,
    chaptersRead: ch,
    approvedSuggestions: sg,
    nextName: next ? next.name : null,
    nextThreshold: next ? next.min : null,
    progressPct,
  }
}
