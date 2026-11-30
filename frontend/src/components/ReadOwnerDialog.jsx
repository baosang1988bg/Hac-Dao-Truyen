import PropTypes from 'prop-types'
import { History, Trash2, GitMerge } from 'lucide-react'
import Modal from './ui/Modal'
import '../styles/library-epub.css'

/**
 * ReadOwnerDialog — đăng nhập trên máy còn lịch sử đọc của TÀI KHOẢN KHÁC
 * (hd:readOwner, utils/historySync.js needsOwnerDecision). AuthContext mở hộp
 * này TRƯỚC authMerge để dấu ✓/lịch sử của người khác không tự lọt vào tài
 * khoản mới. Mặc định (nút chính, focus sẵn) = Xoá.
 * onChoose('clear' | 'merge'); đóng hộp (Esc/nền/X) = onChoose('later'): không
 * gộp, không đồng bộ trong phiên này, lần mở sau hỏi lại.
 */
export default function ReadOwnerDialog({ onChoose }) {
  return (
    <Modal
      onClose={() => onChoose('later')}
      ariaLabel="Lịch sử đọc của tài khoản khác"
      variant="sheet"
      panelClassName="glass-panel request-novel-modal logout-dialog read-owner-dialog"
    >
      {() => (
        <div>
          <div className="request-novel-modal__header">
            <span className="request-novel-modal__badge" aria-hidden="true">
              <History size={17} color="white" />
            </span>
            <h2 className="request-novel-modal__title">Máy này còn lịch sử đọc của tài khoản khác</h2>
          </div>
          <p className="request-novel-modal__text">
            Trình duyệt này đang giữ truyện đã đọc, dấu ✓ chương và vị trí đọc của một tài khoản khác.
            Bạn muốn xoá chúng khỏi máy, hay gộp vào tài khoản đang đăng nhập?
          </p>
          <p className="request-novel-modal__text logout-dialog__hint">
            Xoá chỉ xoá trên máy này — dữ liệu vẫn còn trong tài khoản kia.
          </p>
          <div className="logout-dialog__actions">
            <button type="button" className="btn btn-secondary" data-choice="merge" onClick={() => onChoose('merge')}>
              <GitMerge size={15} aria-hidden="true" /> Gộp vào tài khoản này
            </button>
            <button type="button" className="btn btn-danger" data-choice="clear" autoFocus onClick={() => onChoose('clear')}>
              <Trash2 size={15} aria-hidden="true" /> Xoá
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}
ReadOwnerDialog.propTypes = {
  onChoose: PropTypes.func.isRequired,
}
