import { useEffect, useState } from 'react';
import { NavLink, Link, Outlet, useNavigate, useLocation } from 'react-router-dom'
import {
  LayoutDashboard, Library, ScrollText, Inbox,
  ExternalLink, Menu, LogOut, Gauge, Languages, BookCopy,
} from 'lucide-react'
import BrandLogo from '../components/BrandLogo'
import { QUICK_TIMEOUT_MS, fetchWithTimeout } from '../utils/requestTimeout'
import { ADMIN_BASE, ADMIN_LOGIN, adminPath } from '../utils/adminPaths'

/**
 * Layout khu vực quản trị:
 * - Desktop (≥900px): sidebar trái 240px sticky.
 * - Mobile (<900px): sidebar thành drawer off-canvas + overlay, mở bằng hamburger.
 * - Topbar 56px sticky: hamburger (mobile) + badge ADMIN + nút đăng xuất.
 * - KHÔNG có bottom tab bar trong admin.
 */
export default function AdminLayout() {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()

  // Đóng drawer mỗi khi đổi trang
  useEffect(() => { setDrawerOpen(false) }, [location.pathname])

  const handleLogout = () => {
    const token = localStorage.getItem('authToken')
    localStorage.removeItem('authToken')
    localStorage.removeItem('userRole')
    // Best-effort: báo backend hủy token, không chờ kết quả
    if (token) {
      fetchWithTimeout('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }, { timeoutMs: QUICK_TIMEOUT_MS }).catch(() => {})
    }
    navigate(ADMIN_LOGIN)
  }

  const linkCls = ({ isActive }) => `admin-sidebar__link${isActive ? ' active' : ''}`

  return (
    <div className="admin-shell">
      {/* Overlay drawer (mobile) */}
      {drawerOpen && (
        <div className="admin-drawer-overlay" onClick={() => setDrawerOpen(false)} />
      )}

      {/* Sidebar / drawer */}
      <aside className={`admin-sidebar${drawerOpen ? ' is-open' : ''}`}>
        <Link to={ADMIN_BASE} className="admin-sidebar__brand">
          <BrandLogo size={36} priority />
        </Link>

        <NavLink to={ADMIN_BASE} end className={linkCls}>
          <LayoutDashboard size={17} /> Tổng quan
        </NavLink>
        <NavLink to={adminPath('novels')} className={linkCls}>
          <Library size={17} /> Truyện
        </NavLink>
        <NavLink to={adminPath('requests')} className={linkCls}>
          <Inbox size={17} /> Yêu cầu truyện
        </NavLink>
        <NavLink to={adminPath('glossary-suggestions')} className={linkCls}>
          <Languages size={17} /> Góp ý name
        </NavLink>
        <NavLink to={adminPath('editions')} className={linkCls}>
          <BookCopy size={17} /> Bản dịch
        </NavLink>
        <NavLink to={adminPath('logs')} className={linkCls}>
          <ScrollText size={17} /> Nhật ký
        </NavLink>
        <NavLink to={adminPath('usage')} className={linkCls}>
          <Gauge size={17} /> Ngân sách sync
        </NavLink>

        <div className="admin-sidebar__divider" />

        <Link to="/" className="admin-sidebar__link">
          <ExternalLink size={17} /> Xem trang guest
        </Link>
      </aside>

      {/* Nội dung chính */}
      <div className="admin-content">
        <div className="admin-topbar">
          <button
            className="icon-btn admin-topbar__hamburger"
            onClick={() => setDrawerOpen(v => !v)}
            aria-label="Mở menu"
          >
            <Menu size={22} />
          </button>
          <div style={{ flex: 1 }} />
          <span className="admin-topbar__badge">ADMIN</span>
          <button
            className="icon-btn"
            onClick={handleLogout}
            title="Đăng xuất"
            aria-label="Đăng xuất"
          >
            <LogOut size={19} />
          </button>
        </div>

        <main className="admin-main">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
