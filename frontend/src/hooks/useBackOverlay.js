import { useEffect, useRef } from 'react'

/**
 * useBackOverlay — Đẩy một mục lịch sử nhẹ khi mở drawer/panel trên trình đọc,
 * để bấm nút Back (đặc biệt trên điện thoại) sẽ đóng panel thay vì thoát khỏi chương.
 * Khi đóng bằng nút UI/Escape, tự động gọi history.back() để dọn mục lịch sử thừa.
 */
export default function useBackOverlay(isOpen, onClose, overlayKey) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const pushedRef = useRef(false)

  useEffect(() => {
    if (typeof window === 'undefined' || !window.history || !overlayKey) return undefined

    if (!isOpen) {
      if (pushedRef.current) {
        pushedRef.current = false
        if (window.history.state?.hdOverlay === overlayKey) {
          try { window.history.back() } catch { /* bỏ qua */ }
        }
      }
      return undefined
    }

    if (!pushedRef.current && window.history.state?.hdOverlay !== overlayKey) {
      try {
        window.history.pushState(
          { ...(window.history.state || {}), hdOverlay: overlayKey },
          '',
          window.location.href,
        )
        pushedRef.current = true
      } catch {
        pushedRef.current = false
      }
    }

    const onPopState = () => {
      if (!pushedRef.current) return
      if (window.history.state?.hdOverlay !== overlayKey) {
        pushedRef.current = false
        onCloseRef.current?.()
      }
    }

    window.addEventListener('popstate', onPopState)
    return () => {
      window.removeEventListener('popstate', onPopState)
    }
  }, [isOpen, overlayKey])

  // Dọn khi component unmount trong lúc overlay còn mở (vd điều hướng sang trang khác).
  useEffect(() => () => {
    if (pushedRef.current && typeof window !== 'undefined' && window.history?.state?.hdOverlay === overlayKey) {
      pushedRef.current = false
      try { window.history.replaceState({ ...window.history.state, hdOverlay: null }, '', window.location.href) } catch { /* bỏ qua */ }
    }
  }, [overlayKey])
}
