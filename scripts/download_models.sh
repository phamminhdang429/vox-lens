#!/usr/bin/env bash
# Tải model VietOCR (nhận dạng chữ tiếng Việt) và dữ liệu Tesseract dự phòng.
# Model nặng nên KHÔNG lưu trong git; script này tải về đúng thư mục app cần.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORCE=0
if [ "${1:-}" = "--force" ]; then FORCE=1; fi

fetch() {
  local url="$1" dest="$2" min_bytes="${3:-1}"
  if [ "$FORCE" -eq 0 ] && [ -s "$dest" ] && [ "$(stat -c%s "$dest" 2>/dev/null || stat -f%z "$dest")" -ge "$min_bytes" ]; then
    echo "Đã có: ${dest#$ROOT/}"
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  echo "Đang tải: $url"
  local tmp="${dest}.part"
  rm -f "$tmp"
  curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 -o "$tmp" "$url"
  mv "$tmp" "$dest"
  local size
  size="$(stat -c%s "$dest" 2>/dev/null || stat -f%z "$dest")"
  if [ "$size" -lt "$min_bytes" ]; then
    echo "LỖI: file tải về quá nhỏ ($size bytes): $dest" >&2
    exit 1
  fi
  echo "Xong: ${dest#$ROOT/} ($size bytes)"
}

# VietOCR vgg_transformer (Apache-2.0) — model nhận dạng chữ tiếng Việt chính.
fetch "https://vocr.vn/data/vietocr/vgg_transformer.pth" \
  "$ROOT/models/vietocr/vgg_transformer.pth" 50000000

# tessdata_fast cho Tesseract (chỉ dùng làm đường dự phòng khi VietOCR lỗi/chưa cài).
fetch "https://github.com/tesseract-ocr/tessdata_fast/raw/main/vie.traineddata" \
  "$ROOT/tessdata/vie.traineddata" 100000
fetch "https://github.com/tesseract-ocr/tessdata_fast/raw/main/eng.traineddata" \
  "$ROOT/tessdata/eng.traineddata" 100000

echo "Đã tải xong model."
