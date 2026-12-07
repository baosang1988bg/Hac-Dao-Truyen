import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Ticket, Send, Flame } from 'lucide-react'
import RequestNovelModal from '../../components/RequestNovelModal'

/**
 * TruyThuNoticeSection — Banner Truy Thư Lệnh & Yêu Cầu Truyện Mới.
 * Nút "Yêu cầu truyện mới" mở RequestNovelModal — độc giả gửi URL truyện muốn dịch,
 * admin duyệt/từ chối ở /admin/requests.
 */
export default function TruyThuNoticeSection() {
  const [modalOpen, setModalOpen] = useState(false)

  return (
    <>
      <div className="glass-panel truy-thu-banner">
        <div className="truy-thu-banner__main">
          <div className="truy-thu-banner__seal" aria-hidden="true">
            <Ticket size={19} />
          </div>
          <div className="truy-thu-banner__copy">
            <div className="truy-thu-banner__eyebrow">Truy Thư Lệnh</div>
            <div className="truy-thu-banner__text">
              Chưa tìm thấy bộ truyện bạn muốn đọc? <strong>Gửi yêu cầu dịch mới</strong>.
              <span className="truy-thu-banner__hint desktop-only">
                Đội ngũ dịch thuật sẽ tiếp nhận và đưa vào hàng đợi sớm nhất.
              </span>
            </div>
          </div>
        </div>

        <div className="truy-thu-banner__actions">
          <Link to="/cho-dich" className="btn btn-secondary truy-thu-banner__btn">
            <Flame size={14} aria-hidden="true" /> Truyện chờ dịch
          </Link>
          <button
            type="button"
            className="btn btn-primary truy-thu-banner__btn"
            onClick={() => setModalOpen(true)}
          >
            <Send size={14} aria-hidden="true" /> Yêu cầu truyện mới
          </button>
        </div>
      </div>

      {modalOpen && <RequestNovelModal onClose={() => setModalOpen(false)} />}
    </>
  )
}
