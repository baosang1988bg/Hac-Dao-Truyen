import PropTypes from 'prop-types'

/**
 * BrandMark — Biểu trưng chính thức "Thái Cực Song Ngư Ma Đạo" (Bản 3A:
 * song ngư Basa đối xứng xoay 180° kèm tường vân & linh khí tiên hiệp).
 * Dùng ảnh WebP tách nền trong suốt (/images/logo-mark.webp) để hiển thị
 * sắc nét ở mọi kích thước từ Header/Footer tới Hero Banner và trang Login.
 */
export function BrandMark({ size = 38, priority = false, className = '' }) {
  const priorityAttrs = priority ? { fetchpriority: 'high' } : {}
  return (
    <img
      src="/images/logo-mark.webp"
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      decoding="async"
      {...priorityAttrs}
      className={`brand-mark ${className}`.trim()}
      style={{ width: size, height: size }}
    />
  )
}

BrandMark.propTypes = {
  size: PropTypes.number,
  priority: PropTypes.bool,
  className: PropTypes.string,
}

/**
 * BrandLogo — Khối nhận diện đầy đủ (biểu trưng 3A + wordmark + phụ đề tuỳ chọn).
 * Dùng chung ở SiteHeader, SiteFooter, AdminLayout, LoginPage để giữ nhất quán.
 */
export default function BrandLogo({
  size = 38,
  priority = false,
  showSubtitle = false,
  subtitle = 'Phản Diện • Ma Đạo • Tiên Hiệp',
  stacked = false,
  className = '',
}) {
  return (
    <span className={`brand-logo${stacked ? ' brand-logo--stacked' : ''} ${className}`.trim()}>
      <span className="brand-logo__mark-wrap">
        <BrandMark size={size} priority={priority} />
      </span>
      <span className="brand-logo__text">
        <span className="brand-logo__name">
          <span className="brand-logo__primary">Hắc Đạo</span>{' '}
          <span className="brand-logo__accent">Truyện</span>
        </span>
        {showSubtitle && <span className="brand-logo__sub">{subtitle}</span>}
      </span>
    </span>
  )
}

BrandLogo.propTypes = {
  size: PropTypes.number,
  priority: PropTypes.bool,
  showSubtitle: PropTypes.bool,
  subtitle: PropTypes.string,
  stacked: PropTypes.bool,
  className: PropTypes.string,
}
