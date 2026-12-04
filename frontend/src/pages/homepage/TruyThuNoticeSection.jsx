import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Ticket, Send, Flame } from 'lucide-react'
import RequestNovelModal from '../../components/RequestNovelModal'

/**
 * TruyThuNoticeSection — Top Banner Truy Thư Lệnh & Đăng Tin Tìm Truyện (Chuẩn Truyentrung.com)
 * Nút "Yêu cầu truyện mới" mở RequestNovelModal — độc giả gửi URL truyện muốn dịch,
 * admin duyệt/từ chối ở /admin/requests.
 */
export default function TruyThuNoticeSection() {
  const [modalOpen, setModalOpen] = useState(false)

  return (
    <>
    <div className="glass-panel truy-thu-banner" style={{
      padding: 'var(--space-3, 12px) var(--space-4, 16px)',
      borderRadius: '14px',
      marginBottom: 'var(--space-5, 24px)',
      border: '1px solid rgba(201, 147, 46, 0.3)',
      background: 'linear-gradient(135deg, rgba(30, 41, 59, 0.8) 0%, rgba(15, 23, 42, 0.9) 100%)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 'var(--space-3, 12px)',
      flexWrap: 'wrap'
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2, 8px)', minWidth: 0 }}>
        <div style={{
          width: '36px',
          height: '36px',
          borderRadius: '10px',
          background: 'rgba(201, 147, 46, 0.18)',
          color: 'var(--accent)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0
        }}>
          <Ticket size={18} />
        </div>
        <div style={{ fontSize: '0.84rem', color: 'var(--text-main)', lineHeight: 1.4 }}>
          Chưa tìm thấy truyện bạn muốn đọc? <strong>Gửi yêu cầu truyện mới</strong>.
          <span style={{ color: 'var(--text-muted)', marginLeft: '6px' }} className="desktop-only">
            Đội ngũ dịch thuật sẽ xem xét và phản hồi sớm nhất có thể.
          </span>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <Link
          to="/cho-dich"
          className="btn btn-secondary"
          style={{ fontSize: '0.78rem', padding: 'var(--space-2, 8px) var(--space-3, 12px)', minHeight: 'var(--tap-target-min, 44px)', textDecoration: 'none' }}
        >
          <Flame size={13} aria-hidden="true" /> Truyện chờ dịch
        </Link>
        <button
          type="button"
          className="btn btn-primary"
          style={{ fontSize: '0.78rem', padding: 'var(--space-2, 8px) var(--space-3, 12px)', minHeight: 'var(--tap-target-min, 44px)' }}
          onClick={() => setModalOpen(true)}
        >
          <Send size={13} /> Yêu cầu truyện mới
        </button>
      </div>
    </div>

    {modalOpen && <RequestNovelModal onClose={() => setModalOpen(false)} />}
    </>
  )
}
