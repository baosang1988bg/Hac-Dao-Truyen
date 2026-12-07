import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Compass, Home, BookMarked, Clock, Search } from 'lucide-react'
import useDocumentTitle from '../hooks/useDocumentTitle'
import { trackEvent, isSuspicious404Path } from '../utils/analytics'
import '../styles/library-epub.css'

/**
 * NotFoundPage — Trang 404 thân thiện (thay cho Navigate về '/' gây soft-404 SEO),
 * kèm ô tìm truyện nhanh và điều hướng về các trang chính.
 */
export default function NotFoundPage() {
  useDocumentTitle('Không tìm thấy trang (404)')
  const location = useLocation()
  const navigate = useNavigate()
  const [q, setQ] = useState('')

  useEffect(() => {
    trackEvent('page_not_found', {
      attempted_path: location.pathname,
      is_suspicious_probe: isSuspicious404Path(location.pathname),
    })
  }, [location.pathname])

  const handleSearch = (e) => {
    e.preventDefault()
    const clean = q.trim()
    if (!clean) return
    trackEvent('not_found_search', { search_term: clean.toLowerCase() })
    navigate(`/epub?q=${encodeURIComponent(clean)}`)
  }

  return (
    <div className="container animate-fade-in" style={{ padding: '2.5rem 1rem 4rem' }}>
      <div className="glass-panel hd-empty" style={{ maxWidth: '560px', margin: '0 auto' }}>
        <div className="hd-empty__icon">
          <Compass size={30} aria-hidden="true" />
        </div>
        <div style={{ fontSize: '0.8rem', fontWeight: 700, letterSpacing: '0.1em', color: 'var(--accent)', marginBottom: '6px' }}>
          LỖI 404
        </div>
        <h1 className="hd-empty__title" style={{ fontSize: '1.35rem', margin: '0 0 8px' }}>
          Không tìm thấy trang bạn yêu cầu
        </h1>
        <p className="hd-empty__text">
          Đường dẫn có thể đã thay đổi, truyện đã được gỡ hoặc bạn gõ nhầm địa chỉ. Thử tìm nhanh tên truyện bên dưới nhé.
        </p>

        <form onSubmit={handleSearch} style={{ display: 'flex', gap: '8px', width: '100%', maxWidth: '400px', marginBottom: '1.25rem' }}>
          <input
            type="text"
            className="input-field"
            placeholder="Tìm tên truyện, tác giả..."
            aria-label="Tìm tên truyện hoặc tác giả"
            value={q}
            onChange={e => setQ(e.target.value)}
            style={{ flex: 1, minHeight: '44px' }}
          />
          <button type="submit" className="btn btn-primary" style={{ minHeight: '44px', padding: '0 16px' }}>
            <Search size={16} aria-hidden="true" /> Tìm
          </button>
        </form>

        <div className="hd-empty__actions">
          <Link to="/" className="btn btn-primary">
            <Home size={16} aria-hidden="true" /> Về trang chủ
          </Link>
          <Link to="/epub" className="btn btn-secondary">
            <BookMarked size={16} aria-hidden="true" /> Kho truyện
          </Link>
          <Link to="/cap-nhat" className="btn btn-secondary">
            <Clock size={16} aria-hidden="true" /> Mới cập nhật
          </Link>
        </div>
      </div>
    </div>
  )
}
