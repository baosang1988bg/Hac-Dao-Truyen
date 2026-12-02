---
name: ui-ux-pro-max
description: UI/UX design intelligence and quality checklist for web interfaces, components, design systems, accessibility (WCAG), responsive layout, touch targets, and typography.
---

# UI/UX Pro Max - Design Intelligence & Quality Standards

Bộ kỹ năng hướng dẫn tiêu chuẩn UI/UX, trợ năng (Accessibility WCAG 2.1/2.2 AA), quy chuẩn tương tác mobile-first và danh sách kiểm tra chất lượng (Quality Gates) dành cho giao diện web HacDaoTruyen.

## Khi nào cần áp dụng
Sử dụng skill này khi:
- Thiết kế hoặc tái cấu trúc các component giao diện người dùng (React components).
- Kiểm tra tính tương phản màu sắc (Contrast ratio >= 4.5:1), khả năng đọc sách (Readability) trên nền tối.
- Đảm bảo kích thước bấm tối thiểu trên thiết bị di động (Touch Target >= 44×44px).
- Thiết lập hệ thống khoảng cách (Spacing scale), thứ bậc phông chữ (Typography hierarchy).
- Kiểm tra responsive, tránh cuộn ngang (No horizontal scroll).

---

## 10 Quy tắc Vàng theo Mức độ Ưu tiên (Priority Matrix)

| Mức độ | Danh mục | Yêu cầu bắt buộc (Must Have) | Lỗi cấm (Anti-Patterns) |
|---|---|---|---|
| 1 | **Accessibility (WCAG AA)** | Độ tương phản text tối thiểu 4.5:1 (text lớn 3:1); Focus ring rõ ràng; Thẻ alt ảnh; aria-label cho icon-only button | Xóa viền focus (outline: none không có fallback); Button chỉ có icon mà thiếu ria-label |
| 2 | **Touch & Interaction** | Kích thước chạm tối thiểu 44×44px; Khoảng cách giữa các nút >= 8px; Loading feedback rõ ràng | Chỉ dựa vào hover trên mobile; Chuyển trạng thái giật cục (0ms feedback) |
| 3 | **Performance & CLS** | Giữ chỗ trước cho ảnh/bìa truyện tránh giật layout (CLS < 0.1); Lazy load danh sách chương dài | Layout thrashing do animate thuộc tính reflow; Tải ảnh độ phân giải gốc chưa tối ưu |
| 4 | **Style & Consistency** | Tuân thủ Design Tokens trong \index.css\ (Glassmorphism dark, viền panel, màu accent vàng đồng); Dùng vector SVG (Lucide) | Dùng Emoji làm icon hệ thống; Trộn lẫn phong cách Flat và Skeuomorphic; Hardcode mã màu hex |
| 5 | **Layout & Responsive** | Breakpoint chuẩn (--bp-sm 600px, --bp-md 768px, --bp-lg 1024px); Mobile-first; Không bao giờ để cuộn ngang trang | Chiều rộng cố định px gây tràn màn hình nhỏ; Tự tạo breakpoint lạ ngoài 3 mốc chuẩn |
| 6 | **Typography** | Body text tối thiểu 16px (1rem); Line-height 1.5 - 1.7 cho text đọc truyện; Màu chữ ngữ nghĩa (\--text-main\, \--text-muted\) | Chữ body nhỏ hơn 14px; Chữ xám trên nền xám thiếu tương phản; Dùng font khó đọc |
| 7 | **Animation & Motion** | Tôn trọng \prefers-reduced-motion\; Chỉ animate \	ransform\ và \opacity\; Phối hợp cùng skill \emil-design-eng\ | Animate \width\, \height\, \	op\, \left\; Lạm dụng hiệu ứng ở thao tác lặp lại nhiều lần |
| 8 | **Forms & Modals** | Nhãn rõ ràng (Label); Thông báo lỗi ngay tại input bị lỗi; Nút đóng modal dễ bấm; Phím Esc đóng modal | Chỉ dùng placeholder thay label; Lỗi chỉ hiện ở đỉnh trang; Modal không bẫy focus bàn phím |
| 9 | **Navigation Patterns** | Bottom navigation bar gọn gàng (<= 5 tab); Nút quay lại (Back) dự đoán được; Giữ vị trí cuộn khi xem danh mục | Menu quá nhiều cấp gây rối; Mất vị trí đọc khi chuyển trang |
| 10 | **Data & Visual Status** | Không dùng màu sắc làm tín hiệu duy nhất (kèm icon hoặc text giải thích, ví dụ badge Mới/Đang cập nhật) | Chỉ đổi màu chữ xanh/đỏ mà không có nhãn trạng thái |

---

## Tài liệu Tra cứu Chi tiết (References)
Skill đi kèm 2 bộ tài liệu chi tiết trong thư mục eferences/\:
1. **eferences/quick-reference.md\**: Toàn bộ 119 hướng dẫn chi tiết theo 10 danh mục (đọc khi cần audit chuyên sâu hoặc tra cứu giải pháp UX cụ thể).
2. **eferences/pro-rules.md\**: Danh mục kiểm tra chất lượng trước khi bàn giao UI (Pre-delivery checklist) cho icon vector, safe areas, độ tương phản dark mode, và micro-copy.
