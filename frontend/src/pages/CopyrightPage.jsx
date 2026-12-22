import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Scale, Mail, Copy, Check } from 'lucide-react'
import { cachedGet } from '../utils/apiCache'
import useDocumentTitle from '../hooks/useDocumentTitle'
import '../styles/library-epub.css'

const UPDATED_AT = '22/12/2026'

const DMCA_TEMPLATE = [
  'Tiêu đề: [Bản quyền / DMCA] Yêu cầu gỡ bỏ nội dung trên Hắc Đạo Truyện',
  '',
  '1. Họ tên / Đơn vị chủ sở hữu quyền tác giả (hoặc người được uỷ quyền):',
  '2. Email / Số điện thoại liên hệ:',
  '3. Tên tác phẩm gốc & tác giả:',
  '4. Đường dẫn (URL) chính xác cần gỡ bỏ trên hacdaotruyen.com:',
  '5. Tài liệu / đường dẫn chứng minh quyền sở hữu hoặc giấy uỷ quyền:',
  '6. Cam kết: Tôi cam đoan thông tin trên là chính xác và tôi là chủ sở hữu quyền tác giả hoặc được uỷ quyền hợp pháp hành động thay mặt chủ sở hữu.',
].join('\n')

/**
 * Trang /ban-quyen — Chính sách bản quyền, tôn trọng quyền tác giả & quy trình
 * tiếp nhận yêu cầu gỡ bỏ nội dung (DMCA / Takedown).
 * Email liên hệ lấy từ GET /api/config (contact_email, Worker đọc env CONTACT_EMAIL)
 * — không hardcode email cá nhân trong mã nguồn.
 */
export default function CopyrightPage() {
  useDocumentTitle('Bản quyền & Yêu cầu gỡ bỏ (DMCA)')
  const [contactEmail, setContactEmail] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let alive = true
    cachedGet('/config', { ttl: 60 * 60 * 1000 })
      .then(data => {
        const email = typeof data?.contact_email === 'string' ? data.contact_email.trim() : ''
        if (alive && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) setContactEmail(email)
      })
      .catch(() => { /* chưa cấu hình CONTACT_EMAIL → dùng hướng dẫn chung */ })
    return () => { alive = false }
  }, [])

  const handleCopyTemplate = async () => {
    try {
      await navigator.clipboard.writeText(DMCA_TEMPLATE)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2500)
    } catch { /* trình duyệt chặn clipboard */ }
  }

  const mailtoHref = contactEmail
    ? `mailto:${contactEmail}?subject=${encodeURIComponent('[Bản quyền / DMCA] Yêu cầu gỡ bỏ nội dung')}&body=${encodeURIComponent(DMCA_TEMPLATE)}`
    : ''

  return (
    <div className="container animate-fade-in privacy-page">
      <article className="glass-panel privacy-page__body">
        <header className="privacy-page__head">
          <span className="auth-panel__icon" aria-hidden="true"><Scale size={22} /></span>
          <h1>Bản quyền &amp; Yêu cầu gỡ bỏ (DMCA)</h1>
          <p className="privacy-page__meta">Cập nhật lần cuối: {UPDATED_AT}</p>
        </header>

        <p>
          Hắc Đạo Truyện tôn trọng quyền sở hữu trí tuệ của tác giả, dịch giả, nhà xuất bản và các đơn vị
          nắm giữ bản quyền hợp pháp. Chúng tôi ưu tiên phát triển kho sách thuộc{' '}
          <strong>Phạm vi công cộng (Public Domain)</strong> (Wikisource, Project Gutenberg theo Điều 27 Luật
          Sở hữu trí tuệ Việt Nam) và sẵn sàng xử lý gỡ bỏ nhanh chóng mọi nội dung bị phản ánh xâm phạm quyền tác giả.
        </p>

        <h2>1. Phạm vi áp dụng &amp; Quyền khiếu nại</h2>
        <p>
          Nếu bạn là tác giả, nhà xuất bản, đơn vị nắm bản quyền hoặc người được uỷ quyền hợp pháp và phát hiện
          nội dung (truyện, chương dịch, tệp EPUB, ảnh bìa hoặc thông tin mô tả) trên{' '}
          <code>hacdaotruyen.com</code> sử dụng tác phẩm của bạn khi chưa được cho phép, vui lòng gửi thông báo
          yêu cầu gỡ bỏ cho chúng tôi theo quy trình bên dưới.
        </p>

        <h2>2. Thông tin cần có trong yêu cầu gỡ bỏ</h2>
        <p>Để chúng tôi xác minh chính xác và xử lý nhanh nhất, yêu cầu vui lòng nêu rõ:</p>
        <ul>
          <li><strong>Thông tin người gửi:</strong> họ tên, đơn vị (nếu có) và địa chỉ email liên hệ phản hồi.</li>
          <li><strong>Tác phẩm được bảo hộ:</strong> tên tác phẩm, tên tác giả và đường dẫn nguồn gốc/xuất bản chính thức (nếu có).</li>
          <li><strong>Đường dẫn vi phạm cụ thể:</strong> URL chính xác của trang truyện, chương hoặc mục EPUB trên <code>hacdaotruyen.com</code>.</li>
          <li><strong>Căn cứ quyền sở hữu:</strong> giấy chứng nhận đăng ký quyền tác giả, hợp đồng xuất bản/chuyển quyền, hoặc thư uỷ quyền hợp lệ.</li>
          <li><strong>Cam kết thiện chí:</strong> xác nhận thông tin cung cấp là trung thực và việc sử dụng nội dung bị phản ánh chưa được chủ sở hữu cho phép.</li>
        </ul>

        <h2>3. Quy trình &amp; Thời gian xử lý (24–48 giờ)</h2>
        <ul>
          <li><strong>Tiếp nhận:</strong> chúng tôi xác nhận đã nhận yêu cầu trong vòng 24 giờ làm việc.</li>
          <li><strong>Gỡ hiển thị (Takedown):</strong> đối với yêu cầu hợp lệ, nội dung sẽ được gỡ khỏi toàn bộ đường đọc công khai, mục lục, tìm kiếm, sitemap và xoá khỏi bộ nhớ đệm (edge cache) trong vòng <strong>24–48 giờ</strong>.</li>
          <li><strong>Phản hồi xác nhận:</strong> chúng tôi gửi email thông báo kết quả ngay sau khi hoàn tất việc gỡ bỏ.</li>
        </ul>

        <h2>4. Kênh tiếp nhận yêu cầu bản quyền</h2>
        <p>
          {contactEmail ? (
            <>
              Vui lòng gửi yêu cầu trực tiếp tới email tiếp nhận bản quyền:{' '}
              <a href={mailtoHref} style={{ fontWeight: 700 }}>{contactEmail}</a>.
            </>
          ) : (
            <>
              Kênh email tiếp nhận bản quyền đang được quản trị viên cập nhật trong cấu hình hệ thống.
              Trong thời gian này, vui lòng liên hệ quản trị viên qua kênh hỗ trợ công bố trên trang.
            </>
          )}
        </p>

        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', margin: '0.85rem 0 1rem' }}>
          {mailtoHref && (
            <a href={mailtoHref} className="btn btn-primary" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <Mail size={15} aria-hidden="true" /> Gửi email yêu cầu gỡ bỏ
            </a>
          )}
          <button
            type="button"
            onClick={handleCopyTemplate}
            className="btn"
            style={{
              display: 'inline-flex', alignItems: 'center', gap: '6px',
              background: 'rgba(255,255,255,0.06)', border: '1px solid var(--border-panel)',
              color: 'var(--text-main)',
            }}
          >
            {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
            {copied ? 'Đã sao chép mẫu' : 'Sao chép mẫu yêu cầu'}
          </button>
        </div>

        <pre style={{
          whiteSpace: 'pre-wrap',
          fontSize: '0.8rem',
          lineHeight: 1.55,
          padding: '0.85rem 1rem',
          borderRadius: '10px',
          background: 'rgba(255,255,255,0.04)',
          border: '1px solid var(--border-panel)',
          color: 'var(--text-muted)',
          margin: '0 0 1.25rem',
          fontFamily: 'inherit',
        }}>
          {DMCA_TEMPLATE}
        </pre>

        <h2>5. Điều khoản sử dụng &amp; Dữ liệu bên thứ ba</h2>
        <ul>
          <li>Người dùng tự chịu trách nhiệm đối với nội dung bình luận, đề cử truyện và đóng góp gửi lên hệ thống; nghiêm cấm đăng tải nội dung vi phạm pháp luật hoặc quyền sở hữu trí tuệ của bên thứ ba.</li>
          <li>Dữ liệu mã nguồn mở và bộ dữ liệu ngôn ngữ sử dụng trên trang được ghi nhận tại <a href="/THIRD_PARTY_LICENSES.txt">Giấy phép bên thứ ba</a>.</li>
          <li>Cách chúng tôi xử lý dữ liệu người dùng được trình bày tại <Link to="/chinh-sach-bao-mat">Chính sách bảo mật</Link>.</li>
        </ul>
      </article>
    </div>
  )
}
