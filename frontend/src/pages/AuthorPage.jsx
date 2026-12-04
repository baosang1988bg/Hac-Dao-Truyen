import { useEffect, useMemo, useState } from 'react'
import { useParams, Link } from 'react-router-dom'
import {
  ArrowLeft, User, Eye, Clock, BookOpen, Star, AlignLeft,
  LayoutGrid, List, SearchX,
} from 'lucide-react'
import { EpubCard } from '../components/EpubCard'
import NovelList from '../components/ui/NovelList'
import { getPublicCatalog, cachedGet } from '../utils/apiCache'
import { queryCatalog, catalogNovelToApi, foldText } from '../utils/catalog'
import { extractNovels } from '../utils/novelsApi'
import { fmtNumber } from '../utils/format'
import useDocumentTitle from '../hooks/useDocumentTitle'
import { withViewTransition } from '../utils/motion'
import '../styles/library-epub.css'

const SORT_OPTIONS = [
  { value: 'views', label: 'Lượt xem', icon: Eye },
  { value: 'updated_at', label: 'Mới cập nhật', icon: Clock },
  { value: 'chapter_count', label: 'Nhiều chương', icon: BookOpen },
  { value: 'rating', label: 'Đánh giá', icon: Star },
  { value: 'title', label: 'A → Z', icon: AlignLeft },
]

const PAGE_SIZE = 24

function decodeAuthor(raw) {
  try { return decodeURIComponent(raw || '').trim() } catch { return String(raw || '').trim() }
}

/**
 * AuthorPage — Trang tác giả (/tac-gia/:author), học từ truyentrung.com.
 * Lọc toàn bộ tác phẩm của tác giả từ R2 Catalog Snapshot (0 lượt đọc D1);
 * nếu catalog chưa sẵn sàng thì rơi về tìm theo tên tác giả qua API cũ.
 */
export default function AuthorPage() {
  const { author: rawAuthor } = useParams()
  const authorName = decodeAuthor(rawAuthor)
  useDocumentTitle(authorName ? `Tác giả ${authorName}` : 'Tác giả')

  const [catalog, setCatalog] = useState(null)
  const [fallbackNovels, setFallbackNovels] = useState(null)
  const [loading, setLoading] = useState(true)
  const [sort, setSort] = useState('views')
  const [viewMode, setViewMode] = useState('grid') // 'grid' | 'list'
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)

  useEffect(() => {
    setVisibleCount(PAGE_SIZE)
  }, [authorName, sort])

  useEffect(() => {
    if (!authorName) { setLoading(false); return undefined }
    let alive = true
    setLoading(true)
    getPublicCatalog()
      .then(c => {
        if (alive) { setCatalog(c); setFallbackNovels(null); setLoading(false) }
      })
      .catch(() => {
        // Catalog chưa sẵn sàng → fallback nhẹ qua /novels?q=
        cachedGet('/novels', { params: { q: authorName, limit: 48 } })
          .then(data => {
            if (!alive) return
            const target = foldText(authorName)
            const list = extractNovels(data).filter(n => foldText(n.author) === target)
            setFallbackNovels(list)
            setLoading(false)
          })
          .catch(() => { if (alive) { setFallbackNovels([]); setLoading(false) } })
      })
    return () => { alive = false }
  }, [authorName])

  const novels = useMemo(() => {
    if (catalog) {
      const res = queryCatalog(catalog, {
        author: authorName,
        sort,
        order: sort === 'title' ? 'asc' : 'desc',
        page: 1,
        limit: 200,
      })
      return res.items.map(catalogNovelToApi)
    }
    return fallbackNovels || []
  }, [catalog, fallbackNovels, authorName, sort])

  const totalViews = useMemo(
    () => novels.reduce((sum, n) => sum + (Number(n.views) || 0), 0),
    [novels],
  )
  const shown = novels.slice(0, visibleCount)
  const remaining = novels.length - shown.length

  const applyChange = (fn) => withViewTransition(fn)

  return (
    <div className="container animate-fade-in epub-catalog">
      <Link to="/epub" style={{
        display: 'inline-flex', alignItems: 'center', gap: '6px',
        color: 'var(--text-muted)', fontSize: '0.875rem', marginBottom: '0.75rem', minHeight: '44px',
      }}>
        <ArrowLeft size={15} aria-hidden="true" /> Kho truyện
      </Link>

      <div className="hd-page-head">
        <h1 className="page-title">
          <User size={24} style={{ color: 'var(--accent)' }} aria-hidden="true" />
          {authorName || 'Tác giả'}
        </h1>
        <p className="page-subtitle" aria-live="polite">
          {loading
            ? 'Đang tải tác phẩm...'
            : `${fmtNumber(novels.length)} tác phẩm${totalViews > 0 ? ` · ${fmtNumber(totalViews)} lượt xem` : ''}`}
        </p>
      </div>

      {/* Thanh sắp xếp + đổi chế độ Lưới/Danh sách */}
      <div className="epub-catalog__subbar">
        <div className="epub-catalog__quick-sort" role="group" aria-label="Sắp xếp tác phẩm" style={{ marginBottom: 0 }}>
          {SORT_OPTIONS.map(opt => {
            const Icon = opt.icon
            return (
              <button
                type="button"
                key={opt.value}
                className="epub-filter-chip"
                aria-pressed={sort === opt.value}
                onClick={() => applyChange(() => setSort(opt.value))}
              >
                <Icon size={14} aria-hidden="true" /> {opt.label}
              </button>
            )
          })}
        </div>

        <div className="hp-view-toggle" role="group" aria-label="Chế độ hiển thị">
          <button
            type="button"
            aria-pressed={viewMode === 'grid'}
            className={viewMode === 'grid' ? 'active' : ''}
            onClick={() => applyChange(() => setViewMode('grid'))}
            title="Dạng lưới"
            aria-label="Dạng lưới"
          >
            <LayoutGrid size={14} />
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'list'}
            className={viewMode === 'list' ? 'active' : ''}
            onClick={() => applyChange(() => setViewMode('list'))}
            title="Dạng danh sách"
            aria-label="Dạng danh sách"
          >
            <List size={14} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="epub-catalog__grid hd-stagger" role="status" aria-label="Đang tải danh sách tác phẩm">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="epub-skel-card" aria-hidden="true">
              <span className="hd-skel epub-skel-card__cover" />
              <div className="epub-skel-card__body">
                <span className="hd-skel epub-skel-card__line" />
                <span className="hd-skel epub-skel-card__line epub-skel-card__line--short" />
              </div>
            </div>
          ))}
        </div>
      ) : novels.length === 0 ? (
        <div className="glass-panel hd-empty">
          <div className="hd-empty__icon"><SearchX size={28} aria-hidden="true" /></div>
          <div className="hd-empty__title">Không tìm thấy tác phẩm nào</div>
          <p className="hd-empty__text">Chưa có truyện nào của tác giả “{authorName}” trong kho hiện tại.</p>
          <div className="hd-empty__actions">
            <Link to={`/epub?q=${encodeURIComponent(authorName)}`} className="btn btn-secondary">
              Tìm rộng hơn trong Kho truyện
            </Link>
          </div>
        </div>
      ) : (
        <>
          {viewMode === 'list' ? (
            <div className="glass-panel" style={{ padding: '0.75rem', borderRadius: '14px' }}>
              <NovelList novels={shown} showViews={true} showRating={true} showCover={true} />
            </div>
          ) : (
            <div className="epub-catalog__grid" data-track-section="author_novels">
              {shown.map((n, i) => (
                <div key={n.slug} className="epub-catalog__cell hd-reveal" style={{ '--i': i % 6 }}>
                  <EpubCard novel={n} />
                </div>
              ))}
            </div>
          )}

          {remaining > 0 && (
            <div className="epub-catalog__more">
              <button
                type="button"
                onClick={() => setVisibleCount(c => c + PAGE_SIZE)}
                className="btn btn-secondary epub-catalog__load-more"
              >
                Tải thêm ({fmtNumber(remaining)} còn lại)
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
