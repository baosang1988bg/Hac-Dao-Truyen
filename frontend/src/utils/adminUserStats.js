/**
 * Pure helpers cho bảng thống kê người dùng đăng nhập trong AdminDashboard
 * (GET /api/admin/user-stats). Tách riêng để dễ unit test không cần DOM.
 */

export function buildUserStatsRows(summary) {
  const s = summary || {}
  const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : 0
  }
  const total = num(s.total_users)
  const cultivatingToday = num(s.cultivating_today)
  const cultivatingMonth = num(s.cultivating_month)
  const cultivatingTotal = num(s.cultivating_total)

  return [
    {
      key: 'cultivating',
      label: 'Đang tu hành',
      hint: 'Có đăng nhập (hôm nay / tháng) · Phiên còn hạn (tổng)',
      color: '#6ee7b7',
      today: cultivatingToday,
      month: cultivatingMonth,
      total: cultivatingTotal,
    },
    {
      key: 'secluded',
      label: 'Đang bế quan',
      hint: 'Chưa đăng nhập lại / không còn phiên hoạt động',
      color: '#94a3b8',
      today: s.secluded_today != null ? num(s.secluded_today) : Math.max(0, total - cultivatingToday),
      month: s.secluded_month != null ? num(s.secluded_month) : Math.max(0, total - cultivatingMonth),
      total: s.secluded_total != null ? num(s.secluded_total) : Math.max(0, total - cultivatingTotal),
    },
    {
      key: 'new_disciples',
      label: 'Nhập môn mới',
      hint: 'Tài khoản đăng ký mới',
      color: '#fbbf24',
      today: num(s.new_today),
      month: num(s.new_month),
      total,
    },
  ]
}

export function formatLoginMethod(method) {
  if (method === 'google') return 'Google'
  if (method === 'both') return 'Google + Mật khẩu'
  return 'Mật khẩu'
}

export function formatCultivationStatus(status) {
  if (status === 'cultivating') {
    return {
      label: 'Đang tu hành',
      color: '#6ee7b7',
      bg: 'rgba(16,185,129,0.12)',
      border: 'rgba(16,185,129,0.28)',
    }
  }
  return {
    label: 'Bế quan',
    color: '#94a3b8',
    bg: 'rgba(148,163,184,0.1)',
    border: 'rgba(148,163,184,0.25)',
  }
}
