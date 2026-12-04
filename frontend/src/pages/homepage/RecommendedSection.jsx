import { useEffect, useState } from 'react'
import { Sparkles } from 'lucide-react'
import SectionHeader from '../../components/ui/SectionHeader'
import NovelGrid from '../../components/ui/NovelGrid'
import { getPublicCatalog } from '../../utils/apiCache'
import { recommendFromHistory } from '../../utils/catalog'
import { getAllHistory } from '../../utils/readingHistory'
import { isNovelCompleted } from '../../utils/novelStatus'
import useHistorySyncVersion from '../../hooks/useHistorySyncVersion'

const LIMIT = 6

/**
 * RecommendedSection — Khối "Gợi ý cho bạn" trên trang chủ (học từ TruyenTrung
 * + Kế hoạch UI). Tính hoàn toàn trên máy từ lịch sử đọc × Catalog Snapshot R2
 * → 0 lượt đọc D1, tự ẩn khi chưa có lịch sử đọc hoặc chưa có truyện khớp.
 */
export default function RecommendedSection() {
  const syncVersion = useHistorySyncVersion()
  const [result, setResult] = useState({ items: [], topGenres: [] })

  useEffect(() => {
    const history = getAllHistory()
    if (!history.length) {
      setResult({ items: [], topGenres: [] })
      return undefined
    }
    let alive = true
    getPublicCatalog()
      .then(catalog => {
        if (!alive) return
        setResult(recommendFromHistory(catalog, history, { limit: LIMIT }))
      })
      .catch(() => { /* catalog chưa sẵn sàng → ẩn nhẹ */ })
    return () => { alive = false }
  }, [syncVersion])

  if (!result.items.length) return null

  const primaryGenre = result.topGenres[0] || ''

  return (
    <section style={{ marginBottom: 'var(--section-gap, 2.25rem)' }} aria-label="Gợi ý cho bạn">
      <SectionHeader
        icon={<Sparkles size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />}
        title="Gợi Ý Cho Bạn"
        href={primaryGenre ? `/epub?genre=${encodeURIComponent(primaryGenre)}` : '/epub'}
        hrefLabel="Khám phá thêm"
      />
      {result.topGenres.length > 0 && (
        <p style={{ margin: '-0.4rem 0 0.85rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
          Dựa trên gu đọc của bạn: <strong style={{ color: 'var(--text-main)' }}>{result.topGenres.join(' · ')}</strong>
        </p>
      )}
      <NovelGrid
        novels={result.items}
        cols={{ mobile: 3, tablet: 4, desktop: 6 }}
        getBadge={(n) => {
          if (n.has_epub === 1 || n.has_epub === true) return { variant: 'epub', label: 'EPUB' }
          if (isNovelCompleted(n)) return { variant: 'full', label: 'FULL' }
          return null
        }}
      />
    </section>
  )
}
