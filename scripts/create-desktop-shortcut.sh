#!/usr/bin/env bash
# Tạo lối tắt "Đọc ảnh thành tiếng" ngoài Desktop và trong menu ứng dụng (Linux).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP="${XDG_DESKTOP_DIR:-$HOME/Desktop}"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$DESKTOP" "$APPS"

ENTRY="[Desktop Entry]
Type=Application
Version=1.0
Name=Đọc ảnh thành tiếng
Comment=Dán ảnh để nghe đọc tiếng Việt
Exec=$ROOT/start.sh
Icon=$ROOT/public/icon.svg
Terminal=false
Categories=Utility;Accessibility;
StartupNotify=true
"

DESKTOP_FILE="$DESKTOP/Doc anh thanh tieng.desktop"
APP_FILE="$APPS/doc-anh-thanh-tieng.desktop"

printf '%s' "$ENTRY" >"$DESKTOP_FILE"
printf '%s' "$ENTRY" >"$APP_FILE"
chmod +x "$DESKTOP_FILE"
chmod 644 "$APP_FILE"
gio set "$DESKTOP_FILE" metadata::trusted true >/dev/null 2>&1 || true
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS" >/dev/null 2>&1 || true
fi

echo "Đã tạo lối tắt Desktop: $DESKTOP_FILE"
echo "Đã thêm vào menu ứng dụng: $APP_FILE"
echo "Mở nhanh: bấm biểu tượng ngoài Desktop, hoặc bấm Super và tìm \"Đọc ảnh thành tiếng\"."
