import PropTypes from 'prop-types'
import { useId, useState } from 'react'
import { X, LogOut, Loader2 } from 'lucide-react'
import Modal from './ui/Modal'
import '../styles/library-epub.css'

const TITLES = {
  this: 'Đăng xuất',
  session: 'Đăng xuất máy này',
  all: 'Đăng xuất tất cả thiết bị',
}

/**
 * LogoutDialog — xác nhận đăng xuất (AuthContext mở qua requestLogout).
 * Ô "Giữ lịch sử đọc trên máy này" mặc định KHÔNG tick: máy dùng chung không
 * để lộ truyện/chương đã đọc của tài khoản (dữ liệu vẫn còn trên tài khoản).
 * onConfirm(keepHistory) → Promise; lỗi (vd mạng khi "đăng xuất tất cả") → báo
 * trong hộp, người dùng thử lại hoặc huỷ.
 */
export default function LogoutDialog({ scope = 'this', onCancel, onConfirm }) {
  const titleId = useId()
  const keepId = useId()
  const [keep, setKeep] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const title = TITLES[scope] || TITLES.this

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await onConfirm(keep)
    } catch {
      setError('Không đăng xuất được. Kiểm tra kết nối mạng rồi thử lại.')
      setBusy(false)
    }
  }

  return (
    <Modal
      onClose={() => { if (!busy) onCancel() }}
      ariaLabel={title}
      variant="sheet"
      panelClassName="glass-panel request-novel-modal logout-dialog"
    >
      {({ requestClose }) => (
        <form onSubmit={submit}>
          <button
            type="button"
            className="request-novel-modal__close"
            onClick={requestClose}
            disabled={busy}
            aria-label="Đóng"
          >
            <X size={20} aria-hidden="true" />
          </button>
          <div className="request-novel-modal__header">
            <span className="request-novel-modal__badge" aria-hidden="true">
              <LogOut size={17} color="white" />
            </span>
            <h2 id={titleId} className="request-novel-modal__title">{title}</h2>
          </div>
          <p className="request-novel-modal__text">
            {scope === 'all'
              ? 'Mọi thiết bị đang đăng nhập (kể cả máy này) sẽ phải đăng nhập lại.'
              : 'Bạn sẽ đăng xuất khỏi Hắc Đạo Truyện trên máy này.'}
          </p>

          <label className="logout-dialog__keep" htmlFor={keepId}>
            <input
              id={keepId}
              type="checkbox"
              checked={keep}
              onChange={e => setKeep(e.target.checked)}
              disabled={busy}
            />
            <span>
              <strong>Giữ lịch sử đọc trên máy này</strong>
              <span className="logout-dialog__hint">
                {keep
                  ? 'Truyện đã đọc, dấu ✓ chương và vị trí đọc vẫn còn trên máy này sau khi đăng xuất.'
                  : 'Không chọn: lịch sử đọc, dấu ✓ chương và vị trí đọc sẽ bị xoá khỏi máy này (vẫn còn trong tài khoản, đăng nhập lại là có).'}
              </span>
            </span>
          </label>

          {error && <div role="alert" className="auth-error logout-dialog__error">{error}</div>}

          <div className="logout-dialog__actions">
            <button type="button" className="btn btn-secondary" onClick={requestClose} disabled={busy}>
              Huỷ
            </button>
            <button type="submit" className="btn btn-danger" disabled={busy}>
              {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <LogOut size={15} aria-hidden="true" />}
              Đăng xuất
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}
LogoutDialog.propTypes = {
  scope: PropTypes.oneOf(['this', 'session', 'all']),
  onCancel: PropTypes.func.isRequired,
  onConfirm: PropTypes.func.isRequired,
}
