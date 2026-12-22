/**
 * Đường dẫn khu vực quản trị (ẩn khỏi giao diện người dùng và robots.txt).
 * Gom tập trung để mọi route, redirect và link nội bộ quản trị luôn đồng nhất.
 */
export const ADMIN_BASE = '/basaadmin'
export const ADMIN_LOGIN = '/basaadmin/login'

export function adminPath(sub = '') {
  const clean = String(sub || '').replace(/^\/+/, '')
  return clean ? `${ADMIN_BASE}/${clean}` : ADMIN_BASE
}
