import { useEffect, useState, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, ThumbsUp, Send, Flame, Clock, ExternalLink, CheckCircle2, Hourglass } from 'lucide-react'
import userApi from '../userApi'
import { useAuth } from '../context/useAuth'
import { isLoginCancelled } from '../utils/loginGate'
import RequestNovelModal from '../components/RequestNovelModal'
import useDocumentTitle from '../hooks/useDocumentTitle'
import { fmtTimeAgo } from '../utils/format'
import { trackEvent } from '../utils/analytics'
import '../styles/library-epub.css'

function toEpochSeconds(s) {
  if (!s) return 0
  const ms = Date.parse(String(s).replace(' ', 'T') + 'Z')
  return Number.isFinite(ms) ? ms / 1000 : 0
}

function safeHref(url) {
  return /^https?:\/\//i.test(String(url || '')) ? url : ''
}

function displayRequestTitle(item) {
  if (item.title && item.title.trim()) return item.title.trim()
  try {
    const u = new URL(item.url)
    return `${u.hostname.replace(/^www\./, '')}${u.pathname.slice(0, 40)}`
  } catch {
    return item.url
  }
}

/**
 * WaitingQueuePage — Trang "Truyện Chờ Dịch" công khai (/cho-dich), học từ
 * truyentrung.com: độc giả xem danh sách truyện được đề cử và bấm Ủng hộ (+1)
 * để hệ thống biết bộ nào được mong chờ nhất mà ưu tiên dịch trước.
 */
export default function WaitingQueuePage() {
  useDocumentTitle('Truyện Chờ Dịch')
  const { user, requireLogin } = useAuth()
  const [sort, setSort] = useState('votes')
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [votingId, setVotingId] = useState(null)
  const [modalOpen, setModalOpen] = useState(false)

  const load = useCallback(async (activeSort = sort) => {
    setLoading(true)
    try {
      const res = await userApi.get('/novel-requests/public', { params: { sort: activeSort } })
      setItems(Array.isArray(res.data) ? res.data : [])
    } catch {
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [sort])

  useEffect(() => { load(sort) }, [sort, user?.id, load])

  const handleVote = async (item) => {
    if (votingId) return
    try {
      await requireLogin('Đăng nhập để ủng hộ truyện chờ dịch', { feature: 'vote_request' })
    } catch (err) {
      if (!isLoginCancelled(err)) return
      return
    }
    setVotingId(item.id)
    const prevVoted = Boolean(item.voted_by_me)
    const prevCount = Number(item.vote_count) || 1
    setItems(list => list.map(r => (
      r.id === item.id
        ? { ...r, voted_by_me: !prevVoted, vote_count: Math.max(1, prevCount + (prevVoted ? -1 : 1)) }
        : r
    )))
    try {
      const res = await userApi.post(`/novel-requests/${item.id}/vote`)
      const data = res.data || {}
      trackEvent('novel_request_vote', { voted: Boolean(data.voted), sort })
      setItems(list => list.map(r => (
        r.id === item.id
          ? { ...r, voted_by_me: Boolean(data.voted), vote_count: Number(data.vote_count) || 1 }
          : r
      )))
    } catch {
      setItems(list => list.map(r => (
        r.id === item.id ? { ...r, voted_by_me: prevVoted, vote_count: prevCount } : r
      )))
    } finally {
      setVotingId(null)
    }
  }

  return (
    <div className="container animate-fade-in epub-catalog">
      <Link to="/" style={{
        display: 'inline-flex', alignItems: 'center', gap: '6px',
        color: 'var(--text-muted)', fontSize: '0.875rem', marginBottom: '0.75rem', minHeight: '44px',
      }}>
        <ArrowLeft size={15} aria-hidden="true" /> Trang chủ
      </Link>

      <div className="hd-page-head" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h1 className="page-title">
            <Flame size={24} style={{ color: 'var(--accent)' }} aria-hidden="true" /> Truyện Chờ Dịch
          </h1>
          <p className="page-subtitle">
            Bấm ủng hộ các truyện bạn muốn đọc — truyện nhiều phiếu nhất sẽ được ưu tiên dịch trước.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          style={{ minHeight: '44px' }}
          onClick={() => setModalOpen(true)}
        >
          <Send size={15} aria-hidden="true" /> Yêu cầu truyện mới
        </button>
      </div>

      <div className="epub-catalog__quick-sort" role="group" aria-label="Sắp xếp danh sách chờ dịch">
        <button
          type="button"
          className="epub-filter-chip"
          aria-pressed={sort === 'votes'}
          onClick={() => {
            if (sort !== 'votes') {
              setSort('votes')
              trackEvent('filter_apply', { filter_location: 'waiting_queue', sort: 'votes' })
            }
          }}
        >
          <Flame size={14} aria-hidden="true" /> Ủng hộ nhiều nhất
        </button>
        <button
          type="button"
          className="epub-filter-chip"
          aria-pressed={sort === 'recent'}
          onClick={() => {
            if (sort !== 'recent') {
              setSort('recent')
              trackEvent('filter_apply', { filter_location: 'waiting_queue', sort: 'recent' })
            }
          }}
        >
          <Clock size={14} aria-hidden="true" /> Mới đề cử
        </button>
      </div>

      {loading ? (
        <div className="hd-skel" style={{ height: '260px', borderRadius: '14px' }} role="status" aria-label="Đang tải danh sách truyện chờ dịch" />
      ) : items.length === 0 ? (
        <div className="glass-panel hd-empty">
          <div className="hd-empty__title">Chưa có truyện nào trong hàng chờ</div>
          <p className="hd-empty__text">Hãy là người đầu tiên đề cử bộ truyện Trung bạn muốn đọc!</p>
          <div className="hd-empty__actions">
            <button type="button" className="btn btn-primary" onClick={() => setModalOpen(true)}>
              <Send size={15} aria-hidden="true" /> Gửi yêu cầu đầu tiên
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {items.map((item, idx) => {
            const href = safeHref(item.url)
            const approved = item.status === 'approved'
            return (
              <article
                key={item.id}
                className="glass-panel"
                style={{
                  padding: '14px 16px',
                  borderRadius: '14px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '14px',
                  flexWrap: 'wrap',
                }}
              >
                <span style={{
                  fontWeight: 700,
                  fontSize: '0.9rem',
                  minWidth: '28px',
                  color: idx < 3 && sort === 'votes' ? '#fbbf24' : 'var(--text-muted)',
                }}>
                  #{idx + 1}
                </span>

                <div style={{ flex: 1, minWidth: '200px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '0.98rem', color: 'var(--text-main)' }}>
                      {displayRequestTitle(item)}
                    </strong>
                    {item.source_site && (
                      <span className="novel-hero__badge" style={{ fontSize: '0.72rem', padding: '2px 8px' }}>
                        {item.source_site}
                      </span>
                    )}
                    <span style={{
                      display: 'inline-flex', alignItems: 'center', gap: '4px',
                      fontSize: '0.74rem', padding: '2px 8px', borderRadius: '999px',
                      background: approved ? 'rgba(16,185,129,0.14)' : 'rgba(245,158,11,0.14)',
                      color: approved ? '#34d399' : '#fbbf24',
                    }}>
                      {approved ? <CheckCircle2 size={12} aria-hidden="true" /> : <Hourglass size={12} aria-hidden="true" />}
                      {approved ? 'Đã duyệt dịch' : 'Đang chờ duyệt'}
                    </span>
                  </div>

                  {item.note && (
                    <p style={{ margin: '4px 0 0', fontSize: '0.84rem', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                      {item.note}
                    </p>
                  )}

                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '6px', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                    <span>{fmtTimeAgo(toEpochSeconds(item.created_at))}</span>
                    {href && (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--accent)', textDecoration: 'none' }}
                      >
                        Trang gốc <ExternalLink size={12} aria-hidden="true" />
                      </a>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleVote(item)}
                  disabled={votingId === item.id}
                  aria-pressed={Boolean(item.voted_by_me)}
                  className={`epub-filter-chip${item.voted_by_me ? ' epub-filter-chip--active-pill' : ''}`}
                  style={{ minWidth: '92px', fontWeight: 700 }}
                  title={item.voted_by_me ? 'Bỏ ủng hộ' : 'Ủng hộ dịch truyện này'}
                >
                  <ThumbsUp size={15} aria-hidden="true" />
                  <span>{item.vote_count || 1}</span>
                </button>
              </article>
            )
          })}
        </div>
      )}

      {modalOpen && (
        <RequestNovelModal
          onClose={() => setModalOpen(false)}
          onSubmitted={() => load(sort)}
        />
      )}
    </div>
  )
}
