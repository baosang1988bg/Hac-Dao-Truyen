import PropTypes from 'prop-types'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  History, BookOpen, BookMarked, Search, MoreVertical, CheckCircle2, Undo2, Trash2, Heart, LogIn, Loader2, RefreshCw, Home,
  Eraser, X,
} from 'lucide-react'
import NovelCover from '../components/NovelCover'
import Modal from '../components/ui/Modal'
import api from '../api'
import userApi from '../userApi'
import { useAuth } from '../context/useAuth'
import useDocumentTitle from '../hooks/useDocumentTitle'
import useHistorySyncVersion from '../hooks/useHistorySyncVersion'
import { fetchNovelsBySlugsBatch } from '../utils/novelsApi'
import { getAllHistory, fmtChapterLabel, removeHistoryEntry, getReadChapters } from '../utils/readingHistory'
import { continueReadingUrl } from '../utils/chapters'
import { fmtTimeAgo, novelDisplayTitle } from '../utils/format'
import {
  fetchHistory, applyHistoryItemsLocally, setHistoryFinished, removeHistoryOnServer, purgeHistoryEverywhere,
} from '../utils/historySyncClient'
import { serverItemToCard, readProgress, filterCards, chapterLabel } from '../utils/historyView'
import { trackEvent } from '../utils/analytics'
import { staggerIndex } from '../utils/motion'
import '../styles/library-epub.css'

const PAGE_LIMIT = 24
const UNDO_MS = 6000
const TABS = [
  { key: 'reading', label: 'Đang đọc' },
  { key: 'finished', label: 'Đã đọc xong' },
  { key: 'following', label: 'Đang theo dõi' },
]
const EMPTY_LIST = { items: null, nextBefore: null, loading: false, error: null, unavailable: false, authRequired: false }

// Lịch sử máy này → thẻ (khách, hoặc dự phòng). title/cover có thể thiếu ở dữ liệu cũ.
function localCards() {
  return getAllHistory().map(h => ({
    slug: h.slug,
    chapter: h.chapter,
    timestamp: h.timestamp,
    ban: h.ban || null,
    novel: { slug: h.slug, title: h.title || h.slug, cover_url: h.cover_url || '', title_is_slug: !h.title },
    chaptersRead: getReadChapters(h.slug).size,
    chapterCount: 0,
    finished: false,
    finishedAt: null,
    local: true,
  }))
}

/**
 * Trang /lich-su — Lịch sử đọc.
 * - Đã đăng nhập: tab Đang đọc / Đã đọc xong (GET /user/history?status=…,
 *   "Tải thêm" theo next_before) / Đang theo dõi (bookmark). Menu từng thẻ:
 *   Đọc tiếp, Đánh dấu đã đọc xong / Bỏ đánh dấu, Xoá khỏi lịch sử (hoàn tác
 *   trong 6 giây — chỉ gửi DELETE khi hết hạn hoàn tác), Xoá hẳn khỏi tài khoản
 *   (hộp xác nhận → DELETE ?purge=1: xoá tiến độ + dấu ✓, máy khác nhận "bia mộ"
 *   khi đồng bộ và xoá theo).
 * - 401 (phiên hết hạn/bị thu hồi) → thôi quay, hiện lời mời đăng nhập lại.
 * - Khách: lịch sử trên máy này + lời mời đăng nhập để đồng bộ.
 * Ô tìm kiếm lọc trong danh sách ĐÃ TẢI (không gọi thêm API).
 */
export default function HistoryPage() {
  useDocumentTitle('Lịch sử đọc')
  const { user, openLogin } = useAuth()
  const userId = user?.id ?? null
  const loggedIn = userId != null
  const [tab, setTab] = useState('reading')
  const [query, setQuery] = useState('')
  const [lists, setLists] = useState({ reading: EMPTY_LIST, finished: EMPTY_LIST, following: EMPTY_LIST })
  const [guestItems, setGuestItems] = useState(() => localCards())
  const [toast, setToast] = useState(null) // { text, undo?: fn }
  const pendingRef = useRef(null) // xoá đang chờ hết hạn hoàn tác
  const syncVersion = useHistorySyncVersion()
  const searchId = useId()

  const patchList = useCallback((key, patch) => {
    setLists(prev => ({ ...prev, [key]: { ...prev[key], ...(typeof patch === 'function' ? patch(prev[key]) : patch) } }))
  }, [])

  // ── Tải danh sách theo tab ──────────────────────────────────────────────
  const loadHistory = useCallback(async (key, { more = false, before = null } = {}) => {
    patchList(key, { loading: true, error: null })
    try {
      const res = await fetchHistory({ status: key, limit: PAGE_LIMIT, before: more ? before : null })
      applyHistoryItemsLocally(res.items)
      const localBySlug = new Map(getAllHistory().map(h => [h.slug, h]))
      const cards = res.items.map(it => serverItemToCard(it, localBySlug)).filter(Boolean)
      patchList(key, prev => ({
        items: more && prev.items ? [...prev.items, ...cards.filter(c => !prev.items.some(p => p.slug === c.slug))] : cards,
        nextBefore: res.next_before,
        unavailable: res.unavailable,
        loading: false,
      }))
    } catch (err) {
      // Phiên hết hạn → thôi quay + mời đăng nhập (AuthContext thường cũng đưa về chế độ khách).
      if (err?.response?.status === 401) { patchList(key, { loading: false, authRequired: true }); return }
      patchList(key, { loading: false, error: 'Không tải được lịch sử đọc. Kiểm tra kết nối rồi thử lại.' })
    }
  }, [patchList])

  const loadFollowing = useCallback(async () => {
    patchList('following', { loading: true, error: null })
    try {
      const { data } = await userApi.get('/user/bookmarks')
      const bookmarks = Array.isArray(data) ? data : []
      const novels = await fetchNovelsBySlugsBatch(userApi, bookmarks.map(b => b.slug))
      const localBySlug = new Map(getAllHistory().map(h => [h.slug, h]))
      const cards = bookmarks.map(b => {
        const novel = novels.get(b.slug)
        if (!novel) return null
        const local = localBySlug.get(b.slug)
        return {
          slug: b.slug,
          chapter: local?.chapter ?? null,
          timestamp: local?.timestamp || 0,
          ban: local?.ban || null,
          novel,
          chaptersRead: 0,
          chapterCount: Number(novel.chapter_count) || 0,
          finished: false,
          finishedAt: null,
          following: true,
        }
      }).filter(Boolean)
      patchList('following', { items: cards, nextBefore: null, loading: false })
    } catch (err) {
      if (err?.response?.status === 401) { patchList('following', { loading: false, authRequired: true }); return }
      patchList('following', { loading: false, error: 'Không tải được danh sách theo dõi. Vui lòng thử lại.' })
    }
  }, [patchList])

  // Đổi tài khoản → bỏ dữ liệu cũ.
  useEffect(() => {
    setLists({ reading: EMPTY_LIST, finished: EMPTY_LIST, following: EMPTY_LIST })
  }, [userId])

  useEffect(() => {
    if (!loggedIn) return
    const cur = lists[tab]
    if (cur.items !== null || cur.loading || cur.error || cur.authRequired) return
    if (tab === 'following') loadFollowing()
    else loadHistory(tab)
  }, [loggedIn, tab, lists, loadHistory, loadFollowing])

  // Khách: đọc lại lịch sử máy này khi có thay đổi (xoá, đồng bộ) + bổ sung tên/bìa thiếu.
  useEffect(() => {
    if (loggedIn) return undefined
    const cards = localCards()
    setGuestItems(cards)
    const missing = cards.filter(c => c.novel.title_is_slug).map(c => c.slug)
    if (!missing.length) return undefined
    let alive = true
    const controller = new AbortController()
    fetchNovelsBySlugsBatch(api, missing, { signal: controller.signal })
      .then(map => {
        if (!alive) return
        setGuestItems(prev => prev.map(c => (map.get(c.slug) ? { ...c, novel: map.get(c.slug) } : c)))
      })
      .catch(() => { /* giữ tên tạm từ slug */ })
    return () => { alive = false; controller.abort() }
  }, [loggedIn, syncVersion])

  // ── Xoá có hoàn tác ─────────────────────────────────────────────────────
  const commitRemoval = useCallback(async (p) => {
    if (!p || p.done) return
    p.done = true
    clearTimeout(p.timer)
    removeHistoryEntry(p.card.slug) // máy này
    if (!p.loggedIn) return
    try {
      await removeHistoryOnServer(p.card.slug)
      trackEvent('history_remove', { novel_slug: p.card.slug })
    } catch (err) {
      if (err?.response?.status === 404) return // server chưa có tiến độ truyện này — coi như xong
      // Lỗi → trả thẻ về danh sách + báo.
      patchList(p.tab, prev => ({ items: prev.items ? insertAt(prev.items, p.index, p.card) : prev.items }))
      setToast({ text: 'Không xoá được khỏi lịch sử trên tài khoản. Vui lòng thử lại.' })
    }
  }, [patchList])

  // Rời trang khi đang chờ hoàn tác → xoá luôn (người dùng đã bấm xoá).
  useEffect(() => () => { commitRemoval(pendingRef.current) }, [commitRemoval])

  useEffect(() => {
    if (!toast || toast.undo) return undefined
    const t = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(t)
  }, [toast])

  const removeCard = (card) => {
    commitRemoval(pendingRef.current) // xoá trước đó (nếu còn chờ) → chốt luôn
    const key = loggedIn ? tab : 'guest'
    const source = loggedIn ? (lists[tab].items || []) : guestItems
    const index = source.findIndex(c => c.slug === card.slug)
    if (loggedIn) patchList(tab, prev => ({ items: (prev.items || []).filter(c => c.slug !== card.slug) }))
    else setGuestItems(prev => prev.filter(c => c.slug !== card.slug))
    const p = { card, tab: key, index, loggedIn, done: false, timer: null }
    p.timer = setTimeout(() => {
      commitRemoval(p)
      if (pendingRef.current === p) pendingRef.current = null
      setToast(t => (t?.pending === p ? null : t))
    }, UNDO_MS)
    pendingRef.current = p
    const title = novelDisplayTitle(card.novel)
    setToast({
      pending: p,
      text: `Đã xoá "${title}" khỏi lịch sử đọc.`,
      undo: () => {
        if (p.done) return
        p.done = true
        clearTimeout(p.timer)
        if (pendingRef.current === p) pendingRef.current = null
        if (p.loggedIn) patchList(p.tab, prev => ({ items: insertAt(prev.items || [], p.index, card) }))
        else setGuestItems(prev => insertAt(prev, p.index, card))
        setToast(null)
      },
    })
  }

  const toggleFinished = async (card) => {
    const next = !card.finishedAt
    const fromTab = tab
    const otherTab = fromTab === 'finished' ? 'reading' : 'finished'
    const index = (lists[fromTab].items || []).findIndex(c => c.slug === card.slug)
    patchList(fromTab, prev => ({ items: (prev.items || []).filter(c => c.slug !== card.slug) }))
    try {
      await setHistoryFinished(card.slug, next)
      trackEvent('history_finish', { novel_slug: card.slug, finished: next })
      // Tab kia tải lại khi mở (thứ tự theo thời gian do server quyết).
      patchList(otherTab, EMPTY_LIST)
      setToast({ text: next ? `Đã chuyển "${novelDisplayTitle(card.novel)}" sang Đã đọc xong.` : `Đã đưa "${novelDisplayTitle(card.novel)}" về Đang đọc.` })
    } catch {
      patchList(fromTab, prev => ({ items: insertAt(prev.items || [], index, card) }))
      setToast({ text: 'Không cập nhật được trạng thái. Vui lòng thử lại.' })
    }
  }

  // ── Xoá hẳn khỏi tài khoản (đã xác nhận trong hộp — không hoàn tác) ────────
  const [purgeCard, setPurgeCard] = useState(null)
  const [purging, setPurging] = useState(false)
  const confirmPurge = async () => {
    const card = purgeCard
    if (!card || purging) return
    setPurging(true)
    try {
      await purgeHistoryEverywhere(card.slug)
      trackEvent('history_purge', { novel_slug: card.slug })
      for (const key of ['reading', 'finished']) {
        patchList(key, prev => ({ items: prev.items ? prev.items.filter(c => c.slug !== card.slug) : prev.items }))
      }
      setToast({ text: `Đã xoá hẳn "${novelDisplayTitle(card.novel)}" khỏi tài khoản.` })
      setPurgeCard(null)
    } catch (err) {
      setToast({
        text: err?.response?.status === 401
          ? 'Phiên đăng nhập đã hết hạn — đăng nhập lại để xoá.'
          : 'Không xoá được khỏi tài khoản. Vui lòng thử lại.',
      })
      setPurgeCard(null)
    } finally {
      setPurging(false)
    }
  }

  // ── Hiển thị ────────────────────────────────────────────────────────────
  const current = loggedIn ? lists[tab] : null
  const shown = useMemo(() => {
    const base = loggedIn ? lists[tab].items : (tab === 'reading' ? guestItems : [])
    return base ? filterCards(base, query) : null
  }, [loggedIn, lists, tab, guestItems, query])

  return (
    <div className="container animate-fade-in library-page history-page" data-track-section="history">
      <div className="hd-page-head">
        <h1 className="page-title">
          <History size={24} style={{ color: 'var(--accent)' }} aria-hidden="true" /> Lịch sử đọc
        </h1>
        <p className="page-subtitle">
          {loggedIn
            ? 'Đồng bộ theo tài khoản — đọc ở máy nào cũng thấy ở đây.'
            : 'Đang lưu trên trình duyệt này.'}
        </p>
      </div>

      {!loggedIn && (
        <div className="glass-panel history-invite">
          <span>Đăng nhập để đồng bộ lịch sử giữa các thiết bị và đánh dấu truyện đã đọc xong.</span>
          <button type="button" className="btn btn-primary" onClick={() => openLogin('Đăng nhập để đồng bộ lịch sử đọc')}>
            <LogIn size={16} aria-hidden="true" /> Đăng nhập
          </button>
        </div>
      )}

      <div className="history-tabs" role="tablist" aria-label="Lọc lịch sử đọc">
        {TABS.map(t => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`history-tab-${t.key}`}
            aria-selected={tab === t.key}
            aria-controls="history-panel"
            className="epub-filter-chip history-tabs__tab"
            aria-pressed={tab === t.key}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="history-search">
        <Search size={16} aria-hidden="true" className="history-search__icon" />
        <label htmlFor={searchId} className="sr-only">Tìm trong danh sách đã tải</label>
        <input
          id={searchId}
          type="search"
          className="input-field"
          placeholder="Tìm trong danh sách đã tải..."
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      </div>

      <div id="history-panel" role="tabpanel" aria-labelledby={`history-tab-${tab}`} aria-busy={Boolean(current?.loading)}>
        {!loggedIn && tab !== 'reading' ? (
          <EmptyState
            icon={tab === 'following' ? Heart : CheckCircle2}
            title={tab === 'following' ? 'Theo dõi truyện cần tài khoản' : 'Đánh dấu "đã đọc xong" cần tài khoản'}
            text="Đăng nhập để theo dõi truyện, đánh dấu truyện đã đọc xong và xem lịch sử trên mọi thiết bị."
            action={(
              <button type="button" className="btn btn-primary" onClick={() => openLogin('Đăng nhập để đồng bộ lịch sử đọc')}>
                <LogIn size={16} aria-hidden="true" /> Đăng nhập
              </button>
            )}
          />
        ) : current?.authRequired ? (
          <EmptyState
            icon={LogIn}
            title="Phiên đăng nhập đã hết hạn"
            text="Đăng nhập lại để xem lịch sử đọc đồng bộ theo tài khoản."
            action={(
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => { patchList(tab, EMPTY_LIST); openLogin('Đăng nhập để xem lịch sử đọc') }}
              >
                <LogIn size={16} aria-hidden="true" /> Đăng nhập
              </button>
            )}
          />
        ) : current?.error ? (
          <div className="glass-panel hd-error-block" role="alert" style={{ padding: '2rem 1rem' }}>
            <div className="hd-error-block__desc">{current.error}</div>
            <button type="button" className="btn btn-secondary" onClick={() => patchList(tab, EMPTY_LIST)}>
              <RefreshCw size={15} aria-hidden="true" /> Thử lại
            </button>
          </div>
        ) : shown === null ? (
          <div role="status" aria-label="Đang tải lịch sử đọc">
            {[0, 1, 2].map(i => <span key={i} className="hd-skel library-skel__row" />)}
          </div>
        ) : shown.length === 0 ? (
          query ? (
            <p className="history-note">Không có truyện nào khớp “{query}” trong danh sách đã tải.</p>
          ) : (
            <EmptyForTab tab={tab} loggedIn={loggedIn} />
          )
        ) : (
          <>
            {loggedIn && tab === 'finished' && current.unavailable && (
              <p className="history-note">Máy chủ chưa bật tính năng đánh dấu đã đọc xong — danh sách có thể chưa đầy đủ.</p>
            )}
            <ul className="library-list history-list">
              {shown.map((card, i) => (
                <li key={card.slug} className="hd-reveal" style={{ '--i': staggerIndex(i) }}>
                  <HistoryCard
                    card={card}
                    tab={tab}
                    loggedIn={loggedIn}
                    unavailable={Boolean(current?.unavailable)}
                    onRemove={removeCard}
                    onPurge={setPurgeCard}
                    onToggleFinished={toggleFinished}
                  />
                </li>
              ))}
            </ul>
            {loggedIn && current.nextBefore && !query && (
              <button
                type="button"
                className="btn btn-secondary history-more"
                onClick={() => loadHistory(tab, { more: true, before: current.nextBefore })}
                disabled={current.loading}
              >
                {current.loading ? <Loader2 size={15} className="spin" aria-hidden="true" /> : null} Tải thêm
              </button>
            )}
          </>
        )}
      </div>

      {purgeCard && (
        <PurgeDialog
          title={novelDisplayTitle(purgeCard.novel)}
          busy={purging}
          onCancel={() => { if (!purging) setPurgeCard(null) }}
          onConfirm={confirmPurge}
        />
      )}

      {toast && (
        <div className="history-toast glass-panel" role="status" aria-live="polite">
          <span>{toast.text}</span>
          {toast.undo && (
            <button type="button" className="btn btn-secondary history-toast__undo" onClick={toast.undo}>
              <Undo2 size={15} aria-hidden="true" /> Hoàn tác
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function insertAt(list, index, item) {
  const next = list.filter(c => c.slug !== item.slug)
  const i = index >= 0 && index <= next.length ? index : 0
  next.splice(i, 0, item)
  return next
}

function PurgeDialog({ title, busy, onCancel, onConfirm }) {
  return (
    <Modal
      onClose={onCancel}
      ariaLabel="Xoá hẳn khỏi tài khoản"
      variant="sheet"
      panelClassName="glass-panel request-novel-modal logout-dialog history-purge-dialog"
    >
      {({ requestClose }) => (
        <div>
          <button type="button" className="request-novel-modal__close" onClick={requestClose} disabled={busy} aria-label="Đóng">
            <X size={20} aria-hidden="true" />
          </button>
          <div className="request-novel-modal__header">
            <span className="request-novel-modal__badge" aria-hidden="true">
              <Eraser size={17} color="white" />
            </span>
            <h2 className="request-novel-modal__title">Xoá hẳn khỏi tài khoản?</h2>
          </div>
          <p className="request-novel-modal__text">
            Tiến độ đọc và các dấu ✓ chương đã đọc của “{title}” sẽ bị xoá khỏi tài khoản và mọi thiết bị
            đang đăng nhập. Không thể hoàn tác.
          </p>
          <div className="logout-dialog__actions">
            <button type="button" className="btn btn-secondary" onClick={requestClose} disabled={busy}>Huỷ</button>
            <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={busy} data-action="confirm-purge">
              {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Eraser size={15} aria-hidden="true" />}
              Xoá hẳn
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}
PurgeDialog.propTypes = {
  title: PropTypes.string.isRequired,
  busy: PropTypes.bool,
  onCancel: PropTypes.func.isRequired,
  onConfirm: PropTypes.func.isRequired,
}

function EmptyState({ icon: Icon, title, text, action }) {
  return (
    <div className="glass-panel hd-empty">
      <div className="hd-empty__icon"><Icon size={30} aria-hidden="true" /></div>
      <div className="hd-empty__title">{title}</div>
      <p className="hd-empty__text">{text}</p>
      {action && <div className="hd-empty__actions">{action}</div>}
    </div>
  )
}
EmptyState.propTypes = {
  icon: PropTypes.elementType.isRequired,
  title: PropTypes.string.isRequired,
  text: PropTypes.string.isRequired,
  action: PropTypes.node,
}

function EmptyForTab({ tab, loggedIn }) {
  if (tab === 'finished') {
    return (
      <EmptyState
        icon={CheckCircle2}
        title="Chưa có truyện nào đọc xong"
        text='Truyện bạn đọc hết (hoặc tự đánh dấu "đã đọc xong" trong menu ⋮ của mỗi truyện) sẽ nằm ở đây.'
      />
    )
  }
  if (tab === 'following') {
    return (
      <EmptyState
        icon={Heart}
        title="Chưa theo dõi truyện nào"
        text="Bấm “Theo dõi” ở trang truyện để nhận chương mới và tìm lại nhanh tại đây."
        action={<Link to="/" className="btn btn-primary"><Home size={16} aria-hidden="true" /> Về Trang chủ</Link>}
      />
    )
  }
  return (
    <EmptyState
      icon={BookOpen}
      title="Chưa có lịch sử đọc"
      text={loggedIn
        ? 'Bắt đầu đọc một truyện — tiến độ sẽ tự lưu vào tài khoản để bạn đọc tiếp trên bất kỳ thiết bị nào.'
        : 'Bắt đầu đọc một truyện — tiến độ sẽ tự lưu trên trình duyệt này.'}
      action={<Link to="/" className="btn btn-primary"><Home size={16} aria-hidden="true" /> Về Trang chủ</Link>}
    />
  )
}
EmptyForTab.propTypes = {
  tab: PropTypes.string.isRequired,
  loggedIn: PropTypes.bool,
}

function HistoryCard({ card, tab, loggedIn, unavailable, onRemove, onPurge, onToggleFinished }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const rootRef = useRef(null)
  const btnRef = useRef(null)
  const menuId = useId()
  const title = novelDisplayTitle({ ...card.novel, title: card.novel.title_is_slug ? '' : card.novel.title, slug: card.slug })
  const isEpub = card.chapter === 'EPUB'
  const hasChapter = card.chapter !== null && card.chapter !== undefined && card.chapter !== ''
  const readUrl = isEpub
    ? `/novel/${card.slug}/epub-reader`
    : hasChapter ? continueReadingUrl(card.slug, card.chapter, card.ban) : `/novel/${card.slug}`
  const label = hasChapter ? chapterLabel(card.chapter, fmtChapterLabel) : ''
  const ago = card.timestamp > 0 ? fmtTimeAgo(Math.floor(card.timestamp / 1000)) : ''
  const progress = card.local || card.following ? null : readProgress(card.chaptersRead, card.chapterCount, { unavailable })
  // Đọc xong TỰ ĐỘNG (truyện hoàn thành + đọc đủ chương) không bỏ đánh dấu được.
  const canToggleFinish = loggedIn && !unavailable && !card.following && !(card.finished && !card.finishedAt)
  const canRemove = !card.following
  // Xoá hẳn chỉ có nghĩa với tiến độ trên tài khoản (thẻ từ server).
  const canPurge = loggedIn && !card.following && !card.local

  useEffect(() => {
    if (!menuOpen) return undefined
    const onDown = (e) => { if (!rootRef.current?.contains(e.target)) setMenuOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') { setMenuOpen(false); btnRef.current?.focus() } }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  return (
    <div className="glass-panel library-card history-card" data-slug={card.slug}>
      <Link to={`/novel/${card.slug}`} className="library-card__cover-link" aria-label={`Xem ${title}`}>
        <NovelCover novel={{ ...card.novel, title }} size="sm" />
      </Link>
      <div className="library-card__body">
        {card.finished && (
          <span className="library-card__recent history-card__done">
            <CheckCircle2 size={12} aria-hidden="true" /> ĐÃ ĐỌC XONG
          </span>
        )}
        <Link to={`/novel/${card.slug}`} className="library-card__title-link">
          <div className="library-card__title">{title}</div>
        </Link>
        <div className="library-card__progress">
          {card.following
            ? (hasChapter ? `Đang đọc: ${label}` : (card.chapterCount > 0 ? `${card.chapterCount} chương` : 'Chưa đọc'))
            : [label, ago].filter(Boolean).join(' · ')}
        </div>
        {progress && (
          <>
            <div
              className="library-card__bar"
              role="progressbar"
              aria-label={`Đã đọc ${progress.read} trên ${progress.total} chương`}
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-valuenow={progress.read}
            >
              <span className="library-card__bar-fill" style={{ '--p': `${Math.max(progress.percent, 2)}%` }} />
            </div>
            <div className="history-card__count">Đã đọc {progress.read}/{progress.total} chương</div>
          </>
        )}
      </div>
      <div className="history-card__actions" ref={rootRef}>
        <Link to={readUrl} className="btn btn-primary library-card__action" aria-label={`${hasChapter ? 'Đọc tiếp' : 'Xem'} ${title}`}>
          {isEpub ? <BookMarked size={16} aria-hidden="true" /> : <BookOpen size={16} aria-hidden="true" />}
          {hasChapter ? ' Đọc tiếp' : ' Xem truyện'}
        </Link>
        {(canToggleFinish || canRemove) && (
          <div className="history-card__menu-wrap">
            <button
              ref={btnRef}
              type="button"
              className="btn btn-secondary history-card__menu-btn"
              aria-label={`Tuỳ chọn cho ${title}`}
              aria-expanded={menuOpen}
              aria-controls={menuId}
              onClick={() => setMenuOpen(v => !v)}
            >
              <MoreVertical size={18} aria-hidden="true" />
            </button>
            {menuOpen && (
              <div id={menuId} className="user-menu__panel glass-panel history-card__menu">
                <Link to={readUrl} className="user-menu__item">
                  <BookOpen size={16} aria-hidden="true" /> {hasChapter ? 'Đọc tiếp' : 'Xem truyện'}
                </Link>
                {canToggleFinish && (
                  <button type="button" className="user-menu__item" onClick={() => { setMenuOpen(false); onToggleFinished(card) }}>
                    <CheckCircle2 size={16} aria-hidden="true" />
                    {card.finishedAt ? 'Bỏ đánh dấu đã đọc xong' : 'Đánh dấu đã đọc xong'}
                  </button>
                )}
                {canRemove && (
                  <button type="button" className="user-menu__item history-card__danger" onClick={() => { setMenuOpen(false); onRemove(card) }}>
                    <Trash2 size={16} aria-hidden="true" /> Xoá khỏi lịch sử
                  </button>
                )}
                {canPurge && (
                  <button type="button" className="user-menu__item history-card__danger" onClick={() => { setMenuOpen(false); onPurge(card) }}>
                    <Eraser size={16} aria-hidden="true" /> Xoá hẳn khỏi tài khoản
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {tab === 'finished' && card.finished && !card.finishedAt && (
        <span className="sr-only">Tự đánh dấu vì đã đọc đủ chương của truyện đã hoàn thành.</span>
      )}
    </div>
  )
}
HistoryCard.propTypes = {
  card: PropTypes.object.isRequired,
  tab: PropTypes.string.isRequired,
  loggedIn: PropTypes.bool,
  unavailable: PropTypes.bool,
  onRemove: PropTypes.func.isRequired,
  onPurge: PropTypes.func.isRequired,
  onToggleFinished: PropTypes.func.isRequired,
}
