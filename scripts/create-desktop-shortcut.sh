#!/usr/bin/env bash
# Tạo biểu tượng "Đọc ảnh thành tiếng" ngoài Desktop (Linux).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP="${XDG_DESKTOP_DIR:-$HOME/Desktop}"
mkdir -p "$DESKTOP"
TARGET="$DESKTOP/Doc anh thanh tieng.desktop"

cat >"$TARGET" <<EOF
[Desktop Entry]
Type=Application
Name=Đọc ảnh thành tiếng
Comment=Nhận dạng chữ tiếng Việt từ ảnh và đọc to
Exec=$ROOT/start.sh
Icon=accessories-text-editor
Terminal=false
Categories=Utility;Accessibility;
StartupNotify=true
EOF
chmod +x "$TARGET"
gio set "$TARGET" metadata::trusted true >/dev/null 2>&1 || true
echo "Đã tạo lối tắt: $TARGET"
