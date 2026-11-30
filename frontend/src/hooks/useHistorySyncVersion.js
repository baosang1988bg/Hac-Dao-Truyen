import { useEffect, useState } from 'react'
import { HISTORY_SYNC_EVENT } from '../utils/historySyncClient'

/**
 * Số phiên bản tăng mỗi khi lịch sử đọc ở máy vừa được cập nhật từ server
 * (kéo đồng bộ, PUT chương đã đọc trả tập đã hợp, đăng xuất xoá dữ liệu).
 * Dùng làm dependency để đọc lại localStorage (mục lục ✓, "Đọc tiếp", Tủ truyện).
 * filterSlug (tuỳ chọn): chỉ tăng khi sự kiện liên quan truyện này.
 */
export default function useHistorySyncVersion(filterSlug = null) {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const onSync = (e) => {
      const d = e?.detail || {}
      if (filterSlug && !d.cleared) {
        const slugs = [...(d.changedSlugs || []), ...(d.removedSlugs || []), ...(d.readSlugs || [])]
        if (!slugs.includes(filterSlug)) return
      }
      setVersion(v => v + 1)
    }
    window.addEventListener(HISTORY_SYNC_EVENT, onSync)
    return () => window.removeEventListener(HISTORY_SYNC_EVENT, onSync)
  }, [filterSlug])
  return version
}
