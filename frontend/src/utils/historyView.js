/**
 * historyView.js — hàm THUẦN chuẩn hoá dữ liệu lịch sử đọc để hiển thị
 * (trang chủ "Truyện vừa đọc", trang /lich-su). Test: reading-history-sync.test.mjs.
 */
import { serverTimeMs, parsePosition } from './historySync.js'
import { normalizeEditionCode } from './chapters.js'

/**
 * Mục GET /user/history → thẻ hiển thị.
 * localBySlug: Map<slug, mục lịch sử local> — lấy bản dịch phụ (ban) khi cùng
 * chương; tên/bìa local dùng khi server chưa có tên thật (title_is_slug).
 */
export function serverItemToCard(item, localBySlug = new Map()) {
  if (!item || typeof item.slug !== 'string' || !item.slug) return null
  const local = localBySlug.get(item.slug) || null
  const isEpub = item.type === 'epub'
  const chapterNum = Number(item.chapter)
  const chapter = isEpub ? 'EPUB' : (Number.isSafeInteger(chapterNum) && chapterNum > 0 ? String(chapterNum) : null)
  const pos = parsePosition(item.position)
  const sameChapter = local && chapter && String(local.chapter) === chapter
  const titleFromServer = item.title_is_slug ? '' : (item.title || '')
  return {
    slug: item.slug,
    chapter,
    timestamp: serverTimeMs(item.updated_at),
    updatedAt: item.updated_at || null,
    paragraph: pos.chapter === chapterNum ? pos.paragraph : null,
    ban: sameChapter ? normalizeEditionCode(local.ban) : null,
    novel: {
      slug: item.slug,
      title: titleFromServer || local?.title || item.title || item.slug,
      title_is_slug: !titleFromServer && !local?.title,
      cover_url: item.cover_url || local?.cover_url || '',
      author: item.author || '',
      status: item.novel_status || null,
      chapter_count: Number(item.chapter_count) || 0,
    },
    chaptersRead: Math.max(0, Number(item.chapters_read) || 0),
    chapterCount: Math.max(0, Number(item.chapter_count) || 0),
    finished: Boolean(item.finished),
    finishedAt: item.finished_at || null,
  }
}

/**
 * Tiến độ "đã đọc X/Y chương" — CHỈ khi có tổng số chương thật (Y > 0) và
 * server đã có cột chapters_read (không unavailable). Không bịa số liệu.
 */
export function readProgress(chaptersRead, chapterCount, { unavailable = false } = {}) {
  const total = Number(chapterCount)
  if (unavailable || !Number.isFinite(total) || total <= 0) return null
  const read = Math.min(total, Math.max(0, Math.floor(Number(chaptersRead) || 0)))
  return { read, total, percent: Math.round((read / total) * 100) }
}

/** Bỏ dấu tiếng Việt + thường hoá để tìm kiếm ("Tiên Nghịch" ~ "tien nghich"). */
export function foldVietnamese(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D')
    .toLowerCase()
    .trim()
}

/** Lọc danh sách thẻ đã tải theo tên/slug/tác giả. */
export function filterCards(cards, query) {
  const q = foldVietnamese(query)
  if (!q) return cards
  return (cards || []).filter(c => {
    const hay = foldVietnamese(`${c?.novel?.title || ''} ${c?.slug || ''} ${c?.novel?.author || ''}`)
    return hay.includes(q)
  })
}

/** Nhãn chương ngắn: "Chương 12" / "File EPUB" / nhãn filename. */
export function chapterLabel(chapter, fmtFilename = (x) => x) {
  if (chapter === 'EPUB') return 'File EPUB'
  if (chapter === null || chapter === undefined || chapter === '' || chapter === 'null') return ''
  const s = String(chapter)
  return /^\d+$/.test(s) ? `Chương ${Number(s)}` : fmtFilename(s)
}
