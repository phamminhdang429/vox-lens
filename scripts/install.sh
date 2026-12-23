#!/usr/bin/env bash
# Cài đặt mọi thứ cần thiết để chạy "Đọc ảnh thành tiếng" trên Linux/macOS.
# Yêu cầu trước: node >= 18, ffmpeg, curl. Tesseract là tùy chọn (chỉ để dự phòng).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "== Kiểm tra công cụ hệ thống =="
MISSING=0
if ! command -v node >/dev/null 2>&1; then
  echo "Thiếu: node (cần Node.js >= 18)" >&2
  MISSING=1
elif ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  echo "Node.js quá cũ ($(node -v)); cần >= 18" >&2
  MISSING=1
fi
for cmd in ffmpeg curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Thiếu: $cmd" >&2
    MISSING=1
  fi
done
if [ "$MISSING" -eq 1 ]; then
  echo
  echo "Cài công cụ hệ thống trước (Ubuntu/Debian):"
  echo "  sudo apt update && sudo apt install -y nodejs npm ffmpeg tesseract-ocr curl"
  echo "Trên macOS: brew install node ffmpeg tesseract"
  exit 1
fi
if ! command -v tesseract >/dev/null 2>&1; then
  echo "Cảnh báo: chưa có tesseract — app vẫn chạy bằng VietOCR, nhưng không có đường dự phòng."
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "== Cài uv (trình quản lý Python) =="
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi
if ! command -v uv >/dev/null 2>&1; then
  echo "Không cài được uv. Hãy cài thủ công: https://docs.astral.sh/uv/" >&2
  exit 1
fi
echo "uv: $(uv --version)"

echo "== Tạo môi trường Python =="
ensure_venv() {
  local dir="$1"
  if [ ! -x "$dir/bin/python" ]; then
    uv venv --python 3.13 "$dir"
  fi
}

ensure_venv .venv
ensure_venv .venv-vieneu
ensure_venv .venv-vietocr

echo "== Cài edge-tts (giọng Microsoft Edge) =="
uv pip install --python .venv/bin/python -r requirements-edge.txt

echo "== Cài VieNeu-TTS (giọng cục bộ, model ~500MB tải ở lần chạy đầu) =="
uv pip install --python .venv-vieneu/bin/python -r requirements-vieneu.txt

echo "== Cài OCR: RapidOCR + VietOCR vgg_transformer =="
uv pip install --python .venv-vietocr/bin/python torch==2.16.0 torchvision==0.29.2 \
  --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv-vietocr/bin/python --no-deps vietocr==0.3.13
uv pip install --python .venv-vietocr/bin/python -r requirements-vietocr.txt

echo "== Cài gTTS (giọng Google dự phòng cuối, tùy chọn) =="
if [ ! -x "$HOME/.local/bin/gtts-cli" ]; then
  uv tool install gTTS || echo "Cảnh báo: không cài được gTTS, bỏ qua giọng Google dự phòng."
fi

echo "== Tải model OCR và dữ liệu Tesseract =="
bash scripts/download_models.sh

chmod +x start.sh scripts/*.sh 2>/dev/null || true

cat <<EOF

Cài đặt xong!
Chạy app:   ./start.sh
Hoặc:       node server.mjs   (rồi mở http://127.0.0.1:8787)
Tạo lối tắt Desktop (Linux): ./scripts/create-desktop-shortcut.sh

Lần đầu bật app, VieNeu-TTS sẽ tải model giọng nói (~500MB) vào ~/.cache/huggingface/.
OCR ảnh nhiều chữ có thể mất 10–30 giây trên CPU.
EOF
