# AI Asset Tools Agent Rules (HacDaoTruyen)

Dự án **HacDaoTruyen** đã được cài sẵn các skill AI asset trong `.claude\skills\` và `.agents\skills\`.
Khi người dùng yêu cầu tạo hoặc xử lý asset (ảnh, sprite, VFX, Spine, map), hãy chủ động đọc `SKILL.md` tương ứng và thực thi theo quy trình bên dưới mà không yêu cầu người dùng đính kèm lại nội dung skill.

## Công cụ được kích hoạt cho HacDaoTruyen
- **Skills**: gpt-image-bridge
- **Python runtime**: `py`
- **Shared Asset Library**: `assetcat` (thư viện tại `E:\AOO\_assets`)
- **Tài liệu tổng hợp**: `E:\AOO\AI_ASSET_GUIDE.md`

## Flow xử lý đề xuất
1. Sinh ảnh minh họa / bìa / concept bằng `gpt-image-bridge` (`gpt-image-2`).
2. Lưu và tra cứu asset dùng chung qua `assetcat` tại `E:\AOO\_assets`.

## Lưu ý thực thi
- Gọi `gpt-image-2` qua Git Bash: `~/.claude/skills/gpt-image-bridge/bin/gpt-image-2 "<prompt>" <output.png>` (timeout 4-6 phút).
- Không tự ý cài thêm skill ngoài bảng phân bổ của `E:\AOO\setup_ai_tools.ps1` (đặc biệt không dùng `spine-animation-ai` cho dự án thương mại).
