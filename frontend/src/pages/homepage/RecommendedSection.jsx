import { useEffect, useState } from 'react'
import { Sparkles } from 'lucide-react'
import SectionHeader from '../../components/ui/SectionHeader'
import NovelGrid from '../../components/ui/NovelGrid'
import { getPublicCatalog } from '../../utils/apiCache'
import { recommendFromHistory, buildCuratedShelves, vietnamDateKey } from '../../utils/catalog'
import { getAllHistory } from '../../utils/readingHistory'
import { isNovelCompleted } from '../../utils/novelStatus'
import useHistorySyncVersion from '../../hooks/useHistorySyncVersion'

const LIMIT = 6

/**
 * RecommendedSection — Khối "Gợi ý cho bạn" / "Tinh Chọn Hôm Nay" trên trang chủ.
 * Tính hoàn toàn trên máy từ lịch sử đọc × Catalog Snapshot R2 (0 lượt đọc D1):
 * - Có lịch sử đọc → Gợi ý cá nhân hóa (có xoay vòng nhẹ theo ngày giờ VN).
 * - Khách mới chưa có lịch sử → Kệ biên tập "Tinh Chọn Hôm Nay" từ R2 Catalog.
 */
export default function RecommendedSection() {
  const syncVersion = useHistorySyncVersion()
  const [result, setResult] = useState({ items: [], topGenres: [], mode: 'personal', title: 'Gợi Ý Cho Bạn' })

  useEffect(() => {
    const history = getAllHistory()
    const today = vietnamDateKey()
    let alive = true
    getPublicCatalog()
      .then(catalog => {
        if (!alive) return
        if (history.length) {
          const personal = recommendFromHistory(catalog, history, { limit: LIMIT, dateKey: today })
          if (personal.items.length) {
            setResult({ ...personal, mode: 'personal', title: 'Gợi Ý Cho Bạn' })
            return
          }
        }
        const shelves = buildCuratedShelves(catalog, { dateKey: today, limit: LIMIT })
        if (shelves.length) {
          setResult({ items: shelves[0].items, topGenres: [], mode: 'curated', title: shelves[0].title })
        } else {
          setResult({ items: [], topGenres: [], mode: 'personal', title: 'Gợi Ý Cho Bạn' })
        }
      })
      .catch(() => { /* catalog chưa sẵn sàng → ẩn nhẹ */ })
    return () => { alive = false }
  }, [syncVersion])

  if (!result.items.length) return null

  const primaryGenre = result.topGenres[0] || ''

  return (
    <section style={{ marginBottom: 'var(--section-gap, 2.25rem)' }} aria-label={result.title}>
      <SectionHeader
        icon={<Sparkles size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />}
        title={result.title}
        href={primaryGenre ? `/epub?genre=${encodeURIComponent(primaryGenre)}` : '/epub'}
        hrefLabel="Khám phá thêm"
      />
      {result.mode === 'personal' && result.topGenres.length > 0 && (
        <p style={{ margin: '-0.4rem 0 0.85rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
          Dựa trên gu đọc của bạn: <strong style={{ color: 'var(--text-main)' }}>{result.topGenres.join(' · ')}</strong>
        </p>
      )}
      {result.mode === 'curated' && (
        <p style={{ margin: '-0.4rem 0 0.85rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
          Tuyển chọn nổi bật xoay vòng mỗi ngày từ kho truyện — đọc vài chương để nhận gợi ý riêng cho bạn.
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
