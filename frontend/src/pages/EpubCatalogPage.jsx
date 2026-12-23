import PropTypes from 'prop-types'
import { useEffect, useState, useCallback, useRef } from 'react'
import { useLocation, useNavigate, Link } from 'react-router-dom'
import {
  Search, SearchX, BookMarked, Star, Eye, BookOpen, SlidersHorizontal,
  X, Clock, AlignLeft, LayoutGrid, List, Hash,
} from 'lucide-react'
import { EpubCard } from '../components/EpubCard'
import NovelList from '../components/ui/NovelList'
import { fmtNumber } from '../utils/format'
import { extractNovels } from '../utils/novelsApi'
import { cachedGet, peekCache, getPublicCatalog } from '../utils/apiCache'
import { getPopularTags, getRefiningFacets } from '../utils/catalog'
import { normalizeGenreList, partitionGenres, genreSlugFromLabel, GENRES_URL, GENRES_TTL } from '../utils/genreLabels'
import { withViewTransition } from '../utils/motion'
import { trackEvent, trackEventDebounced, trackSearch } from '../utils/analytics'
import useDocumentTitle from '../hooks/useDocumentTitle'
import '../styles/library-epub.css'

// 12 truyện mỗi lần tải: mỗi thẻ kéo thêm 1 ảnh bìa (đa số đi qua Worker
// /api/proxy-cover) nên 24 thẻ/lần là ~25 request cho một lượt xem. Người dùng
// bấm "Tải thêm" mới lấy lô kế tiếp.
const LIMIT = 12
// Tìm kiếm quét LIKE trên cả bảng truyện → chỉ gửi khi đủ 2 ký tự, chờ gõ xong.
const SEARCH_MIN_CHARS = 2
const SEARCH_DEBOUNCE_MS = 450

const SORT_OPTIONS = [
  { value: 'updated_at', label: 'Mới cập nhật', icon: Clock },
  { value: 'chapter_count', label: 'Nhiều chương nhất', icon: BookOpen },
  { value: 'views', label: 'Lượt xem nhiều nhất', icon: Eye },
  { value: 'rating', label: 'Đánh giá cao nhất', icon: Star },
  { value: 'title', label: 'A → Z', icon: AlignLeft },
]
const VALID_SORTS = new Set(SORT_OPTIONS.map(o => o.value))

// Ngưỡng số chương tối thiểu (học từ TruyenTrung /loc-truyen — lọc client-side trên Catalog R2, 0 D1 reads)
const CHAPTER_THRESHOLDS = [
  { value: 0, label: 'Tất cả' },
  { value: 100, label: '100+ chương' },
  { value: 500, label: '500+ chương' },
  { value: 1000, label: '1.000+ chương' },
  { value: 2000, label: '2.000+ chương' },
]

const CONTENT_MODES = [
  { value: '', label: 'Tất cả' },
  { value: 'translated', label: 'Đã dịch online' },
  { value: 'epub_only', label: 'Chỉ có EPUB' },
]

function parseFiltersFromSearch(search) {
  const sp = new URLSearchParams(search || '')
  const sortRaw = sp.get('sort') || 'updated_at'
  const statusRaw = sp.get('status') || ''
  const modeRaw = sp.get('mode') || ''
  const minRaw = parseInt(sp.get('min_chapters') || '0', 10)
  const viewRaw = sp.get('view') || 'grid'
  return {
    q: sp.get('q') || '',
    sort: VALID_SORTS.has(sortRaw) ? sortRaw : 'updated_at',
    genre: sp.get('genre') || '',
    tag: sp.get('tag') || '',
    status: statusRaw === 'ongoing' || statusRaw === 'completed' ? statusRaw : '',
    minChapters: [100, 500, 1000, 2000].includes(minRaw) ? minRaw : 0,
    contentMode: modeRaw === 'translated' || modeRaw === 'epub_only' ? modeRaw : '',
    hasEpub: sp.get('has_epub') === '1',
    view: viewRaw === 'list' ? 'list' : 'grid',
  }
}

function buildFilterSearch({ q, sort, genre, tag, status, minChapters, contentMode, hasEpub, view }) {
  const sp = new URLSearchParams()
  const qClean = String(q || '').trim()
  if (qClean.length >= SEARCH_MIN_CHARS) sp.set('q', qClean)
  if (sort && sort !== 'updated_at') sp.set('sort', sort)
  if (genre) sp.set('genre', genre)
  if (tag) sp.set('tag', tag)
  if (status) sp.set('status', status)
  if (minChapters > 0) sp.set('min_chapters', String(minChapters))
  if (contentMode) sp.set('mode', contentMode)
  if (hasEpub) sp.set('has_epub', '1')
  if (view === 'list') sp.set('view', 'list')
  const qs = sp.toString()
  return qs ? `?${qs}` : ''
}

/**
 * EpubCatalogPage — Trang lọc & khám phá toàn bộ kho truyện (học từ TruyenTrung /loc-truyen).
 * Hỗ trợ lọc thể loại, #tag, số chương tối thiểu, trạng thái, loại nội dung,
 * chế độ Lưới/Danh sách và đồng bộ toàn bộ bộ lọc lên URL query.
 * URL: /epub
 */
export default function EpubCatalogPage({ lockedGenre = '' }) {
  const location = useLocation()
  const navigate = useNavigate()
  const init = parseFiltersFromSearch(location.search)

  const [novels, setNovels]       = useState([])
  const [total, setTotal]         = useState(0)
  const [page, setPage]           = useState(1)
  const [pages, setPages]         = useState(1)
  const [loading, setLoading]     = useState(true)
  const [genres, setGenres]       = useState(() => normalizeGenreList(peekCache(GENRES_URL)))
  const [popularTags, setPopularTags] = useState([])
  const [refiningFacets, setRefiningFacets] = useState({ total: 0, genres: [], tags: [], authors: [] })

  // Filter state
  const [q, setQ]                   = useState(init.q)
  const [sort, setSort]             = useState(init.sort)
  const [genre, setGenre]           = useState(() => lockedGenre || init.genre)
  const [tag, setTag]               = useState(init.tag)
  const [status, setStatus]         = useState(init.status)
  const [minChapters, setMinChapters] = useState(init.minChapters)
  const [contentMode, setContentMode] = useState(init.contentMode)
  const [hasEpub, setHasEpub]       = useState(init.hasEpub)
  const [viewMode, setViewMode]     = useState(init.view)
  const [showFilter, setShowFilter] = useState(false)
  const [genreGroup, setGenreGroup] = useState('all')

  useDocumentTitle(
    lockedGenre && genre === lockedGenre
      ? `Truyện ${lockedGenre} Hay Nhất`
      : (genre
        ? `Truyện ${genre} – Kho truyện`
        : (tag ? `#${tag} – Kho truyện` : 'Kho truyện & Lọc truyện EPUB'))
  )

  const debounceRef = useRef(null)
  const lastWrittenSearchRef = useRef(location.search)
  const prevLockedGenreRef = useRef(lockedGenre)

  // Khi chuyển giữa các route /the-loai/:slug hoặc về /epub → đồng bộ thể loại theo route mới.
  useEffect(() => {
    if (prevLockedGenreRef.current === lockedGenre) return
    prevLockedGenreRef.current = lockedGenre
    setGenre(lockedGenre || parseFiltersFromSearch(location.search).genre)
  }, [lockedGenre, location.search])

  // Khi điều hướng từ trang khác (vd bấm #tag hoặc badge thể loại ở NovelPage) → cập nhật state theo URL mới.
  useEffect(() => {
    if (location.search === lastWrittenSearchRef.current) return
    lastWrittenSearchRef.current = location.search
    const next = parseFiltersFromSearch(location.search)
    setQ(next.q)
    setSort(next.sort)
    setGenre(lockedGenre || next.genre)
    setTag(next.tag)
    setStatus(next.status)
    setMinChapters(next.minChapters)
    setContentMode(next.contentMode)
    setHasEpub(next.hasEpub)
    setViewMode(next.view)
  }, [location.search, lockedGenre])

  // Đồng bộ bộ lọc lên URL query (replaceState: không tạo trang lịch sử mới & không bắn lại page_view).
  // Khi đang ở /the-loai/:slug: giữ URL sạch nếu đúng thể loại đó; nếu người dùng đổi sang
  // thể loại khác hoặc xóa lọc thì điều hướng sang /the-loai/<slug mới> hoặc /epub tương ứng.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const apply = () => {
      if (lockedGenre && genre !== lockedGenre) {
        const nextSlug = genre ? genreSlugFromLabel(genre) : ''
        const nextPath = nextSlug ? `/the-loai/${nextSlug}` : '/epub'
        const nextSearch = buildFilterSearch({
          q, sort, genre: nextSlug ? '' : genre, tag, status, minChapters, contentMode, hasEpub, view: viewMode,
        })
        lastWrittenSearchRef.current = nextSearch
        navigate(`${nextPath}${nextSearch}`, { replace: true })
        return
      }
      const nextSearch = buildFilterSearch({
        q, sort, genre: lockedGenre ? '' : genre, tag, status, minChapters, contentMode, hasEpub, view: viewMode,
      })
      if (window.location.search === nextSearch) return
      lastWrittenSearchRef.current = nextSearch
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${nextSearch}${window.location.hash}`)
    }
    const handle = setTimeout(apply, q.trim() ? SEARCH_DEBOUNCE_MS : 0)
    return () => clearTimeout(handle)
  }, [q, sort, genre, tag, status, minChapters, contentMode, hasEpub, viewMode, lockedGenre, navigate])

  // Load genres — dùng chung cache với GenreChips trang chủ; đã lọc sạch nhãn nhiễu.
  useEffect(() => {
    let alive = true
    cachedGet(GENRES_URL, { ttl: GENRES_TTL })
      .then(data => { if (alive) setGenres(normalizeGenreList(data)) })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  // Tải danh sách #tag phổ biến từ R2 Catalog khi mở bảng lọc (0 lượt đọc D1).
  useEffect(() => {
    if (!showFilter || popularTags.length > 0) return undefined
    let alive = true
    getPublicCatalog()
      .then(catalog => {
        if (alive) setPopularTags(getPopularTags(catalog, { limit: 16 }))
      })
      .catch(() => {})
    return () => { alive = false }
  }, [showFilter, popularTags.length])

  // Lọc thu hẹp thông minh (Faceted Drilldown — 0 lượt đọc D1):
  // Khi đã bật ít nhất 1 bộ lọc (thể loại / từ khoá / tag / số chương / trạng thái),
  // tự tính các chip thu hẹp kết quả (0 < count < total) trên R2 Catalog Snapshot.
  const hasRefiningContext = Boolean(q.trim().length >= SEARCH_MIN_CHARS || genre || tag || status || minChapters > 0 || contentMode || hasEpub)
  useEffect(() => {
    if (!hasRefiningContext) {
      setRefiningFacets({ total: 0, genres: [], tags: [], authors: [] })
      return undefined
    }
    let alive = true
    getPublicCatalog()
      .then(catalog => {
        if (!alive) return
        setRefiningFacets(getRefiningFacets(catalog, {
          q: q.trim().length >= SEARCH_MIN_CHARS ? q.trim() : '',
          genre,
          tag,
          status,
          min_chapters: minChapters,
          content_mode: contentMode,
          has_epub: hasEpub ? '1' : '',
        }))
      })
      .catch(() => {})
    return () => { alive = false }
  }, [hasRefiningContext, q, genre, tag, status, minChapters, contentMode, hasEpub])

  // Từ khoá thực sự gửi lên server/catalog: bỏ khoảng trắng thừa, dưới 2 ký tự coi như đang gõ dở.
  const qTrim = q.trim()
  const qEffective = qTrim.length >= SEARCH_MIN_CHARS ? qTrim : ''
  const reqIdRef = useRef(0)

  const fetchNovels = useCallback(async (pg = 1, reset = false) => {
    const myReq = ++reqIdRef.current
    setLoading(true)
    try {
      const data = await cachedGet('/novels', {
        params: {
          sort, order: sort === 'title' ? 'asc' : 'desc',
          page: pg, limit: LIMIT,
          q: qEffective,
          genre,
          tag,
          status,
          min_chapters: minChapters > 0 ? String(minChapters) : '',
          content_mode: contentMode,
          has_epub: hasEpub ? '1' : '',
        },
      })
      if (reqIdRef.current !== myReq) return
      const list = extractNovels(data)
      setTotal(data?.total ?? list.length)
      setPages(data?.pages ?? 1)
      setNovels(prev => (reset || pg === 1) ? list : [...prev, ...list])
      setPage(pg)
      if (pg === 1) {
        if (qEffective) trackSearch(qEffective, { location: 'epub_catalog', resultsCount: data?.total ?? list.length })
        if (genre || tag || status || minChapters > 0 || contentMode || hasEpub || sort !== 'updated_at') {
          trackEventDebounced('epub_filter', 'filter_apply', {
            filter_genre: genre || undefined,
            filter_tag: tag || undefined,
            filter_status: status || undefined,
            filter_min_chapters: minChapters || undefined,
            filter_mode: contentMode || undefined,
            filter_has_epub: hasEpub,
            sort,
            results_count: data?.total ?? list.length,
          })
        }
      } else {
        trackEvent('load_more', { list_name: 'epub_catalog', page_number: pg })
      }
    } catch { /* silent */ }
    finally { if (reqIdRef.current === myReq) setLoading(false) }
  }, [qEffective, sort, genre, tag, status, minChapters, contentMode, hasEpub])

  // Fetch khi filter thay đổi
  useEffect(() => {
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => fetchNovels(1, true), qEffective ? SEARCH_DEBOUNCE_MS : 0)
    return () => clearTimeout(debounceRef.current)
  }, [qEffective, sort, genre, tag, status, minChapters, contentMode, hasEpub, fetchNovels])

  const loadMore = () => { if (page < pages && !loading) fetchNovels(page + 1) }

  const applyFilter = (update) => { withViewTransition(update) }

  const resetFilters = () => applyFilter(() => {
    setQ('')
    setSort('updated_at')
    setGenre('')
    setTag('')
    setStatus('')
    setMinChapters(0)
    setContentMode('')
    setHasEpub(false)
  })

  const hasActiveFilters = Boolean(
    q || genre || tag || status || minChapters > 0 || contentMode || hasEpub || sort !== 'updated_at',
  )

  // Tóm tắt các bộ lọc đang bật để gỡ nhanh 1 chạm kể cả khi bảng lọc đang đóng
  const activePills = [
    genre ? { key: 'genre', label: `Thể loại: ${genre}`, clear: () => setGenre('') } : null,
    tag ? { key: 'tag', label: `#${tag}`, clear: () => setTag('') } : null,
    minChapters > 0 ? { key: 'minChapters', label: `${fmtNumber(minChapters)}+ chương`, clear: () => setMinChapters(0) } : null,
    status ? { key: 'status', label: status === 'completed' ? 'Hoàn thành' : 'Đang dịch', clear: () => setStatus('') } : null,
    contentMode ? { key: 'mode', label: contentMode === 'translated' ? 'Đã dịch online' : 'Chỉ có EPUB', clear: () => setContentMode('') } : null,
    hasEpub ? { key: 'hasEpub', label: 'Có EPUB', clear: () => setHasEpub(false) } : null,
  ].filter(Boolean)

  return (
    <div className="container animate-fade-in epub-catalog">

      {/* ── Header ── */}
      <div className="hd-page-head">
        <h1 className="page-title">
          <BookMarked size={24} style={{ color: 'var(--accent)' }} aria-hidden="true" />{' '}
          {lockedGenre ? `Truyện ${lockedGenre}` : 'Kho Truyện & EPUB'}
        </h1>
        <p className="page-subtitle" aria-live="polite">
          {loading ? 'Đang tải...' : `${fmtNumber(total)} truyện`} — lọc theo thể loại, thẻ, số chương và đọc trực tiếp trên trình duyệt.
        </p>
      </div>

      {/* ── Search + Filter bar (sticky dưới header guest) ── */}
      <div className="epub-catalog__toolbar">
        <div className="epub-catalog__search-row" role="search">
          {/* Search */}
          <div className="epub-catalog__search-wrap">
            <Search size={16} className="epub-catalog__search-icon" aria-hidden="true" />
            <input
              id="epub-search"
              type="text"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              aria-label="Tìm tên truyện, tác giả hoặc thẻ"
              className="epub-catalog__search-input"
              placeholder="Tìm tên truyện, tác giả, thẻ..."
              value={q}
              onChange={e => setQ(e.target.value)}
            />
            {q && (
              <button type="button" className="epub-catalog__clear" onClick={() => setQ('')} aria-label="Xóa tìm kiếm">
                <X size={16} />
              </button>
            )}
          </div>

          {/* Filter toggle */}
          <button
            id="epub-filter-toggle"
            type="button"
            className="epub-catalog__filter-toggle"
            onClick={() => applyFilter(() => setShowFilter(s => !s))}
            aria-expanded={showFilter}
            aria-controls="epub-filter-panel"
            aria-label={hasActiveFilters ? 'Lọc (đang áp dụng bộ lọc)' : 'Lọc'}
          >
            <SlidersHorizontal size={16} aria-hidden="true" /> Lọc
            {activePills.length > 0 && (
              <span className="epub-catalog__filter-count" aria-hidden="true">{activePills.length}</span>
            )}
            {hasActiveFilters && activePills.length === 0 && (
              <span aria-hidden="true" className="epub-catalog__filter-dot" />
            )}
          </button>
        </div>

        {/* Expanded filter panel */}
        {showFilter && (
          <div id="epub-filter-panel" className="glass-panel epub-catalog__filter-panel">
            {/* Sort */}
            <div>
              <div className="epub-catalog__filter-label">Sắp xếp</div>
              <div className="epub-catalog__filter-options epub-catalog__filter-options--scroll">
                {SORT_OPTIONS.map(opt => {
                  const Icon = opt.icon
                  return (
                    <button
                      type="button"
                      key={opt.value}
                      className="epub-filter-chip"
                      aria-pressed={sort === opt.value}
                      onClick={() => applyFilter(() => setSort(opt.value))}
                    >
                      <Icon size={14} aria-hidden="true" /> {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Genre */}
            {genres.length > 0 && (() => {
              const { webnovel, book } = partitionGenres(genres)
              const hasGroups = book.length > 0 && webnovel.length > 0
              const visibleGenres = (!hasGroups || genreGroup === 'all')
                ? genres
                : (genreGroup === 'book' ? book : webnovel)
              return (
                <div>
                  <div className="epub-catalog__genre-head">
                    <div className="epub-catalog__filter-label">Thể loại</div>
                    {hasGroups && (
                      <div className="epub-catalog__genre-tabs" role="tablist" aria-label="Nhóm thể loại">
                        {[
                          { key: 'all', label: 'Tất cả' },
                          { key: 'webnovel', label: 'Truyện mạng' },
                          { key: 'book', label: `Sách & Văn học (${book.length})` },
                        ].map(t => (
                          <button
                            key={t.key}
                            type="button"
                            role="tab"
                            aria-selected={genreGroup === t.key}
                            className={`epub-catalog__genre-tab${genreGroup === t.key ? ' active' : ''}`}
                            onClick={() => setGenreGroup(t.key)}
                          >
                            {t.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="epub-catalog__filter-options epub-catalog__filter-options--scroll">
                    <FilterChip label="Tất cả" active={!genre} onClick={() => applyFilter(() => setGenre(''))} />
                    {visibleGenres.map(g => (
                      <FilterChip key={g} label={g} active={genre === g} onClick={() => applyFilter(() => setGenre(g === genre ? '' : g))} />
                    ))}
                  </div>
                </div>
              )
            })()}

            {/* Số chương tối thiểu */}
            <div>
              <div className="epub-catalog__filter-label">Số chương</div>
              <div className="epub-catalog__filter-options epub-catalog__filter-options--scroll">
                {CHAPTER_THRESHOLDS.map(opt => (
                  <FilterChip
                    key={opt.value}
                    label={opt.label}
                    active={minChapters === opt.value}
                    onClick={() => applyFilter(() => setMinChapters(opt.value === minChapters ? 0 : opt.value))}
                  />
                ))}
              </div>
            </div>

            {/* Thẻ phổ biến (#tag) */}
            {(popularTags.length > 0 || tag) && (
              <div>
                <div className="epub-catalog__filter-label">Thẻ phổ biến</div>
                <div className="epub-catalog__filter-options epub-catalog__filter-options--scroll">
                  <FilterChip label="Tất cả" active={!tag} onClick={() => applyFilter(() => setTag(''))} />
                  {tag && !popularTags.some(t => t.tag.toLowerCase() === tag.toLowerCase()) && (
                    <FilterChip
                      label={<><Hash size={12} aria-hidden="true" />{tag}</>}
                      active={true}
                      onClick={() => applyFilter(() => setTag(''))}
                    />
                  )}
                  {popularTags.map(item => (
                    <FilterChip
                      key={item.tag}
                      label={<><Hash size={12} aria-hidden="true" />{item.tag}</>}
                      active={tag.toLowerCase() === item.tag.toLowerCase()}
                      onClick={() => applyFilter(() => setTag(tag.toLowerCase() === item.tag.toLowerCase() ? '' : item.tag))}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Status + Content mode + Has EPUB */}
            <div className="epub-catalog__filter-row">
              <div>
                <div className="epub-catalog__filter-label">Trạng thái</div>
                <div className="epub-catalog__filter-options">
                  <FilterChip label="Tất cả" active={!status} onClick={() => applyFilter(() => setStatus(''))} />
                  <FilterChip label="Đang dịch" active={status === 'ongoing'} onClick={() => applyFilter(() => setStatus(status === 'ongoing' ? '' : 'ongoing'))} />
                  <FilterChip label="Hoàn thành" active={status === 'completed'} onClick={() => applyFilter(() => setStatus(status === 'completed' ? '' : 'completed'))} />
                </div>
              </div>

              <div>
                <div className="epub-catalog__filter-label">Định dạng</div>
                <div className="epub-catalog__filter-options">
                  {CONTENT_MODES.map(m => (
                    <FilterChip
                      key={m.value || 'all'}
                      label={m.label}
                      active={contentMode === m.value}
                      onClick={() => applyFilter(() => setContentMode(contentMode === m.value ? '' : m.value))}
                    />
                  ))}
                </div>
              </div>

              <label className="epub-catalog__checkbox">
                <input
                  type="checkbox"
                  checked={hasEpub}
                  onChange={e => { const v = e.target.checked; applyFilter(() => setHasEpub(v)) }}
                />
                Chỉ hiện truyện có EPUB
              </label>
            </div>

            {hasActiveFilters && (
              <button type="button" className="epub-filter-chip epub-filter-chip--ghost" onClick={resetFilters}>
                <X size={14} aria-hidden="true" /> Xóa bộ lọc
              </button>
            )}
          </div>
        )}
      </div>

      {/* ── Tóm tắt bộ lọc đang bật (gỡ từng mục 1 chạm) ── */}
      {activePills.length > 0 && (
        <div className="epub-catalog__active-pills" aria-label="Bộ lọc đang áp dụng">
          {activePills.map(p => (
            <button
              key={p.key}
              type="button"
              className="epub-filter-chip epub-filter-chip--active-pill"
              onClick={() => applyFilter(p.clear)}
              aria-label={`Bỏ lọc ${p.label}`}
            >
              <span>{p.label}</span>
              <X size={13} aria-hidden="true" />
            </button>
          ))}
          {activePills.length > 1 && (
            <button type="button" className="epub-filter-chip epub-filter-chip--ghost" onClick={resetFilters}>
              Xóa hết
            </button>
          )}
        </div>
      )}

      {/* ── Lọc thu hẹp thông minh (Faceted Drilldown trên R2 Catalog, 0 D1 reads) ── */}
      {(refiningFacets.genres.length > 0 || refiningFacets.tags.length > 0 || refiningFacets.authors.length > 0) && (
        <div className="epub-catalog__refine" aria-label="Thu hẹp kết quả">
          <span className="epub-catalog__refine-label">Thu hẹp thêm:</span>
          {!genre && refiningFacets.genres.map(item => (
            <button
              key={`rg:${item.label}`}
              type="button"
              className="epub-filter-chip epub-filter-chip--refine"
              onClick={() => applyFilter(() => setGenre(item.label))}
            >
              <span>{item.label}</span>
              <span className="epub-filter-chip__cnt">{item.count}</span>
            </button>
          ))}
          {!tag && refiningFacets.tags.map(item => (
            <button
              key={`rt:${item.label}`}
              type="button"
              className="epub-filter-chip epub-filter-chip--refine"
              onClick={() => applyFilter(() => setTag(item.label))}
            >
              <Hash size={12} aria-hidden="true" />
              <span>{item.label}</span>
              <span className="epub-filter-chip__cnt">{item.count}</span>
            </button>
          ))}
          {refiningFacets.authors.map(item => (
            <Link
              key={`ra:${item.label}`}
              to={`/tac-gia/${encodeURIComponent(item.label)}`}
              className="epub-filter-chip epub-filter-chip--refine"
              style={{ textDecoration: 'none' }}
            >
              <span>{item.label}</span>
              <span className="epub-filter-chip__cnt">{item.count}</span>
            </Link>
          ))}
        </div>
      )}

      {/* ── Quick sort chips + View mode toggle (Lưới / Danh sách) ── */}
      <div className="epub-catalog__subbar">
        <div className="epub-catalog__quick-sort" role="group" aria-label="Sắp xếp nhanh" style={{ marginBottom: 0 }}>
          {SORT_OPTIONS.slice(0, 4).map(opt => {
            const Icon = opt.icon
            return (
              <button
                type="button"
                key={opt.value}
                className="epub-filter-chip"
                aria-pressed={sort === opt.value}
                onClick={() => applyFilter(() => setSort(opt.value))}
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
            onClick={() => applyFilter(() => setViewMode('grid'))}
            title="Dạng lưới"
            aria-label="Dạng lưới"
          >
            <LayoutGrid size={14} />
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'list'}
            className={viewMode === 'list' ? 'active' : ''}
            onClick={() => applyFilter(() => setViewMode('list'))}
            title="Dạng danh sách"
            aria-label="Dạng danh sách"
          >
            <List size={14} />
          </button>
        </div>
      </div>

      {/* ── Grid / List ── */}
      {loading && novels.length === 0 ? (
        <div className="epub-catalog__grid hd-stagger" role="status" aria-label="Đang tải danh sách truyện">
          {Array.from({ length: 12 }).map((_, i) => <SkeletonCard key={i} />)}
        </div>
      ) : novels.length === 0 ? (
        <div className="glass-panel hd-empty">
          <div className="hd-empty__icon"><SearchX size={28} aria-hidden="true" /></div>
          <div className="hd-empty__title">Không tìm thấy truyện nào</div>
          <p className="hd-empty__text">Thử thay đổi bộ lọc hoặc từ khóa tìm kiếm.</p>
          {hasActiveFilters && (
            <div className="hd-empty__actions">
              <button type="button" onClick={resetFilters} className="btn btn-secondary">
                <X size={16} aria-hidden="true" /> Xóa bộ lọc
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          {viewMode === 'list' ? (
            <div className="glass-panel" style={{ padding: '0.75rem', borderRadius: '14px' }} data-track-section="epub_catalog">
              <NovelList novels={novels} showViews={true} showRating={true} showCover={true} />
            </div>
          ) : (
            <div className="epub-catalog__grid" data-track-section="epub_catalog">
              {novels.map((n, i) => (
                // .hd-reveal ở lớp bọc (không đặt lên .epub-card) để hiệu ứng
                // hover/nhấn của thẻ không bị trễ theo transition-delay so le.
                <div key={n.slug} className="epub-catalog__cell hd-reveal" style={{ '--i': i % 6 }}>
                  <EpubCard novel={n} />
                </div>
              ))}
            </div>
          )}

          {/* Load more */}
          {page < pages && (
            <div className="epub-catalog__more">
              <button
                type="button"
                onClick={loadMore}
                disabled={loading}
                className="btn btn-secondary epub-catalog__load-more"
              >
                {loading ? 'Đang tải...' : `Tải thêm (${fmtNumber(total - novels.length)} còn lại)`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
EpubCatalogPage.propTypes = {
  lockedGenre: PropTypes.string,
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function FilterChip({ label, active, onClick }) {
  return (
    <button
      type="button"
      className="epub-filter-chip"
      aria-pressed={Boolean(active)}
      onClick={onClick}
    >
      {label}
    </button>
  )
}
FilterChip.propTypes = {
  label: PropTypes.node,
  active: PropTypes.bool,
  onClick: PropTypes.func,
}

function SkeletonCard() {
  return (
    <div className="epub-skel-card" aria-hidden="true">
      <span className="hd-skel epub-skel-card__cover" />
      <div className="epub-skel-card__body">
        <span className="hd-skel epub-skel-card__line" />
        <span className="hd-skel epub-skel-card__line epub-skel-card__line--short" />
        <span className="hd-skel epub-skel-card__btn" />
      </div>
    </div>
  )
}
