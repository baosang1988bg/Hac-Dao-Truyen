import PropTypes from 'prop-types'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Search, ArrowUpDown, X, List } from 'lucide-react'
import Modal from './ui/Modal'
import { chapterType } from '../utils/propTypes'
import { chapterUrl, getChapNum } from '../utils/chapters'

const GROUP_SIZE = 100

const cleanTitle = (title) =>
  String(title || '').replace(/第\d+章\s*/, '').replace(/Chapter\s*\d+[\s:.]*/i, '').trim() || String(title || '')

/**
 * ReaderChapterDrawer — Mục lục nhanh ngay trong Reader (học từ TruyenOn / TruyenTrung).
 * Tái dùng mảng `chapters` đã tải sẵn, phân nhóm 100 chương để không lag truyện 2.000+ chương,
 * hỗ trợ tìm kiếm tức thì, đảo chiều, đánh dấu ✓ và tự cuộn tới chương đang đọc khi mở.
 */
export default function ReaderChapterDrawer({
  isOpen,
  onClose,
  slug,
  chapters = [],
  currentIndex = -1,
  ban = null,
  readChapters,
}) {
  const [search, setSearch] = useState('')
  const [sortDesc, setSortDesc] = useState(false)
  const initialGroup = currentIndex >= 0 ? Math.floor(currentIndex / GROUP_SIZE) : 0
  const [groupIdx, setGroupIdx] = useState(initialGroup)
  const activeRowRef = useRef(null)

  useEffect(() => {
    if (!isOpen) return
    setSearch('')
    setGroupIdx(currentIndex >= 0 ? Math.floor(currentIndex / GROUP_SIZE) : 0)
  }, [isOpen, currentIndex])

  const groupCount = Math.ceil(chapters.length / GROUP_SIZE)
  const groups = useMemo(() => {
    if (groupCount <= 1) return []
    const out = []
    for (let g = 0; g < groupCount; g++) {
      const start = g * GROUP_SIZE
      const end = Math.min(chapters.length, start + GROUP_SIZE)
      out.push({ index: g, label: `${start + 1}–${end}` })
    }
    return out
  }, [chapters.length, groupCount])

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (q) {
      const matched = chapters
        .map((chap, idx) => ({ chap, idx }))
        .filter(({ chap }) => {
          const t = String(chap.title || '').toLowerCase()
          const f = String(chap.filename || '').toLowerCase()
          const n = String(chap.number ?? chap.chapter_number ?? '')
          return t.includes(q) || f.includes(q) || n === q
        })
      return sortDesc ? matched.reverse().slice(0, 200) : matched.slice(0, 200)
    }
    const base = chapters.map((chap, idx) => ({ chap, idx }))
    const ordered = sortDesc ? [...base].reverse() : base
    if (groupCount <= 1) return ordered
    const safeGroup = Math.min(Math.max(0, groupIdx), groupCount - 1)
    const start = safeGroup * GROUP_SIZE
    return ordered.slice(start, start + GROUP_SIZE)
  }, [chapters, search, sortDesc, groupIdx, groupCount])

  // Tự cuộn tới chương hiện tại ngay sau khi drawer mở.
  useEffect(() => {
    if (!isOpen) return undefined
    const id = requestAnimationFrame(() => {
      activeRowRef.current?.scrollIntoView?.({ block: 'center', behavior: 'auto' })
    })
    return () => cancelAnimationFrame(id)
  }, [isOpen, groupIdx, sortDesc])

  if (!isOpen) return null

  return (
    <Modal
      onClose={onClose}
      ariaLabel="Mục lục chương"
      overlayStyle={{ background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(4px)', justifyContent: 'flex-start', alignItems: 'stretch', padding: 0 }}
      panelClassName="reader-toc-drawer"
      panelStyle={{
        width: 'min(380px, 90vw)',
        height: '100dvh',
        background: 'var(--reader-panel)',
        color: 'var(--reader-text)',
        display: 'flex',
        flexDirection: 'column',
        boxShadow: '8px 0 32px rgba(0,0,0,0.45)',
      }}
    >
      {({ requestClose }) => (
        <>
          <div className="reader-toc-drawer__head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '1rem' }}>
              <List size={18} aria-hidden="true" />
              <span>Mục lục ({chapters.length})</span>
            </div>
            <button
              type="button"
              className="reader-settings-sheet__close"
              onClick={requestClose}
              aria-label="Đóng mục lục"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          <div className="reader-toc-drawer__tools">
            <div className="reader-toc-drawer__search">
              <Search size={15} aria-hidden="true" className="reader-toc-drawer__search-icon" />
              <input
                type="text"
                inputMode="search"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Tìm số hoặc tên chương..."
                aria-label="Tìm chương trong mục lục"
                className="reader-toc-drawer__input"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Xoá từ khoá tìm chương"
                  className="reader-toc-drawer__clear"
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="reader-toc-drawer__sort"
              onClick={() => { setSortDesc(v => !v); setGroupIdx(0) }}
              aria-label={sortDesc ? 'Đang xếp mới đến cũ' : 'Đang xếp cũ đến mới'}
              title={sortDesc ? 'Mới → Cũ' : 'Cũ → Mới'}
            >
              <ArrowUpDown size={15} aria-hidden="true" />
              <span>{sortDesc ? 'Mới' : 'Cũ'}</span>
            </button>
          </div>

          {!search.trim() && groups.length > 0 && (
            <div className="reader-toc-drawer__groups" role="group" aria-label="Chọn khoảng chương">
              {groups.map(g => (
                <button
                  key={g.index}
                  type="button"
                  className={`reader-toc-drawer__group-btn${groupIdx === g.index ? ' is-active' : ''}`}
                  aria-pressed={groupIdx === g.index}
                  onClick={() => setGroupIdx(g.index)}
                >
                  {g.label}
                </button>
              ))}
            </div>
          )}

          <div className="reader-toc-drawer__list">
            {visibleItems.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '2rem 1rem', opacity: 0.65, fontSize: '0.9rem' }}>
                Không tìm thấy chương phù hợp.
              </div>
            ) : (
              visibleItems.map(({ chap, idx }) => {
                const isCurrent = idx === currentIndex
                const num = getChapNum(chap.title)
                const isRead = Boolean(
                  readChapters && (readChapters.has(chap.filename) || (num && readChapters.has(String(num)))),
                )
                return (
                  <Link
                    key={chap.filename || idx}
                    ref={isCurrent ? activeRowRef : undefined}
                    to={chapterUrl(slug, chap, ban)}
                    onClick={requestClose}
                    className={`reader-toc-drawer__item${isCurrent ? ' is-current' : ''}${isRead ? ' is-read' : ''}`}
                    aria-current={isCurrent ? 'page' : undefined}
                  >
                    <span className="reader-toc-drawer__num">{num ? `#${num}` : '✦'}</span>
                    <span className="reader-toc-drawer__title">{cleanTitle(chap.title)}</span>
                    {(isCurrent || isRead) && (
                      <span className="reader-toc-drawer__mark">
                        {isCurrent ? 'Đang đọc' : '✓'}
                      </span>
                    )}
                  </Link>
                )
              })
            )}
          </div>
        </>
      )}
    </Modal>
  )
}

ReaderChapterDrawer.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  slug: PropTypes.string.isRequired,
  chapters: PropTypes.arrayOf(chapterType),
  currentIndex: PropTypes.number,
  ban: PropTypes.string,
  readChapters: PropTypes.instanceOf(Set),
}
