import PropTypes from 'prop-types'
import { useEffect, useState } from 'react'
import {
  MessageSquare, Send, Loader2, Trash2, ThumbsUp, CornerDownRight,
  Flag, Pin, EyeOff,
} from 'lucide-react'
import api from '../api'
import userApi from '../userApi'
import { useAuth } from '../context/useAuth'
import { isLoginCancelled } from '../utils/loginGate'
import { fmtTimeAgo } from '../utils/format'
import { trackEvent } from '../utils/analytics'
import { getLastReadForSlug } from '../utils/readingHistory'
import { calcReaderRealm } from '../utils/readerRealm'

const LONG_COMMENT_WORDS = 50

function toEpochSeconds(s) {
  if (!s) return 0
  const ms = Date.parse(String(s).replace(' ', 'T') + 'Z')
  return Number.isFinite(ms) ? ms / 1000 : 0
}

function isLongComment(text) {
  return String(text || '').trim().split(/\s+/).length > LONG_COMMENT_WORDS
}

/**
 * ChapterComments (v2) — Bình luận dùng chung cho cả Trang truyện (chapter=0)
 * và Trang đọc chương (chapter=N), học từ TruyenTrung & TruyenOn:
 * - Trả lời lồng 1 cấp (parent_id)
 * - Thích (optimistic toggle)
 * - Badge "Đang đọc Ch. N" + Cảnh giới đọc truyện (từ dữ liệu thật)
 * - Thu gọn bình luận dài > 50 từ
 * - Báo cáo vi phạm + Ghim / Ẩn (admin)
 */
export default function ChapterComments({ slug, chapter = 0, mode = 'chapter' }) {
  const [comments, setComments] = useState(null)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState(null)
  const [actionError, setActionError] = useState(null)
  const [deletingId, setDeletingId] = useState(null)
  const [replyingTo, setReplyingTo] = useState(null) // root comment id
  const [replyText, setReplyText] = useState('')
  const [replySending, setReplySending] = useState(false)
  const [reportedIds, setReportedIds] = useState(() => new Set())
  const [expandedIds, setExpandedIds] = useState(() => new Set())

  const { user, requireLogin } = useAuth()
  const loggedIn = Boolean(user)
  const isAdmin = localStorage.getItem('userRole') === 'admin'
  const isNovelMode = mode === 'novel' || Number(chapter) === 0

  const fetchComments = async () => {
    const res = await userApi.get(`/novels/${slug}/comments`, { params: { chapter } })
    return Array.isArray(res.data) ? res.data : []
  }

  useEffect(() => {
    let alive = true
    setComments(null)
    setError(null)
    setActionError(null)
    setText('')
    setReplyingTo(null)
    setReplyText('')
    userApi.get(`/novels/${slug}/comments`, { params: { chapter } })
      .then(res => { if (alive) setComments(Array.isArray(res.data) ? res.data : []) })
      .catch(() => { if (alive) setComments([]) })
    return () => { alive = false }
  }, [slug, chapter, user?.id])

  const detectReadingChapter = () => {
    if (!isNovelMode && /^\d+$/.test(String(chapter))) return Number(chapter)
    const last = getLastReadForSlug(slug)
    return last && /^\d+$/.test(String(last)) ? Number(last) : undefined
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    const content = text.trim()
    if (!content || sending) return
    setError(null)
    try {
      await requireLogin('Đăng nhập để bình luận', { feature: 'comment' })
    } catch (err) {
      if (!isLoginCancelled(err)) setError('Không mở được hộp đăng nhập. Vui lòng thử lại.')
      return
    }
    setSending(true)
    try {
      const num = /^\d+$/.test(String(chapter)) ? Number(chapter) : 0
      const readingChapter = detectReadingChapter()
      await userApi.post(`/novels/${slug}/comments`, {
        chapter: num,
        content,
        ...(readingChapter ? { reading_chapter: readingChapter } : {}),
      })
      trackEvent('comment_post', { novel_slug: slug, chapter_number: num, comment_length: content.length })
      setText('')
      setComments(await fetchComments())
    } catch (err) {
      const status = err.response?.status
      if (status === 429) setError('Bạn bình luận quá nhanh, chờ 20 giây rồi gửi lại nhé.')
      else if (status === 401) setError('Phiên đăng nhập đã hết hạn. Bấm Gửi để đăng nhập lại — nội dung vẫn được giữ.')
      else if (status === 400) setError('Nội dung bình luận không hợp lệ.')
      else setError('Gửi bình luận thất bại. Vui lòng thử lại.')
    } finally {
      setSending(false)
    }
  }

  const handleReplySubmit = async (e, parentId) => {
    e.preventDefault()
    const content = replyText.trim()
    if (!content || replySending) return
    setActionError(null)
    try {
      await requireLogin('Đăng nhập để trả lời bình luận', { feature: 'comment_reply' })
    } catch {
      return
    }
    setReplySending(true)
    try {
      const num = /^\d+$/.test(String(chapter)) ? Number(chapter) : 0
      const readingChapter = detectReadingChapter()
      await userApi.post(`/novels/${slug}/comments`, {
        chapter: num,
        parent_id: parentId,
        content,
        ...(readingChapter ? { reading_chapter: readingChapter } : {}),
      })
      setReplyText('')
      setReplyingTo(null)
      setComments(await fetchComments())
    } catch (err) {
      const status = err.response?.status
      if (status === 429) setActionError('Bạn bình luận quá nhanh, chờ 20 giây rồi thử lại.')
      else setActionError(err.response?.data?.error || 'Không gửi được trả lời.')
    } finally {
      setReplySending(false)
    }
  }

  const updateCommentInTree = (list, targetId, updater) => (list || []).map(c => {
    if (c.id === targetId) return updater(c)
    if (Array.isArray(c.replies) && c.replies.some(r => r.id === targetId)) {
      return { ...c, replies: c.replies.map(r => (r.id === targetId ? updater(r) : r)) }
    }
    return c
  })

  const handleLike = async (c) => {
    setActionError(null)
    try {
      await requireLogin('Đăng nhập để thích bình luận', { feature: 'comment_like' })
    } catch {
      return
    }
    const prevLiked = Boolean(c.liked_by_me)
    const prevCount = Number(c.likes_count) || 0
    setComments(list => updateCommentInTree(list, c.id, item => ({
      ...item,
      liked_by_me: !prevLiked,
      likes_count: Math.max(0, prevCount + (prevLiked ? -1 : 1)),
    })))
    try {
      const res = await userApi.post(`/comments/${c.id}/like`)
      const data = res.data || {}
      setComments(list => updateCommentInTree(list, c.id, item => ({
        ...item,
        liked_by_me: Boolean(data.liked),
        likes_count: Number(data.likes_count) || 0,
      })))
    } catch {
      setComments(list => updateCommentInTree(list, c.id, item => ({
        ...item,
        liked_by_me: prevLiked,
        likes_count: prevCount,
      })))
    }
  }

  const handleReport = async (c) => {
    if (reportedIds.has(c.id)) return
    setActionError(null)
    try {
      await requireLogin('Đăng nhập để báo cáo bình luận', { feature: 'comment_report' })
    } catch {
      return
    }
    const reason = window.prompt('Lý do báo cáo bình luận này (spam, spoil, xúc phạm...):', '')
    if (reason === null) return
    try {
      await userApi.post(`/comments/${c.id}/report`, { reason: reason.trim() || 'Vi phạm nội quy' })
      setReportedIds(prev => new Set(prev).add(c.id))
    } catch {
      setActionError('Không gửi được báo cáo. Vui lòng thử lại.')
    }
  }

  const handleAdminPin = async (c) => {
    setActionError(null)
    try {
      await api.post(`/admin/comments/${c.id}/pin`)
      setComments(await fetchComments())
    } catch {
      setActionError('Không ghim được bình luận.')
    }
  }

  const handleAdminHide = async (c) => {
    if (!window.confirm('Ẩn bình luận này khỏi người đọc?')) return
    setActionError(null)
    try {
      await api.post(`/admin/comments/${c.id}/hide`, { hidden: true })
      setComments(await fetchComments())
    } catch {
      setActionError('Không ẩn được bình luận.')
    }
  }

  const canDelete = (c) => isAdmin || (loggedIn && user && c.user_id === user.id)

  const handleDelete = async (c) => {
    if (deletingId) return
    if (!window.confirm('Xóa bình luận này?')) return
    setDeletingId(c.id)
    setActionError(null)
    const prev = comments
    setComments(list => (list || [])
      .filter(x => x.id !== c.id)
      .map(x => (Array.isArray(x.replies) ? { ...x, replies: x.replies.filter(r => r.id !== c.id) } : x)))
    try {
      const isSelf = loggedIn && user && c.user_id === user.id
      if (isSelf) await userApi.delete(`/comments/${c.id}`)
      else await api.delete(`/comments/${c.id}`)
    } catch {
      setComments(prev)
      setActionError('Xóa bình luận thất bại. Vui lòng thử lại.')
    } finally {
      setDeletingId(null)
    }
  }

  const toggleExpand = (id) => {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const totalCount = Array.isArray(comments)
    ? comments.reduce((acc, c) => acc + 1 + (Array.isArray(c.replies) ? c.replies.length : 0), 0)
    : 0

  const renderComment = (c, { isReply = false } = {}) => {
    const long = isLongComment(c.content)
    const expanded = expandedIds.has(c.id)
    const realm = Number(c.user_chapters_read) > 0 ? calcReaderRealm(c.user_chapters_read) : null
    const reported = reportedIds.has(c.id)

    return (
      <div key={c.id} className={`comment-item${isReply ? ' comment-item--reply' : ''}${c.pinned_at ? ' comment-item--pinned' : ''}`}>
        <div className="comment-item__avatar" aria-hidden="true">
          {(c.user_name || '?').charAt(0).toUpperCase()}
        </div>
        <div className="comment-item__body">
          <div className="comment-item__meta">
            <span className="comment-item__name">{c.user_name || 'Ẩn danh'}</span>
            {realm && (
              <span
                className="comment-item__realm"
                style={{ color: realm.color, borderColor: `${realm.color}55` }}
                title={`Cảnh giới đọc truyện (${realm.chaptersRead} chương đã đọc)`}
              >
                {realm.name}
              </span>
            )}
            {Number(c.reading_chapter) > 0 && (
              <span className="comment-item__chap-badge">Ch. {c.reading_chapter}</span>
            )}
            {c.pinned_at && (
              <span className="comment-item__pin-badge">
                <Pin size={11} aria-hidden="true" /> Ghim
              </span>
            )}
            <span className="comment-item__time">
              {fmtTimeAgo(toEpochSeconds(c.created_at))}
            </span>
          </div>

          <div className={`comment-item__content${long && !expanded ? ' is-clamped' : ''}`}>
            {c.content}
          </div>
          {long && (
            <button type="button" className="comment-item__more-btn" onClick={() => toggleExpand(c.id)}>
              {expanded ? 'Thu gọn' : 'Xem thêm'}
            </button>
          )}

          <div className="comment-item__actions">
            <button
              type="button"
              className={`comment-action-btn${c.liked_by_me ? ' is-active' : ''}`}
              onClick={() => handleLike(c)}
              aria-pressed={Boolean(c.liked_by_me)}
            >
              <ThumbsUp size={13} aria-hidden="true" />
              <span>{Number(c.likes_count) > 0 ? c.likes_count : 'Thích'}</span>
            </button>

            {!isReply && (
              <button
                type="button"
                className="comment-action-btn"
                onClick={() => {
                  setReplyingTo(prev => (prev === c.id ? null : c.id))
                  setReplyText('')
                }}
              >
                <CornerDownRight size={13} aria-hidden="true" />
                <span>Trả lời</span>
              </button>
            )}

            <button
              type="button"
              className="comment-action-btn"
              disabled={reported}
              onClick={() => handleReport(c)}
              title={reported ? 'Đã gửi báo cáo' : 'Báo cáo bình luận vi phạm'}
            >
              <Flag size={12} aria-hidden="true" />
              <span>{reported ? 'Đã báo cáo' : 'Báo cáo'}</span>
            </button>

            {isAdmin && !isReply && (
              <button type="button" className="comment-action-btn" onClick={() => handleAdminPin(c)} title="Ghim/Bỏ ghim">
                <Pin size={12} aria-hidden="true" />
                <span>{c.pinned_at ? 'Bỏ ghim' : 'Ghim'}</span>
              </button>
            )}

            {isAdmin && (
              <button type="button" className="comment-action-btn" onClick={() => handleAdminHide(c)} title="Ẩn bình luận">
                <EyeOff size={12} aria-hidden="true" />
              </button>
            )}

            {canDelete(c) && (
              <button
                type="button"
                className="comment-item__delete"
                title="Xóa bình luận"
                aria-label="Xóa bình luận"
                disabled={deletingId === c.id}
                onClick={() => handleDelete(c)}
                aria-busy={deletingId === c.id}
              >
                {deletingId === c.id ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
              </button>
            )}
          </div>

          {!isReply && replyingTo === c.id && (
            <form className="comment-reply-form" onSubmit={(e) => handleReplySubmit(e, c.id)}>
              <textarea
                className="chapter-comments__input"
                rows={2}
                maxLength={2000}
                placeholder={`Trả lời ${c.user_name || 'đạo hữu'}...`}
                value={replyText}
                onChange={e => setReplyText(e.target.value)}
                autoFocus
              />
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-secondary" style={{ minHeight: '36px', padding: '0 12px', fontSize: '0.8rem' }} onClick={() => setReplyingTo(null)}>
                  Huỷ
                </button>
                <button type="submit" className="btn btn-primary" style={{ minHeight: '36px', padding: '0 14px', fontSize: '0.8rem' }} disabled={replySending || !replyText.trim()}>
                  {replySending ? 'Đang gửi...' : 'Gửi trả lời'}
                </button>
              </div>
            </form>
          )}

          {!isReply && Array.isArray(c.replies) && c.replies.length > 0 && (
            <div className="comment-replies">
              {c.replies.map(r => renderComment(r, { isReply: true }))}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <section
      className={`chapter-comments${isNovelMode ? ' chapter-comments--novel glass-panel' : ''}`}
      aria-label={isNovelMode ? 'Bình luận truyện' : 'Bình luận chương'}
    >
      <div className="chapter-comments__head">
        <MessageSquare size={17} aria-hidden="true" />
        <span>
          {isNovelMode ? 'Bình luận & Thảo luận truyện' : 'Bình luận'}
          {totalCount > 0 ? ` (${totalCount})` : ''}
        </span>
      </div>

      <form className="chapter-comments__form" onSubmit={handleSubmit}>
        <textarea
          className="chapter-comments__input"
          aria-label="Nội dung bình luận"
          placeholder={
            isNovelMode
              ? (loggedIn ? `Cảm nhận của ${user?.name || 'bạn'} về bộ truyện này...` : 'Chia sẻ cảm nhận, đánh giá về bộ truyện này...')
              : (loggedIn ? `Cảm nghĩ của ${user?.name || 'bạn'} về chương này...` : 'Cảm nghĩ của bạn về chương này...')
          }
          value={text}
          onChange={e => setText(e.target.value)}
          rows={3}
          maxLength={2000}
        />
        {error && <div className="chapter-comments__error" role="alert">{error}</div>}
        {!loggedIn && (
          <div className="chapter-comments__guest-note">
            Cần đăng nhập để gửi — nội dung bạn gõ sẽ được giữ lại.
          </div>
        )}
        <button
          type="submit"
          className="btn btn-primary chapter-comments__send"
          disabled={sending || !text.trim()}
        >
          {sending ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
          {sending ? 'Đang gửi...' : (loggedIn ? 'Gửi bình luận' : 'Đăng nhập & gửi')}
        </button>
      </form>

      {actionError && <div className="chapter-comments__error" role="alert">{actionError}</div>}
      {comments === null ? (
        <div className="chapter-comments__empty">Đang tải bình luận...</div>
      ) : comments.length === 0 ? (
        <div className="chapter-comments__empty">
          Chưa có bình luận nào — hãy là người đầu tiên!
        </div>
      ) : (
        <div className="chapter-comments__list">
          {comments.map(c => renderComment(c))}
        </div>
      )}
    </section>
  )
}
ChapterComments.propTypes = {
  slug: PropTypes.string,
  chapter: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  mode: PropTypes.oneOf(['chapter', 'novel']),
}
