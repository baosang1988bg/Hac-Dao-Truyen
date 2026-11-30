import PropTypes from 'prop-types'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { History, Clock, BookOpen, BookMarked, RefreshCw } from 'lucide-react'
import api from '../../api'
import { fetchNovelsBySlugsBatch } from '../../utils/novelsApi'
import NovelCover from '../../components/NovelCover'
import SectionHeader from '../../components/ui/SectionHeader'
import { getAllHistory, fmtChapterLabel } from '../../utils/readingHistory'
import { continueReadingUrl } from '../../utils/chapters'
import { fmtTimeAgo, novelDisplayTitle } from '../../utils/format'
import { useAuth } from '../../context/useAuth'
import {
  fetchHistory, applyHistoryItemsLocally, readRecentCache, writeRecentCache,
} from '../../utils/historySyncClient'
import { serverItemToCard, readProgress, chapterLabel } from '../../utils/historyView'

const MAX_ITEMS = 8

// Khoá so trùng: slug đã decode, thường, bỏ khoảng trắng/gạch thừa ở 2 đầu —
// lịch sử cũ có thể lưu cùng 1 truyện dưới slug encode khác nhau.
function slugKey(slug) {
  let s = String(slug || '')
  try { s = decodeURIComponent(s) } catch { /* giữ nguyên nếu decode lỗi */ }
  return s.trim().toLowerCase().replace(/^-+|-+$/g, '')
}

/** Lịch sử (đã sort mới nhất trước) → tối đa MAX_ITEMS mục, bỏ trùng slug. */
function pickHistory(history) {
  const seen = new Set()
  const out = []
  for (const h of history || []) {
    const key = slugKey(h?.slug)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(h)
    if (out.length >= MAX_ITEMS) break
  }
  return out
}

// Thông tin hiển thị có sẵn trong mục lịch sử (readingHistory mới lưu title/cover_url).
function novelFromHistory(h) {
  if (!h?.title) return null
  return { slug: h.slug, title: h.title, cover_url: h.cover_url || '' }
}

/** Bỏ mục trùng sau khi đã có dữ liệu truyện (slug chuẩn hoá từ API / cùng tên). */
function dedupeResolved(items) {
  const seenSlug = new Set()
  const seenTitle = new Set()
  return items.filter(item => {
    const slug = slugKey(item.novel?.slug || item.slug)
    const title = novelDisplayTitle(item.novel).toLocaleLowerCase('vi')
    if (seenSlug.has(slug) || (title && seenTitle.has(title))) return false
    seenSlug.add(slug)
    if (title) seenTitle.add(title)
    return true
  })
}

function localInitial() {
  const picked = pickHistory(getAllHistory())
  if (!picked.length) return []
  const ready = picked.filter(novelFromHistory).map(h => ({ ...h, novel: novelFromHistory(h) }))
  return ready.length ? dedupeResolved(ready) : null
}

// Thẻ từ GET /user/history (kèm bản dịch phụ của máy này nếu cùng chương).
function toServerCards(items) {
  const localBySlug = new Map(getAllHistory().map(h => [h.slug, h]))
  return items.map(it => serverItemToCard(it, localBySlug)).filter(Boolean).map(c => ({ ...c, fromServer: true }))
}

/**
 * RecentlyReadSection – "Truyện vừa đọc" trên trang chủ (tối đa 8 truyện).
 * - Đã đăng nhập: hiện NGAY từ cache (lần tải trước / lịch sử máy này) rồi thay
 *   bằng GET /user/history?limit=8 — thấy cả truyện đọc ở máy khác, thanh tiến
 *   độ "đã đọc X/Y chương" (chỉ khi có số chương thật). Kết quả server cũng
 *   được gộp vào lịch sử máy này để "Đọc tiếp" mở đúng đoạn.
 * - Khách: lịch sử localStorage như cũ (gom 1 request cho mục thiếu tên/bìa)
 *   + dòng mời đăng nhập để đồng bộ giữa các thiết bị.
 */
export default function RecentlyReadSection() {
  const { user, openLogin } = useAuth()
  const userId = user?.id ?? null
  // null = đang tải (chưa có mục nào hiển thị được), [] = rỗng
  const [items, setItems] = useState(() => {
    const cached = userId != null ? readRecentCache() : null
    return cached && cached.length ? cached : localInitial()
  })
  const [unavailable, setUnavailable] = useState(false)

  // Khách (hoặc lịch sử local thiếu tên/bìa): bổ sung qua API truyện.
  useEffect(() => {
    if (userId != null) return undefined
    let alive = true
    const controller = new AbortController()
    const picked = pickHistory(getAllHistory())
    setItems(localInitial())
    const missing = picked.filter(h => !novelFromHistory(h)).map(h => h.slug)
    if (!missing.length) return undefined
    fetchNovelsBySlugsBatch(api, missing, { signal: controller.signal }).then(novelMap => {
      if (!alive) return
      const merged = picked.map(h => {
        const novel = novelMap.get(h.slug) || novelFromHistory(h)
        return novel ? { ...h, novel } : null
      }).filter(Boolean)
      setItems(dedupeResolved(merged))
    }).catch(() => {
      if (alive) setItems(prev => prev || [])
    })
    return () => { alive = false; controller.abort() }
  }, [userId])

  // Đã đăng nhập: lấy lịch sử theo tài khoản.
  useEffect(() => {
    if (userId == null) return undefined
    let alive = true
    fetchHistory({ status: 'all', limit: MAX_ITEMS })
      .then(res => {
        if (!alive) return
        setUnavailable(res.unavailable)
        applyHistoryItemsLocally(res.items)
        if (res.items.length) {
          const cards = dedupeResolved(toServerCards(res.items))
          writeRecentCache(cards)
          setItems(cards)
        } else {
          // Tài khoản chưa có gì (vd vừa đăng nhập, đang gộp) → giữ lịch sử máy này.
          setItems(prev => (prev && prev.some(p => p.fromServer) ? localInitial() || [] : prev ?? (localInitial() || [])))
        }
      })
      .catch(() => {
        if (alive) setItems(prev => prev ?? (localInitial() || []))
      })
    return () => { alive = false }
  }, [userId])

  if (items === null) {
    return (
      <section className="home-section" style={{ marginBottom: 'var(--section-gap, 2.25rem)' }}>
        <SectionHeader icon={<History size={16} style={{ color: 'var(--accent)' }} />} title="Truyện Vừa Đọc" />
        <div className="hd-skel" style={{ height: '140px', borderRadius: '14px' }} role="status" aria-label="Đang tải truyện vừa đọc" />
      </section>
    )
  }
  if (items.length === 0) return null

  return (
    <section className="home-section hp-enter rr-section" data-track-section="recently_read" style={{ marginBottom: 'var(--section-gap, 2.25rem)' }}>
      <SectionHeader
        icon={<History size={16} style={{ color: 'var(--accent)' }} />}
        title="Truyện Vừa Đọc"
        count={items.length}
        href="/lich-su"
        hrefLabel="Lịch sử đọc"
      />

      {userId == null && (
        <p className="rr-invite">
          <RefreshCw size={13} aria-hidden="true" />
          <span>Lịch sử đang lưu trên máy này.</span>
          <button type="button" className="link-btn rr-invite__btn" onClick={() => openLogin('Đăng nhập để đồng bộ lịch sử đọc')}>
            Đăng nhập để đồng bộ lịch sử giữa các thiết bị
          </button>
        </p>
      )}

      <div className="section-row-scroll hp-stagger" style={{ paddingBottom: 'var(--space-2, 8px)' }}>
        {items.map(item => (
          <RecentCard key={item.slug} item={item} unavailable={unavailable} />
        ))}
      </div>
    </section>
  )
}

function RecentCard({ item, unavailable }) {
  const isEpub = item.chapter === 'EPUB' || !item.chapter || item.chapter === 'null'
  const readUrl = isEpub
    ? `/novel/${item.slug}/epub-reader`
    : continueReadingUrl(item.slug, item.chapter, item.ban) // giữ ?ban= của bản dịch đang đọc
  const formattedTitle = novelDisplayTitle({ ...item.novel, slug: item.novel.slug || item.slug })
  const progress = item.fromServer ? readProgress(item.chaptersRead, item.chapterCount, { unavailable }) : null
  const label = isEpub ? 'File EPUB' : (chapterLabel(item.chapter, fmtChapterLabel) || fmtChapterLabel(item.chapter))
  const ago = item.timestamp > 0 ? fmtTimeAgo(Math.floor(item.timestamp / 1000)) : ''

  return (
    <div className="rr-card">
      <div style={{ display: 'flex', gap: 'var(--space-2, 8px)', alignItems: 'flex-start' }}>
        <NovelCover novel={item.novel} size="sm" />
        <div style={{ minWidth: 0, flex: 1 }}>
          <Link to={`/novel/${item.slug}`} className="rr-card__title" title={formattedTitle}>
            {formattedTitle}
          </Link>
          <div className="rr-card__meta">
            <span className="rr-card__chapter">{label}</span>
            {ago && (
              <span className="rr-card__ago">
                <Clock size={11} aria-hidden="true" /> {ago}
              </span>
            )}
          </div>
          {progress && (
            <div className="rr-card__progress">
              <div
                className="library-card__bar rr-card__bar"
                role="progressbar"
                aria-label={`Đã đọc ${progress.read} trên ${progress.total} chương`}
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.read}
              >
                <span className="library-card__bar-fill" style={{ '--p': `${Math.max(progress.percent, 2)}%` }} />
              </div>
              <span className="rr-card__count">Đã đọc {progress.read}/{progress.total} chương</span>
            </div>
          )}
        </div>
      </div>

      <Link to={readUrl} className="btn btn-primary rr-card__cta" data-track-action="continue_reading">
        {isEpub ? <BookMarked size={13} aria-hidden="true" /> : <BookOpen size={13} aria-hidden="true" />}
        {isEpub ? ' Đọc EPUB' : ' Đọc tiếp →'}
      </Link>
    </div>
  )
}
RecentCard.propTypes = {
  item: PropTypes.object.isRequired,
  unavailable: PropTypes.bool,
}
