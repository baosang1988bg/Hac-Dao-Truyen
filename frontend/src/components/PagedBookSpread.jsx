import PropTypes from 'prop-types'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Maximize2, Minimize2 } from 'lucide-react'
import { computePagedMetrics, computePaperEdges } from '../utils/typography'
import { DEFAULT_BOARD_PALETTE, extractBookBoardPalette } from '../utils/coverPalette'

/**
 * PagedBookSpread — Trình đọc lật trang kiểu sách bìa cứng 2 cột trực tiếp trên DOM
 * (học từ LaziBook .reader.book-fx.hard-cover.two):
 * - Desktop (>= 920px): mở 2 trang đối xứng có rãnh gáy sách ở giữa, viền bìa cứng pha màu
 *   trích từ ảnh bìa truyện, độ dày xấp giấy trái/phải đổi theo vị trí đọc, header chạy trang.
 * - Mobile/Tablet (< 920px): 1 trang full chiều cao, vuốt ngang hoặc chạm nút để lật trang.
 * - Dùng trực tiếp DOM (không iframe) nên Sửa Name, TTS, chọn văn bản, theme WCAG hoạt động nguyên vẹn.
 */
export default function PagedBookSpread({
  slug,
  coverUrl,
  novelTitle,
  chapterLabel,
  contentKey,
  hasPrevChapter,
  hasNextChapter,
  onPrevChapter,
  onNextChapter,
  onPageChange,
  onContentClick,
  onDoubleClick,
  onMouseUp,
  onTouchEnd,
  onCopy,
  contentRef,
  activeParagraph = -1,
  typographyStyle,
  viewportHeightOffset = 210,
  disabled = false,
  children,
}) {
  const stageRef = useRef(null)
  const flowRef = useRef(null)
  const touchSwipeRef = useRef(null)
  const turnTimerRef = useRef(null)
  const [stageSize, setStageSize] = useState({ width: 1024, height: 620 })
  const [pageIndex, setPageIndex] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [palette, setPalette] = useState(DEFAULT_BOARD_PALETTE)
  const [turnDir, setTurnDir] = useState('')
  const [isFullscreen, setIsFullscreen] = useState(false)

  // Trích màu bìa cứng từ ảnh bìa (cached localStorage, fallback vàng cổ điển).
  useEffect(() => {
    let alive = true
    extractBookBoardPalette(slug, coverUrl).then(p => {
      if (alive && p) setPalette(p)
    })
    return () => { alive = false }
  }, [slug, coverUrl])

  // Theo dõi kích thước vùng đọc sách bằng ResizeObserver.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return undefined
    const measure = () => {
      const rect = el.getBoundingClientRect()
      const vw = Math.max(280, Math.floor(rect.width))
      const offset = document.fullscreenElement === el ? 120 : viewportHeightOffset
      const vh = Math.max(360, Math.min(820, Math.floor((window.innerHeight || 820) - offset)))
      setStageSize(prev => (prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh }))
    }
    measure()
    const onFsChange = () => {
      setIsFullscreen(document.fullscreenElement === el)
      measure()
    }
    document.addEventListener('fullscreenchange', onFsChange)
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      window.addEventListener('resize', measure, { passive: true })
      return () => {
        ro.disconnect()
        window.removeEventListener('resize', measure)
        document.removeEventListener('fullscreenchange', onFsChange)
      }
    }
    window.addEventListener('resize', measure, { passive: true })
    return () => {
      window.removeEventListener('resize', measure)
      document.removeEventListener('fullscreenchange', onFsChange)
    }
  }, [viewportHeightOffset])

  const metrics = computePagedMetrics({
    containerWidth: stageSize.width,
    containerHeight: stageSize.height,
  })

  // Đổi chương → quay về trang đầu (trang 0).
  useEffect(() => {
    setPageIndex(0)
  }, [contentKey])

  // Đo tổng số trang thực tế sau khi trình duyệt chia cột CSS Multi-Column.
  const recalcPages = useCallback(() => {
    const el = flowRef.current
    if (!el) return
    const sw = el.scrollWidth || 0
    const pages = Math.max(1, Math.ceil((sw + metrics.columnGap - 4) / metrics.stepPx))
    setTotalPages(pages)
    setPageIndex(prev => Math.min(prev, pages - 1))
  }, [metrics.columnGap, metrics.stepPx])

  useLayoutEffect(() => {
    recalcPages()
    const raf1 = requestAnimationFrame(() => recalcPages())
    const timer = setTimeout(recalcPages, 180)
    return () => {
      cancelAnimationFrame(raf1)
      clearTimeout(timer)
    }
  }, [recalcPages, contentKey, typographyStyle, stageSize.width, stageSize.height])

  // Báo tiến độ trang ra Reader (cập nhật thanh tiến độ + đánh dấu đã đọc khi tới trang cuối).
  useEffect(() => {
    onPageChange?.(pageIndex, totalPages)
  }, [pageIndex, totalPages, onPageChange])

  // TTS đang đọc đoạn activeParagraph → tự lật tới trang chứa đoạn đó.
  useEffect(() => {
    if (activeParagraph < 0 || !flowRef.current) return
    const nodes = flowRef.current.querySelectorAll('.reader-p')
    const target = nodes[activeParagraph]
    if (!target) return
    const offsetLeft = target.offsetLeft || 0
    const targetPage = Math.max(0, Math.min(totalPages - 1, Math.floor(offsetLeft / metrics.stepPx)))
    if (targetPage !== pageIndex) setPageIndex(targetPage)
  }, [activeParagraph, metrics.stepPx, pageIndex, totalPages])

  const pulseTurn = useCallback((dir) => {
    setTurnDir(dir)
    if (turnTimerRef.current) clearTimeout(turnTimerRef.current)
    turnTimerRef.current = setTimeout(() => { turnTimerRef.current = null; setTurnDir('') }, 260)
  }, [])

  useEffect(() => () => { if (turnTimerRef.current) clearTimeout(turnTimerRef.current) }, [])

  const goNextPage = useCallback((method = 'button') => {
    if (pageIndex < totalPages - 1) {
      pulseTurn('next')
      setPageIndex(p => Math.min(totalPages - 1, p + 1))
      return
    }
    if (hasNextChapter) onNextChapter?.(method)
  }, [pageIndex, totalPages, hasNextChapter, onNextChapter, pulseTurn])

  const goPrevPage = useCallback((method = 'button') => {
    if (pageIndex > 0) {
      pulseTurn('prev')
      setPageIndex(p => Math.max(0, p - 1))
      return
    }
    if (hasPrevChapter) onPrevChapter?.(method)
  }, [pageIndex, hasPrevChapter, onPrevChapter, pulseTurn])

  const canFullscreen = typeof document !== 'undefined' && Boolean(document.fullscreenEnabled)
  const toggleFullscreen = useCallback(() => {
    const el = stageRef.current
    if (!el || typeof document === 'undefined') return
    if (document.fullscreenElement === el) {
      document.exitFullscreen?.().catch(() => {})
    } else {
      el.requestFullscreen?.().catch(() => {})
    }
  }, [])

  // Chạm/click vào mép trái hoặc mép phải của trang sách → lật trang tự nhiên (không cản bôi đen chữ).
  const handleShellClick = useCallback((e) => {
    if (e.target?.closest?.('a, button, input, textarea, select, [role="button"], .reader-book-footer')) return
    const sel = typeof window !== 'undefined' && window.getSelection && String(window.getSelection()).trim()
    if (sel) return
    const rect = e.currentTarget.getBoundingClientRect()
    const relX = (e.clientX - rect.left) / Math.max(1, rect.width)
    if (relX <= 0.1) {
      goPrevPage('margin_click')
      return
    }
    if (relX >= 0.9) {
      goNextPage('margin_click')
    }
  }, [goPrevPage, goNextPage])

  // Phím mũi tên / PageUp / PageDown lật trang trước khi chuyển chương.
  useEffect(() => {
    if (disabled) return undefined
    const onKey = (e) => {
      if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      const tag = e.target?.tagName
      if (e.target?.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault()
        goNextPage('key')
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        goPrevPage('key')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [disabled, goNextPage, goPrevPage])

  // Vuốt ngang trên cảm ứng để lật trang mượt mà.
  const handleTouchStart = (e) => {
    if (e.touches.length !== 1) return
    const t = e.touches[0]
    touchSwipeRef.current = { x: t.clientX, y: t.clientY, time: Date.now() }
  }
  const handleTouchEndWrap = (e) => {
    onTouchEnd?.(e)
    const start = touchSwipeRef.current
    touchSwipeRef.current = null
    if (!start || !e.changedTouches?.[0]) return
    const sel = typeof window !== 'undefined' && window.getSelection && String(window.getSelection()).trim()
    if (sel) return
    const t = e.changedTouches[0]
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    const dt = Date.now() - start.time
    if (dt < 500 && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (dx < 0) goNextPage('swipe')
      else goPrevPage('swipe')
    }
  }

  // Gắn cả ref nội bộ và ref từ Reader lên cùng phần tử flow.
  const setFlowRefs = useCallback((node) => {
    flowRef.current = node
    if (typeof contentRef === 'function') contentRef(node)
    else if (contentRef && typeof contentRef === 'object') contentRef.current = node
  }, [contentRef])

  const edges = computePaperEdges(pageIndex, totalPages)
  const leftPageNum = metrics.isSpread ? pageIndex * 2 + 1 : pageIndex + 1
  const rightPageNum = metrics.isSpread ? pageIndex * 2 + 2 : null
  const totalBookPages = metrics.isSpread ? totalPages * 2 : totalPages

  return (
    <div
      ref={stageRef}
      className={`reader-book-stage${metrics.isSpread ? ' is-spread' : ' is-single'}${isFullscreen ? ' is-fullscreen' : ''}`}
      data-turn={turnDir || undefined}
    >
      <div
        className="reader-book-shell"
        style={{
          '--book-board': palette.board,
          '--book-board-edge': palette.edge,
          '--book-board-dim': palette.dim,
          '--paper-left': `${edges.leftPx}px`,
          '--paper-right': `${edges.rightPx}px`,
          '--book-pad-x': `${metrics.padX}px`,
        }}
        onClick={handleShellClick}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEndWrap}
      >
        {/* Đầu trang chạy kiểu sách in (folio) */}
        <div className="reader-book-folios" aria-hidden="true">
          <span className="reader-book-folio reader-book-folio--left">
            <span className="reader-book-folio__num">{leftPageNum}</span>
            <span className="reader-book-folio__sep">|</span>
            <span className="reader-book-folio__label">{novelTitle || 'Hắc Đạo Truyện'}</span>
          </span>
          {metrics.isSpread && (
            <span className="reader-book-folio reader-book-folio--right">
              <span className="reader-book-folio__label">{chapterLabel}</span>
              <span className="reader-book-folio__sep">|</span>
              <span className="reader-book-folio__num">{rightPageNum}</span>
            </span>
          )}
        </div>

        {/* Rãnh gáy sách ở giữa khi mở 2 trang */}
        {metrics.isSpread && <div className="reader-book-spine" aria-hidden="true" />}

        <div
          className="reader-paged-viewport"
          style={{
            width: `${metrics.innerWidth}px`,
            height: `${metrics.viewportHeight}px`,
          }}
        >
          <div
            ref={setFlowRefs}
            className="reader-content reader-paged-flow"
            onClick={onContentClick}
            onDoubleClick={onDoubleClick}
            onMouseUp={onMouseUp}
            onCopy={onCopy}
            style={{
              ...typographyStyle,
              height: `${metrics.viewportHeight}px`,
              columnWidth: `${metrics.columnWidth}px`,
              columnGap: `${metrics.columnGap}px`,
              transform: `translate3d(-${pageIndex * metrics.stepPx}px, 0, 0)`,
            }}
          >
            {children}
          </div>
        </div>

        {/* Điều hướng trang gọn ở chân sách */}
        <div className="reader-book-footer">
          <button
            type="button"
            className="reader-book-turn"
            onClick={() => goPrevPage('button')}
            disabled={pageIndex === 0 && !hasPrevChapter}
            aria-label={pageIndex === 0 ? 'Chương trước' : 'Trang trước'}
          >
            <ChevronLeft size={18} aria-hidden="true" />
            <span>{pageIndex === 0 ? 'Chương trước' : 'Trang trước'}</span>
          </button>

          <span className="reader-book-page-indicator" aria-live="polite">
            {metrics.isSpread
              ? `Trang ${leftPageNum}–${Math.min(rightPageNum, totalBookPages)} / ${totalBookPages}`
              : `Trang ${pageIndex + 1} / ${totalPages}`}
            {canFullscreen && (
              <button
                type="button"
                className="reader-book-fs-btn"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? 'Thoát toàn màn hình' : 'Đọc toàn màn hình'}
                title={isFullscreen ? 'Thoát toàn màn hình' : 'Đọc toàn màn hình'}
              >
                {isFullscreen ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
              </button>
            )}
          </span>

          <button
            type="button"
            className="reader-book-turn"
            onClick={() => goNextPage('button')}
            disabled={pageIndex >= totalPages - 1 && !hasNextChapter}
            aria-label={pageIndex >= totalPages - 1 ? 'Chương tiếp' : 'Trang sau'}
          >
            <span>{pageIndex >= totalPages - 1 ? 'Chương tiếp' : 'Trang sau'}</span>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}

PagedBookSpread.propTypes = {
  slug: PropTypes.string.isRequired,
  coverUrl: PropTypes.string,
  novelTitle: PropTypes.string,
  chapterLabel: PropTypes.string,
  contentKey: PropTypes.string,
  hasPrevChapter: PropTypes.bool,
  hasNextChapter: PropTypes.bool,
  onPrevChapter: PropTypes.func,
  onNextChapter: PropTypes.func,
  onPageChange: PropTypes.func,
  onContentClick: PropTypes.func,
  onDoubleClick: PropTypes.func,
  onMouseUp: PropTypes.func,
  onTouchEnd: PropTypes.func,
  onCopy: PropTypes.func,
  contentRef: PropTypes.oneOfType([PropTypes.func, PropTypes.object]),
  activeParagraph: PropTypes.number,
  typographyStyle: PropTypes.object,
  viewportHeightOffset: PropTypes.number,
  disabled: PropTypes.bool,
  children: PropTypes.node,
}
