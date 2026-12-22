import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { MessageSquare, Send, Mail, CheckCircle2, AlertCircle } from 'lucide-react'
import { publicApi } from '../api'
import { cachedGet } from '../utils/apiCache'
import useDocumentTitle from '../hooks/useDocumentTitle'
import '../styles/library-epub.css'

const TOPICS = [
  { value: 'bug', label: 'Báo lỗi truyện / chương' },
  { value: 'feature', label: 'Góp ý tính năng' },
  { value: 'copyright', label: 'Bản quyền / Gỡ bỏ' },
  { value: 'other', label: 'Phản hồi khác' },
]

const TOPIC_VALUES = new Set(TOPICS.map(t => t.value))

/**
 * Trang /phan-hoi — Biểu mẫu gửi phản hồi / góp ý trực tiếp về lienhe@hacdaotruyen.com
 * qua POST /api/feedback (Cloudflare Email Sending). Có honeypot chống bot và
 * fallback mailto: khi dịch vụ gửi mail chưa bật hoặc tạm gián đoạn.
 */
export default function FeedbackPage() {
  useDocumentTitle('Phản hồi & Góp ý')
  const [searchParams] = useSearchParams()

  const initialTopic = TOPIC_VALUES.has(searchParams.get('topic'))
    ? searchParams.get('topic')
    : 'bug'
  const initialUrl = (searchParams.get('url') || '').slice(0, 300)

  const [topic, setTopic] = useState(initialTopic)
  const [subject, setSubject] = useState('')
  const [senderName, setSenderName] = useState('')
  const [senderEmail, setSenderEmail] = useState('')
  const [pageUrl, setPageUrl] = useState(initialUrl)
  const [message, setMessage] = useState('')
  const [website, setWebsite] = useState('') // honeypot
  const [submitting, setSubmitting] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState('')
  const [fallbackEmail, setFallbackEmail] = useState('')
  const [contactEmail, setContactEmail] = useState('lienhe@hacdaotruyen.com')

  useEffect(() => {
    let alive = true
    cachedGet('/config', { ttl: 60 * 60 * 1000 })
      .then(data => {
        const email = typeof data?.contact_email === 'string' ? data.contact_email.trim() : ''
        if (alive && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) setContactEmail(email)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  const topicLabel = TOPICS.find(t => t.value === topic)?.label || 'Phản hồi khác'

  const buildMailtoHref = (targetEmail) => {
    const mailSubject = `[Phản hồi · ${topicLabel}] ${subject.trim() || 'Góp ý từ độc giả'}`
    const mailBody = [
      senderName.trim() ? `Người gửi: ${senderName.trim()}` : '',
      pageUrl.trim() ? `Trang liên quan: ${pageUrl.trim()}` : '',
      '',
      message.trim(),
    ].filter(Boolean).join('\n')
    return `mailto:${targetEmail}?subject=${encodeURIComponent(mailSubject)}&body=${encodeURIComponent(mailBody)}`
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (submitting) return
    const trimmed = message.trim()
    if (trimmed.length < 10) {
      setError('Vui lòng nhập nội dung phản hồi tối thiểu 10 ký tự.')
      return
    }
    setSubmitting(true)
    setError('')
    setFallbackEmail('')
    try {
      await publicApi.post('/feedback', {
        topic,
        subject: subject.trim(),
        sender_name: senderName.trim(),
        sender_email: senderEmail.trim(),
        page_url: pageUrl.trim(),
        message: trimmed,
        website,
      })
      setSent(true)
      setSubject('')
      setMessage('')
    } catch (err) {
      const data = err?.response?.data || {}
      setError(data.error || 'Không thể gửi phản hồi lúc này. Vui lòng thử lại sau.')
      if (data.fallback_email) setFallbackEmail(data.fallback_email)
      else if (err?.response?.status === 503) setFallbackEmail(contactEmail)
    } finally {
      setSubmitting(false)
    }
  }

  const inputStyle = {
    width: '100%',
    padding: '0.65rem 0.85rem',
    borderRadius: '10px',
    border: '1px solid var(--border-panel)',
    background: 'rgba(255,255,255,0.04)',
    color: 'var(--text-main)',
    fontSize: '0.9rem',
    fontFamily: 'inherit',
  }

  const labelStyle = {
    display: 'block',
    fontSize: '0.82rem',
    fontWeight: 600,
    color: 'var(--text-main)',
    marginBottom: '0.35rem',
  }

  return (
    <div className="container animate-fade-in privacy-page">
      <article className="glass-panel privacy-page__body">
        <header className="privacy-page__head">
          <span className="auth-panel__icon" aria-hidden="true"><MessageSquare size={22} /></span>
          <h1>Phản hồi &amp; Góp ý</h1>
          <p className="privacy-page__meta">
            Mọi góp ý sẽ được chuyển thẳng tới ban quản trị qua{' '}
            <a href={`mailto:${contactEmail}`}>{contactEmail}</a>
          </p>
        </header>

        {sent ? (
          <div style={{
            padding: '1.25rem',
            borderRadius: '12px',
            background: 'rgba(16,185,129,0.1)',
            border: '1px solid rgba(16,185,129,0.28)',
            marginBottom: '1rem',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, color: '#6ee7b7', marginBottom: '0.4rem' }}>
              <CheckCircle2 size={18} aria-hidden="true" /> Đã gửi phản hồi thành công!
            </div>
            <p style={{ margin: '0 0 0.85rem', fontSize: '0.88rem', color: 'var(--text-muted)' }}>
              Cảm ơn bạn đã đóng góp cho Hắc Đạo Truyện. Ban quản trị đã nhận được thư và sẽ phản hồi sớm nhất nếu bạn để lại email.
            </p>
            <button
              type="button"
              onClick={() => setSent(false)}
              className="btn btn-primary"
              style={{ fontSize: '0.84rem' }}
            >
              Gửi thêm phản hồi khác
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
            {/* Trường honeypot ẩn chống bot */}
            <div aria-hidden="true" style={{ position: 'absolute', left: '-9999px', width: '1px', height: '1px', overflow: 'hidden' }}>
              <label htmlFor="fb-website">Website</label>
              <input
                id="fb-website"
                name="website"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={website}
                onChange={e => setWebsite(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="fb-topic" style={labelStyle}>Chủ đề</label>
              <select
                id="fb-topic"
                value={topic}
                onChange={e => setTopic(e.target.value)}
                style={inputStyle}
              >
                {TOPICS.map(t => (
                  <option key={t.value} value={t.value} style={{ background: '#111827', color: '#f3f4f6' }}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="fb-subject" style={labelStyle}>Tiêu đề (tuỳ chọn)</label>
              <input
                id="fb-subject"
                type="text"
                maxLength={120}
                placeholder="Vd: Lỗi thiếu chữ ở chương 120, hoặc góp ý giao diện..."
                value={subject}
                onChange={e => setSubject(e.target.value)}
                style={inputStyle}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.85rem' }}>
              <div>
                <label htmlFor="fb-name" style={labelStyle}>Tên của bạn (tuỳ chọn)</label>
                <input
                  id="fb-name"
                  type="text"
                  maxLength={80}
                  placeholder="Đạo hữu ẩn danh"
                  value={senderName}
                  onChange={e => setSenderName(e.target.value)}
                  style={inputStyle}
                />
              </div>
              <div>
                <label htmlFor="fb-email" style={labelStyle}>Email nhận phản hồi (tuỳ chọn)</label>
                <input
                  id="fb-email"
                  type="email"
                  maxLength={120}
                  placeholder="ban@email.com"
                  value={senderEmail}
                  onChange={e => setSenderEmail(e.target.value)}
                  style={inputStyle}
                />
              </div>
            </div>

            <div>
              <label htmlFor="fb-url" style={labelStyle}>Đường dẫn truyện / trang liên quan (tuỳ chọn)</label>
              <input
                id="fb-url"
                type="text"
                maxLength={300}
                placeholder="https://hacdaotruyen.com/novel/..."
                value={pageUrl}
                onChange={e => setPageUrl(e.target.value)}
                style={inputStyle}
              />
            </div>

            <div>
              <label htmlFor="fb-message" style={labelStyle}>
                Nội dung phản hồi <span style={{ color: '#fca5a5' }}>*</span>
              </label>
              <textarea
                id="fb-message"
                rows={6}
                required
                minLength={10}
                maxLength={2000}
                placeholder="Mô tả chi tiết lỗi bạn gặp hoặc ý kiến đóng góp (tối thiểu 10 ký tự)..."
                value={message}
                onChange={e => setMessage(e.target.value)}
                style={{ ...inputStyle, resize: 'vertical', minHeight: '130px' }}
              />
              <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', textAlign: 'right', marginTop: '0.25rem' }}>
                {message.trim().length}/2.000 ký tự
              </div>
            </div>

            {error && (
              <div role="alert" style={{
                padding: '0.75rem 0.9rem',
                borderRadius: '10px',
                background: 'rgba(239,68,68,0.1)',
                border: '1px solid rgba(239,68,68,0.28)',
                color: '#fca5a5',
                fontSize: '0.84rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.55rem',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                  <AlertCircle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span>{error}</span>
                </div>
                {fallbackEmail && (
                  <a
                    href={buildMailtoHref(fallbackEmail)}
                    className="btn"
                    style={{
                      alignSelf: 'flex-start',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '0.8rem',
                      background: 'rgba(255,255,255,0.08)',
                      border: '1px solid var(--border-panel)',
                      color: 'var(--text-main)',
                    }}
                  >
                    <Mail size={14} aria-hidden="true" /> Mở ứng dụng Mail gửi tới {fallbackEmail}
                  </a>
                )}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button
                type="submit"
                disabled={submitting}
                className="btn btn-primary"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <Send size={15} aria-hidden="true" />
                {submitting ? 'Đang gửi...' : 'Gửi phản hồi'}
              </button>
              <a
                href={buildMailtoHref(contactEmail)}
                style={{ fontSize: '0.82rem', color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
              >
                <Mail size={14} aria-hidden="true" /> Hoặc gửi qua ứng dụng Mail
              </a>
            </div>
          </form>
        )}

        <p style={{ marginTop: '1.25rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
          Đối với yêu cầu gỡ bỏ nội dung theo bản quyền (DMCA), vui lòng xem hướng dẫn chi tiết tại{' '}
          <Link to="/ban-quyen">Bản quyền &amp; Yêu cầu gỡ bỏ</Link>.
        </p>
      </article>
    </div>
  )
}
