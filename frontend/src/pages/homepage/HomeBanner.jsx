import { Link } from 'react-router-dom'
import { BookMarked, Flame, Sparkles } from 'lucide-react'
import { BrandMark } from '../../components/BrandLogo'

/**
 * HomeBanner — Banner thương hiệu đầu trang chủ (nền thủy mặc /images/hero-banner.webp).
 * Giữ chiều cao gọn để không đẩy Hero "Xem Nhiều Nhất" xuống quá sâu trên màn hình đầu,
 * đồng thời cung cấp thẻ <h1> ngữ nghĩa cho trang chủ và lối vào nhanh các kho truyện.
 */
export default function HomeBanner() {
  // fetchpriority viết thường: React 18 báo console.error với prop camelCase `fetchPriority`
  // (tương tự NovelCover.jsx), khiến tests/browser/smoke.py đánh rớt CI.
  const priorityAttrs = { fetchpriority: 'high' }
  return (
    <section className="hp-brand-banner hp-enter" aria-label="Giới thiệu Hắc Đạo Truyện">
      <img
        src="/images/hero-banner.webp"
        alt=""
        aria-hidden="true"
        className="hp-brand-banner__art"
        width="1600"
        height="520"
        decoding="async"
        {...priorityAttrs}
      />
      <div className="hp-brand-banner__scrim" aria-hidden="true" />
      <div className="hp-brand-banner__inner">
        <div className="hp-brand-banner__badge-row">
          <span className="hp-brand-banner__kicker">
            <Sparkles size={13} aria-hidden="true" />
            Hắc Đạo Thư Các • Phản Diện &amp; Ma Đạo
          </span>
        </div>

        <div className="hp-brand-banner__head">
          <span className="hp-brand-banner__seal" aria-hidden="true">
            <BrandMark size={56} priority />
          </span>
          <div className="hp-brand-banner__titles">
            <h1 className="hp-brand-banner__title">
              Hắc Đạo <span>Truyện</span>
            </h1>
            <p className="hp-brand-banner__sub">
              Phản Diện, Ma Đạo, Tiên Hiệp &amp; Huyền Huyễn dịch mượt — cập nhật chương mới liên tục, tải EPUB đọc offline.
            </p>
          </div>
        </div>

        <div className="hp-brand-banner__actions">
          <Link to="/cap-nhat" className="hp-brand-banner__pill hp-brand-banner__pill--primary hd-press">
            <Sparkles size={14} aria-hidden="true" /> Mới cập nhật
          </Link>
          <Link to="/epub" className="hp-brand-banner__pill hd-press">
            <BookMarked size={14} aria-hidden="true" /> Kho EPUB Offline
          </Link>
          <Link to="/cho-dich" className="hp-brand-banner__pill hd-press">
            <Flame size={14} aria-hidden="true" /> Truyện chờ dịch
          </Link>
        </div>
      </div>
    </section>
  )
}
