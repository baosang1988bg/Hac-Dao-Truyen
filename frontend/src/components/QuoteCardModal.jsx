import PropTypes from 'prop-types'
import { useEffect, useRef, useState } from 'react'
import { Download, Share2, Copy, Check, X } from 'lucide-react'
import Modal from './ui/Modal'
import { QUOTE_THEMES, QUOTE_RATIOS, renderQuoteCard, sanitizeQuoteText } from '../utils/quoteCard'
import { formatReaderCopy } from '../utils/copyAttribution'
import { trackEvent } from '../utils/analytics'

/**
 * QuoteCardModal — tạo & chia sẻ ảnh trích đoạn thuần phía client (Canvas, 0 D1 reads).
 * Lazy-load từ Reader & EpubReader để không tăng 1 byte nào cho bundle ban đầu.
 */
export default function QuoteCardModal({
  quote,
  novelTitle,
  author = '',
  chapterLabel = '',
  slug = '',
  onClose,
}) {
  const canvasRef = useRef(null)
  const [themeId, setThemeId] = useState('dark')
  const [ratioId, setRatioId] = useState('square')
  const [copied, setCopied] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')

  const cleanQuote = sanitizeQuoteText(quote)
  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function'

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    renderQuoteCard(canvas, {
      quote: cleanQuote,
      novelTitle,
      author,
      chapterLabel,
      themeId,
      ratioId,
    })
  }, [cleanQuote, novelTitle, author, chapterLabel, themeId, ratioId])

  const getPngBlob = () => new Promise((resolve) => {
    const canvas = canvasRef.current
    if (!canvas) { resolve(null); return }
    canvas.toBlob((blob) => resolve(blob), 'image/png')
  })

  const handleDownload = async () => {
    const blob = await getPngBlob()
    if (!blob) return
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `hacdaotruyen-${slug || 'trich-dan'}-${ratioId}.png`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1500)
    setStatusMsg('Đã tải ảnh trích dẫn (.png)')
    trackEvent('quote_card_export', { method: 'download', theme: themeId, ratio: ratioId, slug })
  }

  const handleShare = async () => {
    const blob = await getPngBlob()
    if (!blob || !canNativeShare) {
      handleDownload()
      return
    }
    const file = new File([blob], `hacdaotruyen-${slug || 'trich-dan'}.png`, { type: 'image/png' })
    const shareUrl = slug
      ? `https://hacdaotruyen.com/novel/${slug}?utm_source=quote_card&utm_medium=share`
      : 'https://hacdaotruyen.com'
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: novelTitle || 'Trích dẫn hay – Hắc Đạo Truyện',
          text: `“${cleanQuote.slice(0, 140)}” — ${novelTitle || 'Hắc Đạo Truyện'}`,
          files: [file],
        })
      } else {
        await navigator.share({
          title: novelTitle || 'Hắc Đạo Truyện',
          text: `“${cleanQuote}” — ${novelTitle}`,
          url: shareUrl,
        })
      }
      setStatusMsg('Đã mở bảng chia sẻ')
      trackEvent('quote_card_export', { method: 'web_share', theme: themeId, ratio: ratioId, slug })
    } catch (err) {
      if (err?.name !== 'AbortError') handleDownload()
    }
  }

  const handleCopyText = async () => {
    const formatted = formatReaderCopy(cleanQuote, {
      novelTitle,
      chapterLabel,
      url: slug ? `https://hacdaotruyen.com/novel/${slug}` : 'https://hacdaotruyen.com',
    })
    try {
      await navigator.clipboard.writeText(formatted)
      setCopied(true)
      setStatusMsg('Đã sao chép trích dẫn kèm nguồn')
      trackEvent('quote_card_export', { method: 'copy_text', theme: themeId, ratio: ratioId, slug })
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setStatusMsg('Trình duyệt không hỗ trợ sao chép tự động')
    }
  }

  return (
    <Modal
      onClose={onClose}
      ariaLabel="Tạo ảnh trích dẫn"
      panelStyle={{
        width: 'min(520px, 94vw)',
        maxHeight: '92dvh',
        overflowY: 'auto',
        background: 'var(--bg-panel, #111521)',
        color: 'var(--text-main, #f8fafc)',
        borderRadius: '18px',
        padding: '18px',
        border: '1px solid var(--border-panel, rgba(255,255,255,0.12))',
      }}
    >
      {({ requestClose }) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <h2 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>🖼️ Tạo ảnh trích dẫn</h2>
            <button
              type="button"
              onClick={requestClose}
              aria-label="Đóng"
              style={{
                background: 'transparent', border: 'none', color: 'var(--text-muted)',
                cursor: 'pointer', padding: '4px', display: 'inline-flex',
              }}
            >
              <X size={20} />
            </button>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }} role="group" aria-label="Chọn giao diện thẻ">
              {Object.values(QUOTE_THEMES).map((th) => (
                <button
                  key={th.id}
                  type="button"
                  onClick={() => setThemeId(th.id)}
                  className={themeId === th.id ? 'btn btn-primary' : 'btn btn-secondary'}
                  style={{ padding: '6px 12px', fontSize: '0.82rem' }}
                >
                  {th.label}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '6px' }} role="group" aria-label="Chọn tỷ lệ ảnh">
              {Object.values(QUOTE_RATIOS).map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  onClick={() => setRatioId(rt.id)}
                  className={ratioId === rt.id ? 'btn btn-primary' : 'btn btn-secondary'}
                  style={{ padding: '6px 10px', fontSize: '0.8rem' }}
                >
                  {rt.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{
            display: 'flex', justifyContent: 'center', alignItems: 'center',
            background: 'rgba(0,0,0,0.28)', borderRadius: '12px', padding: '10px',
          }}>
            <canvas
              ref={canvasRef}
              style={{
                maxWidth: '100%',
                maxHeight: ratioId === 'story' ? '44dvh' : '42dvh',
                height: 'auto',
                borderRadius: '8px',
                boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
              }}
            />
          </div>

          {statusMsg && (
            <div role="status" aria-live="polite" style={{ fontSize: '0.82rem', color: '#4ade80', textAlign: 'center' }}>
              {statusMsg}
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" onClick={handleDownload} className="btn btn-primary" style={{ flex: '1 1 130px', padding: '10px 14px', fontSize: '0.88rem' }}>
              <Download size={16} aria-hidden="true" /> Tải ảnh PNG
            </button>
            {canNativeShare && (
              <button type="button" onClick={handleShare} className="btn btn-secondary" style={{ flex: '1 1 120px', padding: '10px 14px', fontSize: '0.88rem' }}>
                <Share2 size={16} aria-hidden="true" /> Chia sẻ
              </button>
            )}
            <button type="button" onClick={handleCopyText} className="btn btn-secondary" style={{ flex: '1 1 120px', padding: '10px 14px', fontSize: '0.88rem' }}>
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
              {copied ? 'Đã chép' : 'Chép chữ'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}

QuoteCardModal.propTypes = {
  quote: PropTypes.string.isRequired,
  novelTitle: PropTypes.string,
  author: PropTypes.string,
  chapterLabel: PropTypes.string,
  slug: PropTypes.string,
  onClose: PropTypes.func.isRequired,
}
