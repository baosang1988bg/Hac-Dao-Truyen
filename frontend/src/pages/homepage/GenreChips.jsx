import PropTypes from 'prop-types'
import { useEffect, useMemo, useRef, useState } from 'react';
import { cachedGet, peekCache } from '../../utils/apiCache'
import { normalizeGenreList, partitionGenres, isBookGenre, GENRES_URL, GENRES_TTL } from '../../utils/genreLabels'
import { trackEvent } from '../../utils/analytics'

const GROUP_TABS = [
  { key: 'all', label: 'Tất cả' },
  { key: 'webnovel', label: 'Truyện mạng' },
  { key: 'book', label: 'Sách & Văn học' },
]

/**
 * GenreChips – Dải chip thể loại cuộn ngang dưới ô tìm kiếm, lọc nhanh
 * AllNovelsSection theo thể loại. Khi kho có thêm các thể loại Sách & Văn học,
 * hiển thị thanh phân nhóm gọn (Tất cả | Truyện mạng | Sách & Văn học).
 * Props:
 *   activeGenre – string ('' nghĩa là "Tất cả")
 *   onSelect    – (genre: string) => void
 */
export default function GenreChips({ activeGenre, onSelect }) {
  const [genres, setGenres] = useState(() => normalizeGenreList(peekCache(GENRES_URL)))
  const [group, setGroup] = useState('all')

  useEffect(() => {
    let alive = true
    cachedGet(GENRES_URL, { ttl: GENRES_TTL })
      .then(data => { if (alive) setGenres(normalizeGenreList(data)) })
      .catch(() => { if (alive) setGenres([]) })
    return () => { alive = false }
  }, [])

  const { webnovel, book } = useMemo(() => partitionGenres(genres), [genres])
  const hasGroups = book.length > 0 && webnovel.length > 0

  useEffect(() => {
    if (!hasGroups || !activeGenre) return
    const activeIsBook = isBookGenre(activeGenre) || activeGenre === 'Cổ Điển' || activeGenre === 'Mưu Lược'
    if (group === 'webnovel' && activeIsBook) setGroup('book')
    else if (group === 'book' && !activeIsBook) setGroup('webnovel')
  }, [activeGenre, hasGroups, group])

  const visibleGenres = useMemo(() => {
    if (!hasGroups || group === 'all') return genres
    return group === 'book' ? book : webnovel
  }, [hasGroups, group, genres, book, webnovel])

  // Chip vừa chọn bị khuất một phần ở mép dải cuộn → cuộn ngang cho lộ hẳn
  // (chỉ cuộn trong dải chip, không kéo trang theo chiều dọc).
  const rowRef = useRef(null)
  useEffect(() => {
    const row = rowRef.current
    const chip = row?.querySelector('.hp-genre-chip.active')
    if (!row || !chip) return
    const pad = 24
    const r = row.getBoundingClientRect()
    const c = chip.getBoundingClientRect()
    let delta = 0
    if (c.left < r.left + pad) delta = c.left - r.left - pad
    else if (c.right > r.right - pad) delta = c.right - r.right + pad
    if (delta) row.scrollBy?.({ left: delta, behavior: 'smooth' })
  }, [activeGenre, group])

  if (genres.length === 0) return null

  return (
    <div style={{ marginBottom: 'var(--space-5, 24px)' }}>
      {hasGroups && (
        <div className="hp-genre-group-tabs" role="tablist" aria-label="Nhóm thể loại">
          {GROUP_TABS.map(t => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={group === t.key}
              className={`hp-genre-group-tab${group === t.key ? ' active' : ''}`}
              onClick={() => {
                if (group !== t.key) {
                  setGroup(t.key)
                  trackEvent('filter_apply', { filter_location: 'home', filter_group: t.key })
                }
              }}
            >
              {t.label}
              {t.key === 'book' && <span className="hp-genre-group-cnt">{book.length}</span>}
            </button>
          ))}
        </div>
      )}
      <div ref={rowRef} className="hp-genre-chips hp-stagger" role="group" aria-label="Lọc theo thể loại">
        <button
          type="button"
          className={`hp-genre-chip${!activeGenre ? ' active' : ''}`}
          aria-pressed={!activeGenre}
          onClick={() => {
            if (activeGenre) trackEvent('filter_apply', { filter_location: 'home', filter_genre: 'all', filter_group: group })
            onSelect('')
          }}
        >
          Tất cả
        </button>
        {visibleGenres.map(g => (
          <button
            type="button"
            key={g}
            className={`hp-genre-chip${activeGenre === g ? ' active' : ''}`}
            aria-pressed={activeGenre === g}
            onClick={() => {
              const next = activeGenre === g ? '' : g
              trackEvent('filter_apply', { filter_location: 'home', filter_genre: next || 'all', filter_group: group })
              onSelect(next)
            }}
          >
            {g}
          </button>
        ))}
      </div>
    </div>
  )
}
GenreChips.propTypes = {
  activeGenre: PropTypes.string,
  onSelect: PropTypes.func,
};
