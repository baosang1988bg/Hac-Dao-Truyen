import PropTypes from 'prop-types'
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom'
import {
  BookOpen, Layers, Book, Activity, Square, ScrollText, ChevronRight, GitCommitHorizontal,
  Users, RefreshCw,
} from 'lucide-react'
import api from '../../api'
import { fetchNovelsBySlugsBatch } from '../../utils/novelsApi'
import usePolling from '../../hooks/usePolling'
import { fmtNumber, fmtDuration, fmtDate, fmtTokens } from '../../utils/format'
import { QUICK_TIMEOUT_MS, fetchWithTimeout } from '../../utils/requestTimeout'
import {
  buildUserStatsRows,
  formatCultivationStatus,
  formatLoginMethod,
} from '../../utils/adminUserStats'
import { adminPath } from '../../utils/adminPaths'

/**
 * Tổng quan quản trị:
 * - 3 StatCard thật từ GET /api/stats (1 request, server tự aggregate). Trước
 *   đây trang này gọi fetchAdminNovels() tải HẾT catalog (hàng trăm trang ×
 *   200 truyện, mỗi trang bỏ qua cache vì có token admin) chỉ để cộng 3 con
 *   số — một lần mở trang có thể đốt gần hết hạn mức đọc D1 của cả ngày.
 * - "Đang dịch": poll /api/translate/active mỗi 15s (tạm dừng khi tab ẩn),
 *   progress bar + nút dừng; tên truyện tra theo đúng slug đang dịch.
 * - "Phiên gần nhất": /api/logs?limit=8.
 */
export default function AdminDashboard() {
  const [stats, setStats] = useState(null)
  const [userStats, setUserStats] = useState(null)
  const [userStatsLoading, setUserStatsLoading] = useState(false)
  const [userStatsError, setUserStatsError] = useState('')
  const [titles, setTitles] = useState({}) // slug -> tên truyện của các phiên đang dịch
  const [active, setActive] = useState({})
  const [sessions, setSessions] = useState(null)
  const [versionInfo, setVersionInfo] = useState(null)

  const loadUserStats = useCallback(async () => {
    setUserStatsLoading(true)
    setUserStatsError('')
    try {
      const res = await api.get('/admin/user-stats')
      setUserStats(res.data || null)
    } catch {
      setUserStatsError('Không tải được thống kê đăng nhập.')
    } finally {
      setUserStatsLoading(false)
    }
  }, [])

  useEffect(() => {
    let alive = true
    api.get('/stats')
      .then(res => { if (alive) setStats(res.data || {}) })
      .catch(() => { if (alive) setStats({}) })
    api.get('/admin/user-stats')
      .then(res => { if (alive) setUserStats(res.data || null) })
      .catch(() => { if (alive) setUserStatsError('Không tải được thống kê đăng nhập.') })
    api.get('/logs?limit=8')
      .then(res => { if (alive) setSessions(res.data || []) })
      .catch(() => { if (alive) setSessions([]) })
    Promise.all([
      api.get('/version').then(r => r.data).catch(() => null),
      fetchWithTimeout('/version.json', { cache: 'no-store' }, { timeoutMs: QUICK_TIMEOUT_MS })
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null),
    ]).then(([worker, assets]) => {
      if (alive) setVersionInfo({ worker, assets })
    })
    return () => { alive = false }
  }, [])

  // Poll phiên dịch đang chạy (15s, chỉ khi tab đang hiển thị)
  usePolling(alive => {
    api.get('/translate/active')
      .then(res => { if (alive()) setActive(res.data || {}) })
      .catch(() => {})
  }, 15000)

  // Tên truyện cho các phiên đang dịch: 1 request GET /novels?slugs=... mỗi khi
  // tập slug đổi (thường 0–2 truyện), không cần cả catalog.
  const activeSlugsKey = useMemo(() => Object.keys(active).sort().join(','), [active])
  useEffect(() => {
    if (!activeSlugsKey) return undefined
    let alive = true
    fetchNovelsBySlugsBatch(api, activeSlugsKey.split(','))
      .then(map => {
        if (!alive) return
        setTitles(prev => {
          const next = { ...prev }
          for (const [slug, novel] of map) next[slug] = novel?.title || slug
          return next
        })
      })
      .catch(() => {})
    return () => { alive = false }
  }, [activeSlugsKey])

  const handleStop = async (slug) => {
    if (!window.confirm(`Dừng phiên dịch của "${slug}"?`)) return
    try {
      await api.post(`/novels/${slug}/translate/stop`)
    } catch (err) {
      console.error('Stop failed:', err)
    }
  }

  // translated_novels = số truyện có ít nhất 1 chương đã dịch (Worker mới);
  // Worker cũ chưa có khoá này → rơi về tổng số truyện công khai.
  const totalNovels = stats?.translated_novels ?? stats?.total_novels ?? 0
  const totalChapters = stats?.translated_chapters ?? 0
  const totalGlossary = stats?.total_glossary ?? 0
  const activeEntries = Object.entries(active)

  return (
    <div className="animate-fade-in">
      <div style={{ marginBottom: '1.5rem' }}>
        <h1 className="page-title" style={{ fontSize: '1.7rem' }}>Tổng quan</h1>
        <p className="page-subtitle" style={{ fontSize: '0.95rem' }}>Tình trạng hệ thống dịch thuật.</p>
      </div>

      {/* ── Stat cards ── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.75rem', marginBottom: '1.75rem' }}>
        <StatCard icon={<BookOpen size={18} />} label="Truyện có chương" value={fmtNumber(totalNovels)} color="var(--accent)" />
        <StatCard icon={<Layers size={18} />} label="Chương đã dịch" value={fmtNumber(totalChapters)} color="#6ee7b7" />
        <StatCard icon={<Book size={18} />} label="Thuật ngữ" value={fmtNumber(totalGlossary)} color="#a78bfa" />
      </div>

      {/* ── Thống kê đạo hữu đăng nhập (Tu hành / Bế quan) ── */}
      <UserCultivationSection
        data={userStats}
        loading={userStatsLoading}
        error={userStatsError}
        onRefresh={loadUserStats}
      />

      {/* ── Đang dịch (live) ── */}
      <section style={{ marginBottom: '1.75rem' }}>
        <h2 style={{
          fontSize: '1rem', fontWeight: 700, marginBottom: '0.85rem',
          display: 'flex', alignItems: 'center', gap: '8px',
        }}>
          <Activity size={17} style={{ color: 'var(--accent)' }} /> Đang dịch
        </h2>

        {activeEntries.length === 0 ? (
          <div className="glass-panel" style={{ padding: '1.25rem', color: 'var(--text-muted)', fontSize: '0.88rem' }}>
            Không có phiên dịch nào đang chạy.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            {activeEntries.map(([slug, s]) => {
              const total = s.total || 0
              const current = s.current || 0
              const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0
              return (
                <div key={slug} className="glass-panel" style={{ padding: '1rem 1.25rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '0.6rem' }}>
                    <span style={{
                      width: '8px', height: '8px', borderRadius: '50%',
                      background: 'var(--accent)', animation: 'pulse-dot 1.5s infinite', flexShrink: 0,
                    }} />
                    <Link to={adminPath(`novels/${slug}`)} style={{ fontWeight: 700, color: 'var(--text-main)', fontSize: '0.95rem' }}>
                      {titles[slug] || slug}
                    </Link>
                    {s.current_model && (
                      <span style={{
                        fontSize: '0.7rem', padding: '2px 8px', borderRadius: '99px',
                        background: 'rgba(255,255,255,0.06)', color: 'var(--text-muted)',
                        border: '1px solid var(--border-panel)',
                      }}>
                        {s.current_model}
                      </span>
                    )}
                    <button
                      onClick={() => handleStop(slug)}
                      className="btn btn-danger"
                      style={{ marginLeft: 'auto', padding: '6px 12px', fontSize: '0.78rem', minHeight: '36px' }}
                    >
                      <Square size={12} fill="currentColor" stroke="none" /> Dừng
                    </button>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '4px' }}>
                    <span style={{
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '70%',
                    }}>
                      {s.current_chapter || 'Đang xử lý...'}
                    </span>
                    <span style={{ fontWeight: 700, color: 'var(--accent)' }}>{current}/{total} ({pct}%)</span>
                  </div>
                  <div style={{ height: '8px', background: 'rgba(255,255,255,0.06)', borderRadius: '99px', overflow: 'hidden' }}>
                    <div style={{
                      height: '100%', borderRadius: '99px',
                      background: 'linear-gradient(90deg, #3b82f6 0%, #8b5cf6 100%)',
                      width: `${pct}%`, transition: 'width 0.5s ease',
                      boxShadow: '0 0 8px rgba(59,130,246,0.4)',
                    }} />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* ── Phiên gần nhất ── */}
      <section>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.85rem' }}>
          <h2 style={{
            fontSize: '1rem', fontWeight: 700,
            display: 'flex', alignItems: 'center', gap: '8px', margin: 0,
          }}>
            <ScrollText size={17} style={{ color: 'var(--accent)' }} /> Phiên gần nhất
          </h2>
          <Link to={adminPath('logs')} style={{ fontSize: '0.8rem', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
            Xem tất cả <ChevronRight size={13} />
          </Link>
        </div>

        {sessions === null ? (
          <div className="glass-panel" style={{ padding: '1.25rem', color: 'var(--text-muted)', fontSize: '0.88rem' }}>
            Đang tải...
          </div>
        ) : sessions.length === 0 ? (
          <div className="glass-panel" style={{ padding: '1.25rem', color: 'var(--text-muted)', fontSize: '0.88rem' }}>
            Chưa có phiên dịch nào.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {sessions.map(s => (
              <div key={s.filename} className="glass-panel" style={{
                display: 'flex', alignItems: 'center', gap: '0.75rem',
                padding: '0.7rem 1rem', flexWrap: 'wrap',
              }}>
                <span style={{
                  fontWeight: 600, fontSize: '0.85rem', flex: '1 1 140px', minWidth: 0,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {s.novel_title || s.novel_slug || '—'}
                </span>
                <SessionStatusPill status={s.status} />
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                  {fmtDate(s.started_at)}
                </span>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                  {s.chapters_done || 0} chương
                </span>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                  ⏱ {fmtDuration(s.duration_sec)}
                </span>
                <span style={{ fontSize: '0.75rem', color: '#fbbf24', whiteSpace: 'nowrap' }}>
                  {fmtTokens(s.total_tokens)} tkn
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── Phiên bản hệ thống ── */}
      <VersionStatusSection versionInfo={versionInfo} />

      <style>{`@keyframes pulse-dot { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.4;transform:scale(0.7)} }`}</style>
    </div>
  )
}

function StatCard({ icon, label, value, color }) {
  return (
    <div className="glass-panel" style={{ padding: '1rem', textAlign: 'center' }}>
      <div style={{ color, marginBottom: '4px', display: 'flex', justifyContent: 'center' }}>{icon}</div>
      <div style={{ fontSize: '1.5rem', fontWeight: 800, color, lineHeight: 1.2, fontFamily: 'Outfit, sans-serif' }}>{value}</div>
      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '3px' }}>{label}</div>
    </div>
  )
}
StatCard.propTypes = {
  icon: PropTypes.node,
  label: PropTypes.node,
  value: PropTypes.node,
  color: PropTypes.string,
};


function SessionStatusPill({ status }) {
  const cfg = {
    done:    { color: '#6ee7b7', bg: 'rgba(16,185,129,0.1)',  border: 'rgba(16,185,129,0.25)', label: '✓ Xong' },
    error:   { color: '#fca5a5', bg: 'rgba(239,68,68,0.1)',  border: 'rgba(239,68,68,0.25)',  label: '✕ Lỗi' },
    partial: { color: '#fb923c', bg: 'rgba(251,146,60,0.1)', border: 'rgba(251,146,60,0.25)', label: '~ Một phần' },
  }[status] || { color: 'var(--text-muted)', bg: 'transparent', border: 'var(--border-panel)', label: status }

  return (
    <span style={{
      fontSize: '0.68rem', fontWeight: 600, padding: '1px 7px', borderRadius: '99px',
      background: cfg.bg, color: cfg.color, border: `1px solid ${cfg.border}`, flexShrink: 0,
    }}>
      {cfg.label}
    </span>
  )
}
SessionStatusPill.propTypes = {
  status: PropTypes.string,
};

function VersionStatusSection({ versionInfo }) {
  const bundleSha = typeof __APP_COMMIT_SHA__ === 'string' ? __APP_COMMIT_SHA__ : 'dev'
  const bundleTime = typeof __APP_BUILD_TIME__ === 'string' ? __APP_BUILD_TIME__ : null
  const workerSha = versionInfo?.worker?.commit_sha || null
  const assetsSha = versionInfo?.assets?.commit_sha || null
  const cfVersionId = versionInfo?.worker?.cf_version_id || null

  const knownShas = [bundleSha, workerSha, assetsSha].filter(Boolean)
  const allMatch = Boolean(workerSha && assetsSha && knownShas.every(s => s === bundleSha))
  const hasMismatch = Boolean(
    (workerSha && workerSha !== bundleSha) ||
    (assetsSha && assetsSha !== bundleSha) ||
    (workerSha && assetsSha && workerSha !== assetsSha)
  )

  return (
    <section style={{ marginTop: '1.75rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.85rem', gap: '0.5rem', flexWrap: 'wrap' }}>
        <h2 style={{
          fontSize: '1rem', fontWeight: 700,
          display: 'flex', alignItems: 'center', gap: '8px', margin: 0,
        }}>
          <GitCommitHorizontal size={17} style={{ color: 'var(--accent)' }} /> Phiên bản hệ thống
        </h2>
        {versionInfo && (
          <span style={{
            fontSize: '0.72rem', fontWeight: 600, padding: '2px 9px', borderRadius: '99px',
            background: allMatch ? 'rgba(16,185,129,0.12)' : hasMismatch ? 'rgba(239,68,68,0.12)' : 'rgba(251,191,36,0.12)',
            color: allMatch ? '#6ee7b7' : hasMismatch ? '#fca5a5' : '#fde68a',
            border: `1px solid ${allMatch ? 'rgba(16,185,129,0.3)' : hasMismatch ? 'rgba(239,68,68,0.3)' : 'rgba(251,191,36,0.3)'}`,
          }}>
            {allMatch ? '✓ Đồng bộ' : hasMismatch ? '⚠ Lệch phiên bản' : 'Chưa gắn SHA deploy'}
          </span>
        )}
      </div>
      <div className="glass-panel" style={{ padding: '0.9rem 1rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem', fontSize: '0.8rem' }}>
        <div>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>Trình duyệt đang chạy</div>
          <div style={{ fontWeight: 600, fontFamily: 'monospace' }}>{bundleSha}</div>
          {bundleTime && <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>{fmtDate(bundleTime)}</div>}
        </div>
        <div>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>Static Assets (/version.json)</div>
          <div style={{ fontWeight: 600, fontFamily: 'monospace' }}>{assetsSha || '—'}</div>
        </div>
        <div>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>Worker (/api/version)</div>
          <div style={{ fontWeight: 600, fontFamily: 'monospace' }}>{workerSha || '—'}</div>
          {cfVersionId && (
            <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem', fontFamily: 'monospace' }}>
              CF: {cfVersionId.slice(0, 8)}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
VersionStatusSection.propTypes = {
  versionInfo: PropTypes.shape({
    worker: PropTypes.object,
    assets: PropTypes.object,
  }),
};

function UserCultivationSection({ data, loading, error, onRefresh }) {
  const summary = data?.summary || null
  const rows = useMemo(() => buildUserStatsRows(summary), [summary])
  const recentUsers = Array.isArray(data?.recent_users) ? data.recent_users : []
  const totalUsers = summary?.total_users ?? 0

  return (
    <section style={{ marginBottom: '1.75rem' }}>
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        marginBottom: '0.85rem', gap: '0.5rem', flexWrap: 'wrap',
      }}>
        <h2 style={{
          fontSize: '1rem', fontWeight: 700,
          display: 'flex', alignItems: 'center', gap: '8px', margin: 0,
        }}>
          <Users size={17} style={{ color: 'var(--accent)' }} /> Đạo hữu đăng nhập (Tu hành &amp; Bế quan)
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          {data?.date_vn && (
            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
              Giờ VN: {data.date_vn}
            </span>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="btn"
            style={{
              padding: '4px 10px', fontSize: '0.75rem', minHeight: '30px',
              display: 'inline-flex', alignItems: 'center', gap: '5px',
              background: 'rgba(255,255,255,0.06)', border: '1px solid var(--border-panel)',
              color: 'var(--text-main)',
            }}
          >
            <RefreshCw size={12} /> {loading ? 'Đang tải...' : 'Làm mới'}
          </button>
        </div>
      </div>

      {error ? (
        <div className="glass-panel" style={{ padding: '1rem 1.25rem', color: '#fca5a5', fontSize: '0.85rem' }}>
          {error}
        </div>
      ) : !summary ? (
        <div className="glass-panel" style={{ padding: '1rem 1.25rem', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
          Đang tải thống kê đạo hữu...
        </div>
      ) : (
        <div className="glass-panel" style={{ padding: '1rem 1.15rem' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-panel)', color: 'var(--text-muted)', fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                  <th style={{ textAlign: 'left', padding: '0.5rem 0.6rem' }}>Trạng thái</th>
                  <th style={{ textAlign: 'right', padding: '0.5rem 0.6rem', whiteSpace: 'nowrap' }}>Hôm nay</th>
                  <th style={{ textAlign: 'right', padding: '0.5rem 0.6rem', whiteSpace: 'nowrap' }}>Trong tháng</th>
                  <th style={{ textAlign: 'right', padding: '0.5rem 0.6rem', whiteSpace: 'nowrap' }}>Tổng (Total)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.key} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <td style={{ padding: '0.6rem' }}>
                      <div style={{ fontWeight: 700, color: row.color }}>{row.label}</div>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{row.hint}</div>
                    </td>
                    <td style={{ textAlign: 'right', padding: '0.6rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                      {fmtNumber(row.today)}
                    </td>
                    <td style={{ textAlign: 'right', padding: '0.6rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                      {fmtNumber(row.month)}
                    </td>
                    <td style={{ textAlign: 'right', padding: '0.6rem', fontWeight: 800, color: row.color, fontVariantNumeric: 'tabular-nums' }}>
                      {fmtNumber(row.total)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td style={{ padding: '0.65rem 0.6rem 0.35rem', fontWeight: 700 }}>
                    Tổng đạo hữu
                    <span style={{ fontWeight: 400, fontSize: '0.73rem', color: 'var(--text-muted)', marginLeft: '0.5rem' }}>
                      ({fmtNumber(summary.active_sessions)} phiên mở · {fmtNumber(summary.google_users)} Google · {fmtNumber(summary.password_users)} mật khẩu)
                    </span>
                  </td>
                  <td colSpan={3} style={{ textAlign: 'right', padding: '0.65rem 0.6rem 0.35rem', fontWeight: 800, fontSize: '0.95rem', color: 'var(--accent)', fontVariantNumeric: 'tabular-nums' }}>
                    {fmtNumber(totalUsers)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          {recentUsers.length > 0 && (
            <div style={{ marginTop: '1rem', paddingTop: '0.85rem', borderTop: '1px solid var(--border-panel)' }}>
              <div style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-muted)', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                Đạo hữu gần đây ({recentUsers.length})
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.06)', color: 'var(--text-muted)', fontSize: '0.71rem' }}>
                      <th style={{ textAlign: 'left', padding: '0.4rem 0.5rem' }}>Đạo hữu</th>
                      <th style={{ textAlign: 'left', padding: '0.4rem 0.5rem' }}>Phương thức</th>
                      <th style={{ textAlign: 'left', padding: '0.4rem 0.5rem' }}>Trạng thái</th>
                      <th style={{ textAlign: 'right', padding: '0.4rem 0.5rem' }}>Đăng nhập cuối</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentUsers.map(u => {
                      const pill = formatCultivationStatus(u.status)
                      return (
                        <tr key={u.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                          <td style={{ padding: '0.45rem 0.5rem' }}>
                            <div style={{ fontWeight: 600, color: 'var(--text-main)' }}>{u.name || '(Chưa đặt tên)'}</div>
                            <div style={{ fontSize: '0.71rem', color: 'var(--text-muted)' }}>{u.email}</div>
                          </td>
                          <td style={{ padding: '0.45rem 0.5rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {formatLoginMethod(u.method)}
                          </td>
                          <td style={{ padding: '0.45rem 0.5rem', whiteSpace: 'nowrap' }}>
                            <span style={{
                              fontSize: '0.68rem', fontWeight: 600, padding: '1px 8px', borderRadius: '99px',
                              background: pill.bg, color: pill.color, border: `1px solid ${pill.border}`,
                            }}>
                              {pill.label}{u.active_sessions > 1 ? ` (${u.active_sessions})` : ''}
                            </span>
                          </td>
                          <td style={{ padding: '0.45rem 0.5rem', textAlign: 'right', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {u.last_login_at ? fmtDate(u.last_login_at) : (u.created_at ? fmtDate(u.created_at) : '—')}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
UserCultivationSection.propTypes = {
  data: PropTypes.shape({
    date_vn: PropTypes.string,
    summary: PropTypes.object,
    recent_users: PropTypes.arrayOf(PropTypes.object),
  }),
  loading: PropTypes.bool,
  error: PropTypes.string,
  onRefresh: PropTypes.func.isRequired,
};
