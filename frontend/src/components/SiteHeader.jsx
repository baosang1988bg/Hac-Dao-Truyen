import { useEffect, useState } from 'react'
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom'
import { Home, Library, Shield, LogIn, BookMarked, Search, Sparkles } from 'lucide-react'
import useHideOnScroll from '../hooks/useHideOnScroll'
import { useUnseenUpdates } from '../hooks/useUpdatesFeed'
import BrandLogo from './BrandLogo'
import UserMenu from './UserMenu'

/**
 * Header trang guest.
 * - Desktop: BrandLogo + nav (Trang chủ / Mới cập nhật + badge / Tủ truyện / Kho EPUB)
 *   + nút Tìm kiếm nhanh (`/`) + UserMenu + Quản trị (admin) hoặc icon đăng nhập quản trị.
 * - Mobile (<769px): thanh mỏng dính đỉnh (sticky), tự ẩn khi cuộn xuống và
 *   hiện lại khi cuộn lên; có nút Tìm kiếm (+ Quản trị nếu là admin). Điều hướng
 *   chính nằm ở BottomTabBar.
 */
export default function SiteHeader() {
  const isAdmin = localStorage.getItem('userRole') === 'admin'
  const hidden = useHideOnScroll()
  const { hasUnseen } = useUnseenUpdates()
  const [scrolled, setScrolled] = useState(false)
  const navigate = useNavigate()
  const { pathname } = useLocation()

  // Báo cho các khối sticky khác (qua biến --hd-header-h) biết header đang ẩn.
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('hd-header-hidden', hidden)
    return () => root.classList.remove('hd-header-hidden')
  }, [hidden])

  // Tạo độ sâu (elevation + viền vàng mảnh) khi trang đã cuộn qua đỉnh.
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  const navCls = ({ isActive }) => `site-header__navlink${isActive ? ' active' : ''}`

  // Nút tìm kiếm: về trang chủ và focus ô tìm kiếm (HomePage đọc state.focusSearch).
  // Đang ở trang chủ thì focus ngay, không cần điều hướng.
  const openSearch = () => {
    if (pathname === '/') {
      const input = document.querySelector('.hp-search-input')
      if (input) {
        input.focus()
        input.scrollIntoView({ block: 'center', behavior: 'smooth' })
        return
      }
    }
    navigate('/', { state: { focusSearch: true } })
  }

  return (
    <header className={`site-header${hidden ? ' is-hidden' : ''}${scrolled ? ' is-scrolled' : ''}`}>
      <div className="site-header__inner">
        <Link to="/" className="site-header__logo" aria-label="Hắc Đạo Truyện — Trang chủ">
          <BrandLogo size={38} priority />
        </Link>

        <nav className="site-header__nav" aria-label="Điều hướng trang">
          <NavLink to="/" end className={navCls}>
            <Home size={16} aria-hidden="true" /> Trang chủ
          </NavLink>
          <NavLink to="/cap-nhat" className={navCls}>
            <Sparkles size={16} aria-hidden="true" />
            <span>Mới cập nhật</span>
            {hasUnseen && <span className="site-header__live-dot" aria-label="Có chương mới" />}
          </NavLink>
          <NavLink to="/library" className={navCls}>
            <Library size={16} aria-hidden="true" /> Tủ truyện
          </NavLink>
          <NavLink to="/epub" className={navCls}>
            <BookMarked size={16} aria-hidden="true" /> Kho EPUB
          </NavLink>
        </nav>

        {/* Mobile: nút hành động gọn bên phải */}
        <div className="site-header__mobile-actions">
          <button
            type="button"
            className="site-header__icon-btn hd-press"
            onClick={openSearch}
            aria-label="Tìm kiếm truyện"
          >
            <Search size={20} aria-hidden="true" />
          </button>
          {isAdmin && (
            <Link
              to="/admin"
              className="site-header__icon-btn hd-press"
              aria-label="Quản trị"
              style={{ color: 'var(--accent)' }}
            >
              <Shield size={19} aria-hidden="true" />
            </Link>
          )}
        </div>

        <div className="site-header__right">
          <button
            type="button"
            className="site-header__search-trigger hd-press"
            onClick={openSearch}
            aria-label="Tìm kiếm truyện hoặc EPUB"
            title="Tìm kiếm nhanh (phím /)"
          >
            <Search size={15} aria-hidden="true" />
            <span>Tìm kiếm</span>
            <kbd aria-hidden="true">/</kbd>
          </button>

          <UserMenu />

          {isAdmin ? (
            <Link to="/admin" className="site-header__navlink site-header__admin-pill">
              <Shield size={15} aria-hidden="true" /> Quản trị
            </Link>
          ) : (
            // Khách không cần lối vào quản trị nổi bật: chỉ còn icon nhỏ, mờ —
            // vẫn truy cập được bằng chuột/bàn phím/trình đọc màn hình.
            <Link
              to="/login"
              className="site-header__navlink site-header__admin-login"
              title="Đăng nhập quản trị"
              aria-label="Đăng nhập quản trị"
            >
              <LogIn size={14} aria-hidden="true" />
            </Link>
          )}
        </div>
      </div>
    </header>
  )
}
