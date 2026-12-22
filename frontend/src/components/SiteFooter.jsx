import { Link } from 'react-router-dom'
import { ArrowUp, BookMarked, BookOpenCheck, Compass, FileText, History, Library, MessageSquare, Scale, ShieldCheck, Sparkles, User, WifiOff } from 'lucide-react'
import BrandLogo from './BrandLogo'
import { prefersReducedMotion } from '../utils/motion'
import { SEO_GENRE_SLUGS } from '../utils/genreLabels'

const FOOTER_SEO_GENRES = Object.entries(SEO_GENRE_SLUGS)

/**
 * SiteFooter — Chân trang chính của khu vực guest.
 * Giữ lại class .app-footer / .app-footer__text / .app-footer__link để tương thích
 * padding chừa chỗ cho BottomTabBar trên mobile và độ tương phản WCAG AA.
 */
export default function SiteFooter() {
  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }

  return (
    <footer className="app-footer site-footer">
      <div className="site-footer__inner">
        <div className="site-footer__grid">
          {/* Cột thương hiệu */}
          <div className="site-footer__brand">
            <Link to="/" className="site-footer__logo-link" aria-label="Hắc Đạo Truyện — Về trang chủ">
              <BrandLogo size={46} showSubtitle subtitle="Phản Diện • Ma Đạo • Tiên Hiệp" />
            </Link>
            <p className="site-footer__desc">
              Thư viện tiểu thuyết dịch tiếng Việt miễn phí — đọc online mượt mà trên mọi thiết bị,
              cập nhật chương mới đều đặn và hỗ trợ tải EPUB đọc offline.
            </p>
            <div className="site-footer__badges" aria-label="Tính năng nổi bật">
              <span className="site-footer__badge">
                <Sparkles size={13} aria-hidden="true" /> Cập nhật liên tục
              </span>
              <span className="site-footer__badge">
                <BookMarked size={13} aria-hidden="true" /> Kho EPUB
              </span>
              <span className="site-footer__badge">
                <WifiOff size={13} aria-hidden="true" /> Đọc Offline
              </span>
            </div>
          </div>

          {/* Cột Khám phá */}
          <nav className="site-footer__col" aria-label="Khám phá truyện">
            <h3 className="site-footer__heading">Khám phá</h3>
            <ul className="site-footer__list">
              <li>
                <Link to="/" className="site-footer__navlink">
                  <Compass size={14} aria-hidden="true" /> Trang chủ
                </Link>
              </li>
              <li>
                <Link to="/cap-nhat" className="site-footer__navlink">
                  <Sparkles size={14} aria-hidden="true" /> Mới cập nhật
                </Link>
              </li>
              <li>
                <Link to="/epub" className="site-footer__navlink">
                  <BookMarked size={14} aria-hidden="true" /> Kho EPUB
                </Link>
              </li>
              <li>
                <Link to="/cho-dich" className="site-footer__navlink">
                  <BookOpenCheck size={14} aria-hidden="true" /> Truyện chờ dịch
                </Link>
              </li>
            </ul>
          </nav>

          {/* Cột Cá nhân */}
          <nav className="site-footer__col" aria-label="Tiện ích đọc">
            <h3 className="site-footer__heading">Cá nhân</h3>
            <ul className="site-footer__list">
              <li>
                <Link to="/library" className="site-footer__navlink">
                  <Library size={14} aria-hidden="true" /> Tủ truyện
                </Link>
              </li>
              <li>
                <Link to="/lich-su" className="site-footer__navlink">
                  <History size={14} aria-hidden="true" /> Lịch sử đọc
                </Link>
              </li>
              <li>
                <Link to="/account" className="site-footer__navlink">
                  <User size={14} aria-hidden="true" /> Tài khoản
                </Link>
              </li>
            </ul>
          </nav>

          {/* Cột Thông tin & Pháp lý */}
          <nav className="site-footer__col" aria-label="Thông tin và pháp lý">
            <h3 className="site-footer__heading">Pháp lý &amp; Bản quyền</h3>
            <ul className="site-footer__list">
              <li>
                <Link to="/chinh-sach-bao-mat" className="site-footer__navlink">
                  <ShieldCheck size={14} aria-hidden="true" /> Chính sách bảo mật
                </Link>
              </li>
              <li>
                <Link to="/ban-quyen" className="site-footer__navlink">
                  <Scale size={14} aria-hidden="true" /> Bản quyền &amp; Gỡ bỏ (DMCA)
                </Link>
              </li>
              <li>
                <Link to="/phan-hoi" className="site-footer__navlink">
                  <MessageSquare size={14} aria-hidden="true" /> Phản hồi &amp; Góp ý
                </Link>
              </li>
              <li>
                {/* File tĩnh (frontend/public) — thẻ <a> thường, không qua router SPA.
                    Bắt buộc theo Unicode License v3 vì site nhúng dữ liệu Unihan. */}
                <a href="/THIRD_PARTY_LICENSES.txt" className="site-footer__navlink">
                  <FileText size={14} aria-hidden="true" /> Giấy phép bên thứ ba
                </a>
              </li>
            </ul>
          </nav>
        </div>

        <nav className="site-footer__genres" aria-label="Thể loại truyện phổ biến">
          <span className="site-footer__genres-label">Thể loại:</span>
          <div className="site-footer__genres-list">
            {FOOTER_SEO_GENRES.map(([slug, label]) => (
              <Link key={slug} to={`/the-loai/${slug}`} className="site-footer__genre-chip">
                {label}
              </Link>
            ))}
          </div>
        </nav>

        <div className="site-footer__bottom">
          <div className="app-footer__text">
            Hắc Đạo Truyện &copy; 2026 • Dịch truyện bằng AI • Đọc online &amp; tải EPUB miễn phí
          </div>
          <button
            type="button"
            className="site-footer__top-btn hd-press"
            onClick={scrollToTop}
            aria-label="Cuộn lên đầu trang"
          >
            <ArrowUp size={15} aria-hidden="true" />
            <span>Đầu trang</span>
          </button>
        </div>
      </div>
    </footer>
  )
}
