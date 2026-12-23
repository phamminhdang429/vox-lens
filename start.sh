#!/usr/bin/env bash
# Khởi động ứng dụng "Đọc ảnh thành tiếng"
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-8787}"
URL="http://127.0.0.1:${PORT}"

cd "$DIR"

# Nếu server đã chạy sẵn thì chỉ mở trình duyệt
if curl -fsS "${URL}/api/health" >/dev/null 2>&1; then
  echo "Server đã chạy sẵn tại ${URL}"
else
  setsid node "$DIR/server.mjs" >"$DIR/server.log" 2>&1 < /dev/null &
  echo $! >"$DIR/server.pid"
  for _ in $(seq 1 30); do
    if curl -fsS "${URL}/api/health" >/dev/null 2>&1; then break; fi
    sleep 0.2
  done
  echo "Đã khởi động server tại ${URL} (log: $DIR/server.log)"
fi

if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 || true
fi
