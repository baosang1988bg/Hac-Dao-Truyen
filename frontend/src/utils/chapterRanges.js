/**
 * chapterRanges.js — khoảng chương nén "1-120,125,130-142" (THUẦN, test bằng node --test).
 *
 * Khớp chính xác hàm cùng tên phía Worker (src/index.js: parseChapterRanges,
 * mergeChapterRanges, formatChapterRanges, countChapterRanges): số chương
 * nguyên 1..1.000.000, chuỗi ≤ 8 KB, sắp xếp + gộp cả khoảng KỀ nhau.
 * Dạng nội bộ: mảng cặp [[a, b], ...] đã sắp + gộp.
 *
 * Phía máy: `read_chapters_<slug>` (utils/readingHistory.js) là mảng id chương
 * — số ("12") hoặc filename (chương không đánh số). Chỉ id là SỐ NGUYÊN DƯƠNG
 * mới chuyển được sang khoảng; filename giữ nguyên ở máy, không đồng bộ.
 */

export const RANGES_MAX_CHARS = 8 * 1024
export const RANGES_MAX_SEGMENTS = 2000
export const CHAPTER_MAX = 1_000_000
// Giới hạn khi bung khoảng ra từng id (ghi vào read_chapters_<slug> ở máy):
// truyện dài nhất hiện có ~2.000 chương — 20.000 đủ rộng mà không treo trình duyệt.
export const EXPAND_LIMIT = 20_000

/** Sắp + gộp danh sách cặp [a, b] (kề nhau cũng gộp: 1-3 + 4-5 → 1-5). */
export function mergeRanges(list) {
  const sorted = (Array.isArray(list) ? list : [])
    .filter(p => Array.isArray(p) && Number.isSafeInteger(p[0]) && Number.isSafeInteger(p[1]) && p[0] >= 1 && p[1] >= p[0])
    .map(([a, b]) => [a, b])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const out = []
  for (const [a, b] of sorted) {
    const last = out[out.length - 1]
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/**
 * "1-3,5,7-9" → [[1,3],[5,5],[7,9]] (đã sắp + gộp). Chuỗi rỗng/null → [].
 * Sai định dạng / vượt giới hạn → null (giống Worker — nơi gọi tự quyết bỏ qua).
 */
export function parseRanges(str) {
  if (str === '' || str === null || str === undefined) return []
  if (typeof str !== 'string' || str.length > RANGES_MAX_CHARS) return null
  const out = []
  for (const part of str.split(',')) {
    const m = part.trim().match(/^(\d{1,7})(?:-(\d{1,7}))?$/)
    if (!m) return null
    const a = Number(m[1])
    const b = m[2] === undefined ? a : Number(m[2])
    if (a < 1 || b < a || b > CHAPTER_MAX) return null
    out.push([a, b])
    if (out.length > RANGES_MAX_SEGMENTS * 2) return null
  }
  return mergeRanges(out)
}

/** [[1,3],[5,5]] → "1-3,5". */
export function formatRanges(list) {
  return (Array.isArray(list) ? list : []).map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(',')
}

/** Tổng số chương trong các khoảng. */
export function countRanges(list) {
  return (Array.isArray(list) ? list : []).reduce((n, [a, b]) => n + (b - a + 1), 0)
}

/** Hợp nhiều danh sách khoảng. */
export function unionRanges(...lists) {
  return mergeRanges(lists.flatMap(l => (Array.isArray(l) ? l : [])))
}

/** a − b: các chương có trong a mà KHÔNG có trong b (cả hai đã gộp). */
export function subtractRanges(a, b) {
  const A = mergeRanges(a)
  const B = mergeRanges(b)
  const out = []
  let j = 0
  for (const [start, end] of A) {
    let cur = start
    while (j < B.length && B[j][1] < cur) j++
    let k = j
    while (cur <= end) {
      if (k >= B.length || B[k][0] > end) { out.push([cur, end]); break }
      const [bs, be] = B[k]
      if (bs > cur) out.push([cur, bs - 1])
      cur = Math.max(cur, be + 1)
      k++
    }
  }
  return out
}

/** Chương n có nằm trong các khoảng không (tìm nhị phân). */
export function rangesHas(list, n) {
  if (!Array.isArray(list) || !Number.isSafeInteger(n)) return false
  let lo = 0
  let hi = list.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [a, b] = list[mid]
    if (n < a) hi = mid - 1
    else if (n > b) lo = mid + 1
    else return true
  }
  return false
}

/** Id chương ở máy ("12", 12, "0003") → số nguyên dương, hoặc null (filename, 0, rác). */
export function chapterIdNumber(id) {
  const s = String(id ?? '').trim()
  if (!/^\d{1,7}$/.test(s)) return null
  const n = Number(s)
  return n >= 1 && n <= CHAPTER_MAX ? n : null
}

/** Tập/mảng id chương ở máy → khoảng (bỏ id không phải số nguyên dương). */
export function idsToRanges(ids) {
  const out = []
  for (const id of ids || []) {
    const n = chapterIdNumber(id)
    if (n !== null) out.push([n, n])
  }
  return mergeRanges(out)
}

/** Khoảng → mảng id dạng chuỗi ("1","2",...), tối đa `limit` id. */
export function rangesToIds(list, limit = EXPAND_LIMIT) {
  const out = []
  for (const [a, b] of Array.isArray(list) ? list : []) {
    for (let n = a; n <= b; n++) {
      if (out.length >= limit) return out
      out.push(String(n))
    }
  }
  return out
}

/**
 * Cắt danh sách khoảng sao cho chuỗi định dạng ≤ maxChars (giữ các khoảng đầu,
 * phần còn lại đẩy ở lượt sau). Hiếm khi cần: 8 KB ≈ 1.500 khoảng rời.
 */
export function capRanges(list, maxChars = RANGES_MAX_CHARS) {
  const out = []
  let len = 0
  for (const seg of Array.isArray(list) ? list : []) {
    const piece = seg[0] === seg[1] ? String(seg[0]) : `${seg[0]}-${seg[1]}`
    const add = (out.length ? 1 : 0) + piece.length
    if (len + add > maxChars || out.length >= RANGES_MAX_SEGMENTS) break
    out.push(seg)
    len += add
  }
  return out
}
