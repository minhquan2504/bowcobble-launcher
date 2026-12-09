# BowCobble VN — Launcher & Desktop Setup

Kho mã nguồn công khai phục vụ biên dịch tự động trình khởi chạy và bộ cài cho máy chủ **BowCobble VN** (Minecraft 1.21.1 · Fabric · Cobblemon 1.8.4).

- **Website chính thức:** https://bowcobble.io.vn
- **Trang tải game (khuyên dùng):** https://bowcobble.io.vn/download
- **Địa chỉ vào game:** `bowcobble.io.vn` (hoặc `play.bowcobble.io.vn`)

## Thành phần
- `installer/windows/` — Mã nguồn bộ cài 1 chạm C# WinForms (biên dịch bằng `csc.exe` `.NET Framework 4.x`).
- `installer/macos/` — Mã nguồn bộ cài 1 chạm Universal cho macOS (Apple Silicon & Intel).
- `installer/mobile/` — Bố cục nút cảm ứng tiếng Việt cho **Zalith Launcher 2** (`v12`) và **PojavLauncher / FCL** (`v8`).
- `launcher/` — Trình khởi chạy độc lập Electron (tự tải manifest mới nhất từ `https://bowcobble.io.vn/api/launcher/manifest`).

> **Lưu ý:** Kho này chỉ chứa mã nguồn client/launcher công khai, không chứa mã nguồn hay cấu hình máy chủ.
