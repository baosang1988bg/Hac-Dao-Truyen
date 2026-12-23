import { Suspense, useEffect } from 'react';
import { Routes, Route, useLocation, useParams } from 'react-router-dom'
import { ADMIN_BASE, ADMIN_LOGIN } from './utils/adminPaths'
import GuestLayout from './layouts/GuestLayout'
import { SpinnerIcon } from './components/shared/ui'
import AppErrorBoundary from './components/AppErrorBoundary'
import AuthProvider from './context/AuthContext'
import { lazyWithReload } from './utils/lazyWithReload'
import { initAnalytics, trackPageView, installClickTracking, installSessionQualityTracking, syncAnalyticsUser } from './utils/analytics'
import { getUserInfo } from './userApi'
import { runWhenIdle } from './utils/idle'
import { genreLabelFromSlug } from './utils/genreLabels'
import './index.css'
import './styles/reading.css'

// Tách HomePage + khu Admin thành chunk riêng để độc giả từ Google vào thẳng
// /novel/:slug hoặc /novel/:slug/read/:chapter không phải tải JS trang chủ & admin.
const HomePage = lazyWithReload(() => import('./pages/HomePage'))
const AdminLayout = lazyWithReload(() => import('./layouts/AdminLayout'))
const RequireAdmin = lazyWithReload(() => import('./components/admin/RequireAdmin'))

// Trang đọc (chi tiết truyện, Reader, Tủ truyện) → chunk riêng. NovelPage được
// prefetch khi trình duyệt rảnh sau khi trang chủ tải xong (xem App bên dưới).
// Mọi trang lazy đi qua lazyWithReload: deploy mới làm chunk hash cũ 404 → tự
// tải lại trang 1 lần thay vì trắng trang.
const NovelPage = lazyWithReload(() => import('./pages/NovelPage'))
const Reader = lazyWithReload(() => import('./pages/Reader'))
const LibraryPage = lazyWithReload(() => import('./pages/LibraryPage'))
const UpdatesPage = lazyWithReload(() => import('./pages/UpdatesPage'))
const HistoryPage = lazyWithReload(() => import('./pages/HistoryPage'))

// Trang phụ / ít dùng (admin, epub, tài khoản, đăng nhập, logs) → tách chunk riêng, tải khi cần
const AccountPage = lazyWithReload(() => import('./pages/AccountPage'))
const LoginPage = lazyWithReload(() => import('./pages/LoginPage'))
const Logs = lazyWithReload(() => import('./pages/Logs'))
const EpubReader = lazyWithReload(() => import('./pages/EpubReader'))
const EpubCatalogPage = lazyWithReload(() => import('./pages/EpubCatalogPage'))
const AuthorPage = lazyWithReload(() => import('./pages/AuthorPage'))
const WaitingQueuePage = lazyWithReload(() => import('./pages/WaitingQueuePage'))
const NotFoundPage = lazyWithReload(() => import('./pages/NotFoundPage'))
const PrivacyPage = lazyWithReload(() => import('./pages/PrivacyPage'))
const CopyrightPage = lazyWithReload(() => import('./pages/CopyrightPage'))
const FeedbackPage = lazyWithReload(() => import('./pages/FeedbackPage'))
const AdminDashboard = lazyWithReload(() => import('./pages/admin/AdminDashboard'))
const AdminNovels = lazyWithReload(() => import('./pages/admin/AdminNovels'))
const AdminNovelDetail = lazyWithReload(() => import('./pages/admin/AdminNovelDetail'))
const AdminNovelRequests = lazyWithReload(() => import('./pages/admin/AdminNovelRequests'))
const AdminGlossarySuggestions = lazyWithReload(() => import('./pages/admin/AdminGlossarySuggestions'))
const AdminEditions = lazyWithReload(() => import('./pages/admin/AdminEditions'))
const AdminUsage = lazyWithReload(() => import('./pages/admin/AdminUsage'))

/** Fallback tối giản khi chờ tải chunk của trang lazy. */
function PageLoading() {
  return (
    <div style={{
      minHeight: '50vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      gap: '10px', color: 'var(--text-muted)', fontSize: '0.9rem',
    }}>
      <SpinnerIcon />
      Đang tải...
    </div>
  )
}

/**
 * Skeleton nhẹ cho trang guest lazy (NovelPage/Reader/LibraryPage): giữ nguyên
 * header/layout, chỉ thay vùng nội dung → không nháy trắng khi chờ chunk.
 */
function PageSkeleton() {
  return (
    <div className="container hd-page-skeleton" role="status" aria-live="polite" aria-label="Đang tải trang">
      <div className="hd-page-skeleton__hero">
        <span className="hd-skel hd-page-skeleton__cover" />
        <div className="hd-page-skeleton__lines">
          <span className="hd-skel hd-page-skeleton__line hd-page-skeleton__line--title" />
          <span className="hd-skel hd-page-skeleton__line" style={{ width: '45%' }} />
          <span className="hd-skel hd-page-skeleton__line" style={{ width: '30%' }} />
        </div>
      </div>
      <span className="hd-skel hd-page-skeleton__line" style={{ height: '120px', marginBottom: '1rem' }} />
      <span className="hd-skel hd-page-skeleton__line" style={{ height: '48px' }} />
    </div>
  )
}

/** Bọc trang lazy trong Suspense riêng để header/layout không bị thay bằng fallback. */
function lazyPage(element) {
  return <Suspense fallback={<PageSkeleton />}>{element}</Suspense>
}

/** Trang đích thể loại chuẩn SEO (/the-loai/:genreSlug) — tái dùng EpubCatalogPage, slug lạ → 404. */
function GenreRoute() {
  const { genreSlug } = useParams()
  const label = genreLabelFromSlug(genreSlug)
  if (!label) return lazyPage(<NotFoundPage />)
  return lazyPage(<EpubCatalogPage lockedGenre={label} />)
}

/**
 * Bản đồ route:
 * - /login                     → đăng nhập admin (standalone, guest không cần login)
 * - /admin/*                   → khu quản trị (RequireAdmin + AdminLayout)
 *     index                    → AdminDashboard
 *     novels                   → AdminNovels
 *     novels/:slug             → AdminNovelDetail
 *     requests                 → AdminNovelRequests
 *     glossary-suggestions     → AdminGlossarySuggestions (duyệt góp ý name)
 *     editions                 → AdminEditions (ẩn/hiện bản dịch phụ)
 *     usage                    → AdminUsage (ước lượng ngân sách sync cục bộ)
 *     logs                     → Logs
 * - /logs                      → redirect /admin/logs (tương thích link cũ)
 * - Guest (public, GuestLayout):
 *     /                        → HomePage
 *     /cap-nhat                → UpdatesPage (nhật ký chương mới, GET /api/updates)
 *     /library                 → LibraryPage
 *     /lich-su                 → HistoryPage (lịch sử đọc: Đang đọc / Đã đọc xong / Đang theo dõi)
 *     /account                 → AccountPage (đăng nhập/đăng ký USER + theo dõi + quản lý tài khoản)
 *     /chinh-sach-bao-mat      → PrivacyPage (chính sách bảo mật, link ở footer + hộp đăng nhập)
 *     /novel/:slug             → NovelPage
 *     /novel/:slug/read/:chapter → Reader
 */
/** Bắn page_view GA4 mỗi khi route SPA đổi (gtag mặc định chỉ bắn 1 lần lúc tải script). */
function AnalyticsTracker() {
  const location = useLocation()
  useEffect(() => {
    trackPageView(location.pathname + location.search)
  }, [location.pathname, location.search])
  return null
}

function App() {
  const { pathname } = useLocation()
  // initAnalytics idempotent: trackPageView (effect của component con, chạy
  // TRƯỚC effect này) cũng tự khởi tạo → page_view trang đích không bị mất.
  useEffect(() => {
    if (!initAnalytics()) return
    installClickTracking()
    installSessionQualityTracking()
    syncAnalyticsUser(getUserInfo())
  }, [])

  // Prefetch chunk NovelPage khi trang đã tải xong + trình duyệt rảnh: click
  // vào một truyện từ trang chủ sẽ không phải chờ tải JS.
  useEffect(() => {
    let cancelIdle = () => {}
    const schedule = () => {
      // preload dùng chung factory với lazy, tự nuốt lỗi (offline / chunk cũ).
      cancelIdle = runWhenIdle(() => { NovelPage.preload() }, { timeout: 4000 })
    }
    if (document.readyState === 'complete') schedule()
    else window.addEventListener('load', schedule, { once: true })
    return () => {
      window.removeEventListener('load', schedule)
      cancelIdle()
    }
  }, [])

  // AuthProvider: trạng thái đăng nhập người dùng + hộp đăng nhập dùng chung
  // (requireLogin) — nằm trong BrowserRouter (main.jsx) để LoginDialog dùng Link.
  return (
    <AuthProvider>
    <Suspense fallback={<PageLoading />}>
    <AnalyticsTracker />
    <AppErrorBoundary resetKey={pathname}>
    <Routes>
      <Route path={ADMIN_LOGIN} element={<LoginPage />} />

      <Route
        path={ADMIN_BASE}
        element={
          <RequireAdmin>
            <AdminLayout />
          </RequireAdmin>
        }
      >
        <Route index element={<AdminDashboard />} />
        <Route path="novels" element={<AdminNovels />} />
        <Route path="novels/:slug" element={<AdminNovelDetail />} />
        <Route path="requests" element={<AdminNovelRequests />} />
        <Route path="glossary-suggestions" element={<AdminGlossarySuggestions />} />
        <Route path="editions" element={<AdminEditions />} />
        <Route path="usage" element={<AdminUsage />} />
        <Route path="logs" element={<Logs />} />
      </Route>

      <Route element={<GuestLayout />}>
        <Route path="/" element={lazyPage(<HomePage />)} />
        <Route path="/cap-nhat" element={lazyPage(<UpdatesPage />)} />
        <Route path="/library" element={lazyPage(<LibraryPage />)} />
        <Route path="/lich-su" element={lazyPage(<HistoryPage />)} />
        <Route path="/account" element={lazyPage(<AccountPage />)} />
        <Route path="/novel/:slug" element={lazyPage(<NovelPage />)} />
        <Route path="/novel/:slug/read/:chapter" element={lazyPage(<Reader />)} />
        <Route path="/novel/:slug/epub-reader" element={lazyPage(<EpubReader />)} />
        <Route path="/epub" element={lazyPage(<EpubCatalogPage />)} />
        <Route path="/the-loai/:genreSlug" element={<GenreRoute />} />
        <Route path="/tac-gia/:author" element={lazyPage(<AuthorPage />)} />
        <Route path="/cho-dich" element={lazyPage(<WaitingQueuePage />)} />
        <Route path="/chinh-sach-bao-mat" element={lazyPage(<PrivacyPage />)} />
        <Route path="/ban-quyen" element={lazyPage(<CopyrightPage />)} />
        <Route path="/phan-hoi" element={lazyPage(<FeedbackPage />)} />
        <Route path="*" element={lazyPage(<NotFoundPage />)} />
      </Route>
    </Routes>
    </AppErrorBoundary>
    </Suspense>
    </AuthProvider>
  )
}

export default App
