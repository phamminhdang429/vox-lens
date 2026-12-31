#!/usr/bin/env bash
# Khởi động ứng dụng "Đọc ảnh thành tiếng" và mở cửa sổ ứng dụng.
# Dùng: ./start.sh            (khởi động server nếu cần rồi mở app)
#       ./start.sh --no-browser  (chỉ khởi động server, không mở cửa sổ)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-8787}"
HOST="${HOST:-0.0.0.0}"
export HOST
URL="http://127.0.0.1:${PORT}"
OPEN_BROWSER=1

if [ "${1:-}" = "--no-browser" ]; then
  OPEN_BROWSER=0
fi

cd "$DIR"

# Nếu server đã chạy sẵn thì chỉ mở cửa sổ ứng dụng
if curl -fsS "${URL}/api/health" >/dev/null 2>&1; then
  echo "Server đã chạy sẵn tại ${URL}"
else
  setsid node "$DIR/server.mjs" >"$DIR/server.log" 2>&1 < /dev/null &
  echo $! >"$DIR/server.pid"
  for _ in $(seq 1 40); do
    if curl -fsS "${URL}/api/health" >/dev/null 2>&1; then break; fi
    sleep 0.2
  done
  echo "Đã khởi động server tại ${URL} (log: $DIR/server.log)"
fi

if [ "$OPEN_BROWSER" = "1" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  # Ưu tiên mở dạng cửa sổ ứng dụng riêng (không có thanh địa chỉ), người dùng
  # không cần gõ URL. Nếu không có Chrome/Chromium thì mở bằng trình duyệt mặc định.
  if command -v google-chrome-stable >/dev/null 2>&1; then
    setsid google-chrome-stable --app="$URL" >/dev/null 2>&1 < /dev/null &
  elif command -v chromium >/dev/null 2>&1; then
    setsid chromium --app="$URL" >/dev/null 2>&1 < /dev/null &
  elif command -v chromium-browser >/dev/null 2>&1; then
    setsid chromium-browser --app="$URL" >/dev/null 2>&1 < /dev/null &
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 || true
  fi
fi
