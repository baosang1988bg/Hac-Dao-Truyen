import { useEffect, useState } from 'react'
import { Sparkles } from 'lucide-react'
import SectionHeader from '../../components/ui/SectionHeader'
import NovelGrid from '../../components/ui/NovelGrid'
import { getPublicCatalog } from '../../utils/apiCache'
import { genreSlugFromLabel } from '../../utils/genreLabels'
import { recommendFromHistory, buildCuratedShelves, vietnamDateKey } from '../../utils/catalog'
import { getAllHistory } from '../../utils/readingHistory'
import { isNovelCompleted } from '../../utils/novelStatus'
import useHistorySyncVersion from '../../hooks/useHistorySyncVersion'

const LIMIT = 6

/**
 * RecommendedSection — Khối "Gợi ý cho bạn" & Kệ biên tập xoay vòng theo ngày trên trang chủ.
 * Tính hoàn toàn trên máy từ lịch sử đọc × Catalog Snapshot R2 (0 lượt đọc D1):
 * - Có lịch sử đọc → tab "Gợi Ý Cho Bạn" đứng đầu + các kệ biên tập ("Tinh Chọn Hôm Nay", "Trọn Bộ Đáng Đọc").
 * - Khách mới chưa có lịch sử → hiện trực tiếp kệ "Tinh Chọn Hôm Nay" & "Trọn Bộ Đáng Đọc".
 */
export default function RecommendedSection() {
  const syncVersion = useHistorySyncVersion()
  const [tabs, setTabs] = useState([])
  const [activeId, setActiveId] = useState('')

  useEffect(() => {
    const history = getAllHistory()
    const today = vietnamDateKey()
    let alive = true
    getPublicCatalog()
      .then(catalog => {
        if (!alive) return
        const nextTabs = []
        if (history.length) {
          const personal = recommendFromHistory(catalog, history, { limit: LIMIT, dateKey: today })
          if (personal.items.length) {
            nextTabs.push({
              id: 'personal',
              title: 'Gợi Ý Cho Bạn',
              items: personal.items,
              topGenres: personal.topGenres,
              href: (() => {
                const topG = personal.topGenres[0]
                if (!topG) return '/epub'
                const gs = genreSlugFromLabel(topG)
                return gs ? `/the-loai/${gs}` : `/epub?genre=${encodeURIComponent(topG)}`
              })(),
            })
          }
        }
        const shelves = buildCuratedShelves(catalog, { dateKey: today, limit: LIMIT })
        for (const sh of shelves) {
          nextTabs.push({
            id: sh.id,
            title: sh.title,
            items: sh.items,
            topGenres: [],
            href: sh.id === 'hoan-thanh-dang-doc' ? '/epub?status=completed&min_chapters=500' : '/epub',
          })
        }
        setTabs(nextTabs)
        setActiveId(prev => (nextTabs.some(t => t.id === prev) ? prev : (nextTabs[0]?.id || '')))
      })
      .catch(() => { /* catalog chưa sẵn sàng → ẩn nhẹ */ })
    return () => { alive = false }
  }, [syncVersion])

  if (!tabs.length) return null

  const activeTab = tabs.find(t => t.id === activeId) || tabs[0]

  return (
    <section style={{ marginBottom: 'var(--section-gap, 2.25rem)' }} aria-label={activeTab.title}>
      <SectionHeader
        icon={<Sparkles size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />}
        title={activeTab.title}
        href={activeTab.href}
        hrefLabel="Khám phá thêm"
      />
      {tabs.length > 1 && (
        <div
          className="qidian-rank-tabs"
          role="tablist"
          aria-label="Chọn kệ truyện đề xuất"
          style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', margin: '-0.25rem 0 0.75rem' }}
        >
          {tabs.map(t => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === activeTab.id}
              className={`qidian-rank-tab${t.id === activeTab.id ? ' active' : ''}`}
              onClick={() => setActiveId(t.id)}
            >
              {t.title}
            </button>
          ))}
        </div>
      )}
      {activeTab.id === 'personal' && activeTab.topGenres.length > 0 && (
        <p style={{ margin: '0 0 0.85rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
          Dựa trên gu đọc của bạn: <strong style={{ color: 'var(--text-main)' }}>{activeTab.topGenres.join(' · ')}</strong>
        </p>
      )}
      {activeTab.id !== 'personal' && (
        <p style={{ margin: '0 0 0.85rem', fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
          {activeTab.id === 'hoan-thanh-dang-doc'
            ? 'Những bộ truyện dài đã hoàn thành, đánh giá cao — đọc liền mạch không chờ chương.'
            : 'Tuyển chọn nổi bật xoay vòng mỗi ngày từ kho truyện — đọc vài chương để nhận gợi ý riêng.'}
        </p>
      )}
      <NovelGrid
        novels={activeTab.items}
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
