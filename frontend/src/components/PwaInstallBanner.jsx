import PropTypes from 'prop-types'
import { useEffect, useState } from 'react'
import { Smartphone, Download, X } from 'lucide-react'
import {
  getDeferredInstallPrompt,
  subscribeInstallPrompt,
  triggerNativeInstall,
  isStandaloneDisplay,
  isIosSafari,
  getCompletedChaptersEstimate,
  readPwaDismissedAt,
  dismissPwaPrompt,
  shouldShowPwaPrompt,
} from '../utils/pwaInstall'
import { trackEvent } from '../utils/analytics'

/**
 * PwaInstallBanner — chỉ hiện sau khi độc giả đã đọc xong >= 3 chương,
 * không làm phiền khách mới và không tạo bất kỳ request D1 nào.
 */
export default function PwaInstallBanner({ surface = 'reader' }) {
  const [hasNativePrompt, setHasNativePrompt] = useState(() => Boolean(getDeferredInstallPrompt()))
  const [dismissed, setDismissed] = useState(false)
  const [installed, setInstalled] = useState(false)

  useEffect(() => subscribeInstallPrompt((ev) => setHasNativePrompt(Boolean(ev))), [])

  const mode = dismissed || installed
    ? null
    : shouldShowPwaPrompt({
        completedChapters: getCompletedChaptersEstimate(),
        isStandalone: isStandaloneDisplay(),
        hasDeferredPrompt: hasNativePrompt,
        isIos: isIosSafari(),
        dismissedAt: readPwaDismissedAt(),
      })

  useEffect(() => {
    if (mode) trackEvent('pwa_prompt_shown', { mode, surface })
  }, [mode, surface])

  if (!mode) return null

  const handleDismiss = () => {
    dismissPwaPrompt()
    setDismissed(true)
    trackEvent('pwa_prompt_dismissed', { mode, surface })
  }

  const handleInstall = async () => {
    const outcome = await triggerNativeInstall()
    if (outcome === 'accepted') {
      setInstalled(true)
      trackEvent('pwa_prompt_accepted', { mode, surface })
    } else {
      handleDismiss()
    }
  }

  return (
    <aside
      aria-label="Cài ứng dụng Hắc Đạo Truyện"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        padding: '12px 14px',
        margin: '14px 0',
        borderRadius: '14px',
        background: 'rgba(220, 38, 38, 0.08)',
        border: '1px solid rgba(220, 38, 38, 0.24)',
        color: 'var(--reader-text, var(--text-main))',
      }}
    >
      <div style={{
        width: '36px', height: '36px', borderRadius: '10px', flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(220, 38, 38, 0.16)', color: 'var(--accent, #ef4444)',
      }}>
        <Smartphone size={18} aria-hidden="true" />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '0.88rem', fontWeight: 700, marginBottom: '2px' }}>
          Cài Hắc Đạo Truyện như app đọc offline
        </div>
        <div style={{ fontSize: '0.78rem', opacity: 0.82, lineHeight: 1.4 }}>
          {mode === 'ios'
            ? 'Trên Safari, bấm nút Chia sẻ (↑) rồi chọn “Thêm vào MH chính” để đọc toàn màn hình mượt hơn.'
            : 'Mở nhanh từ màn hình chính, đọc toàn màn hình mượt mà và lưu chương đọc khi mất mạng.'}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
        {mode === 'native' && (
          <button
            type="button"
            onClick={handleInstall}
            className="btn btn-primary"
            style={{ padding: '7px 12px', fontSize: '0.8rem', gap: '5px' }}
          >
            <Download size={14} aria-hidden="true" /> Cài ngay
          </button>
        )}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Để sau"
          title="Để sau"
          style={{
            background: 'transparent', border: 'none', color: 'inherit', opacity: 0.7,
            cursor: 'pointer', padding: '6px', display: 'inline-flex',
          }}
        >
          <X size={16} />
        </button>
      </div>
    </aside>
  )
}

PwaInstallBanner.propTypes = {
  surface: PropTypes.string,
}
