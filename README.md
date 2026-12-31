# Đọc ảnh thành tiếng

Dán ảnh (Ctrl+V), kéo thả hoặc chọn file ảnh → app nhận dạng chữ tiếng Việt (OCR) rồi đọc to bằng giọng tiếng Việt. Có thể sửa chữ, đổi giọng, đổi tốc độ và tải MP3.

- **OCR ít lỗi dấu nhất trong các phương án đã thử:** RapidOCR phát hiện dòng + **VietOCR vgg_transformer** nhận dạng chữ; Tesseract tiếng Việt làm đường dự phòng.
- **Giọng mặc định chạy cục bộ trên máy** (VieNeu-TTS v3 Turbo, ONNX): Nữ Mai Anh (miền Bắc), Nữ Thùy Dung (miền Nam), Nam Hải Đăng (miền Bắc). Không phụ thuộc Microsoft/Google, không cần mạng.
- Vẫn giữ 2 giọng Microsoft Edge (Hoài My, Nam Minh) làm lựa chọn thêm; nếu mạng chặn Edge thì app tự chuyển về giọng cục bộ, rồi cuối cùng mới đến giọng Google tiếng Việt.
- **Nhanh mà vẫn giữ nguyên chất lượng:** model OCR và giọng cục bộ được nạp sẵn trong RAM (không nạp lại mỗi ảnh); giọng đọc được phát dần theo từng câu/đoạn nên nghe được câu đầu sau vài giây thay vì chờ đọc xong cả bài.
- **Tiện khi nghe dài:** **Tạm dừng / Tiếp tục**, **tô sáng câu đang đọc** ngay trong khung chữ, **Lịch sử đọc** (30 mục gần nhất, lưu trên máy) và tự lưu giọng/tốc độ/tùy chọn tự động đọc giữa các lần dùng.

## Yêu cầu hệ thống

- **Linux, macOS, Windows 10/11 (native, không cần WSL)** cho bản web app chạy tại máy. Ngoài ra có **app Android native (APK)** dùng hoàn toàn ngoại tuyến trên điện thoại (xem mục [Android](#android-apk-native)).
- **Node.js >= 18** (server chỉ dùng thư viện có sẵn của Node, không cần `npm install`).
- **ffmpeg** (chuyển WAV → MP3, chỉnh tốc độ đọc).
- **curl** và **uv** (script cài tự tải `uv` nếu chưa có; `uv` sẽ tự quản lý Python 3.13).
- Ổ đĩa trống khoảng **2.5–3 GB** (3 môi trường Python + model giọng nói + model OCR), RAM tối thiểu khoảng 4 GB.
- Tesseract là **tùy chọn** (chỉ dùng khi VietOCR lỗi/chưa có model).

Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y nodejs npm ffmpeg tesseract-ocr curl
```

macOS (Homebrew):

```bash
brew install node ffmpeg tesseract curl
```

## Cài đặt nhanh

```bash
git clone https://github.com/phamminhdang429/vox-lens.git
cd vox-lens
./scripts/install.sh
./start.sh
```

Windows 10/11 (PowerShell, không cần WSL):

```powershell
git clone https://github.com/phamminhdang429/vox-lens.git
cd vox-lens
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
.\start.bat
```

`install.ps1` tự cài **Node.js LTS** và **ffmpeg** bằng `winget` nếu máy chưa có, cài `uv`, tạo 3 môi trường Python (`.venv\Scripts\python.exe`, `.venv-vieneu\Scripts\python.exe`, `.venv-vietocr\Scripts\python.exe`), cài các thư viện và tải model OCR về `models\vietocr\vgg_transformer.pth` + `tessdata\`. Có thể chạy nhanh bằng nháy đúp `install.bat` rồi `start.bat`. `start.bat` khởi động server tại <http://127.0.0.1:8787> (log ở `server.log`, PID ở `server.pid`) và mở app dưới dạng cửa sổ riêng bằng Chrome/Edge (`--app`). Tạo lối tắt Desktop + Start Menu: `powershell -ExecutionPolicy Bypass -File .\scripts\create-desktop-shortcut.ps1`.

`install.sh` sẽ:

1. Kiểm tra `node`, `ffmpeg`, `curl` (và cảnh báo nếu thiếu `tesseract`).
2. Cài `uv` nếu chưa có, tạo 3 môi trường Python 3.13: `.venv`, `.venv-vieneu`, `.venv-vietocr`.
3. Cài `edge-tts`, `VieNeu-TTS`, `torch` (bản CPU), `rapidocr`, `vietocr`, `onnxruntime`, `gTTS`.
4. Tải model VietOCR `vgg_transformer.pth` (~145 MB) và dữ liệu Tesseract vào `models/`, `tessdata/`.

`start.sh` khởi động server tại <http://127.0.0.1:8787> (log ở `server.log`) và tự mở app nếu có màn hình. Nếu server đã chạy sẵn thì chỉ mở app. Trên máy có Chrome/Chromium, app mở dưới dạng cửa sổ riêng (`--app`) không cần gõ URL; máy khác thì mở bằng trình duyệt mặc định.

- **Mở nhanh không cần gõ URL:** chạy `./scripts/create-desktop-shortcut.sh` một lần. Script tạo biểu tượng **Đọc ảnh thành tiếng** ngoài Desktop **và** trong menu ứng dụng (bấm phím Super rồi tìm “Đọc ảnh thành tiếng”). Mỗi lần bấm, `start.sh` tự khởi động server nếu cần rồi mở thẳng app.
- Chỉ khởi động server, không mở cửa sổ: `./start.sh --no-browser`
- Đổi cổng: `PORT=9000 ./start.sh`
- Chạy thủ công: `node server.mjs` rồi mở <http://127.0.0.1:8787>
- Dừng server: `kill "$(cat server.pid)"`

> **Lần chạy đầu tiên:** VieNeu-TTS tải model giọng nói (~500 MB) vào `~/.cache/huggingface/` và mất khoảng 6–10 giây để nạp; sau đó giọng cục bộ sẵn sàng (log có `[tts] VieNeu-TTS cục bộ sẵn sàng.`). Server cũng nạp sẵn model OCR ngay khi khởi động (log có `[ocr] OCR cục bộ (RapidOCR + VietOCR) sẵn sàng.`). Các lần sau không tải lại. Nếu chưa có mạng ở lần đầu, app vẫn dùng được giọng Edge/Google (nếu có mạng tới các dịch vụ đó).

## Cách dùng

1. Chụp màn hình hoặc copy ảnh, rồi nhấn **Ctrl + V** ngay trên trang web (hoặc kéo thả ảnh / bấm **Chọn ảnh**).
2. App tự nhận dạng chữ. Ảnh càng nhiều chữ càng lâu (khoảng 10–30 giây cho một trang đề thi trên CPU); trong lúc chờ có thể bấm **Dừng** để hủy.
3. Chữ hiện ở khung bên phải, sửa được nếu OCR sai.
4. App tự tạo giọng đọc và phát luôn — âm thanh bắt đầu sau đoạn đầu tiên (thường vài giây), các đoạn sau được chuẩn bị tiếp trong lúc đang phát. Có thể chọn giọng nam/nữ, chỉnh tốc độ 0.5x–1.5x (được nhớ cho lần sau), bật/tắt **Tự động đọc sau khi nhận ảnh**, bấm **Đọc to** để đọc lại, **Tạm dừng / Tiếp tục**, **Dừng**, hoặc **Tải MP3** để lưu file (nút tải sẵn sàng khi toàn bộ đoạn đã được tạo xong). Câu đang đọc được **tô sáng** trong khung chữ; nút **Lịch sử** mở lại các văn bản đã đọc gần đây (lưu trong trình duyệt, tối đa 30 mục).
5. Trên Windows, dừng server nền: `Stop-Process -Id (Get-Content .\server.pid)` (PowerShell).

## Android (APK native: OCR, thư viện truyện ngoại tuyến, đồng bộ + chế độ máy chủ)

App Android native nằm trong thư mục [`android/`](android/) (Java, Gradle):

- **Hai chế độ:** bản **ngoại tuyến** đọc ảnh bằng OCR/TTS ngay trên máy, không cần server; và nút **Máy chủ VoxLens — đầy đủ tính năng** mở bản web trên laptop trong WebView (cần laptop đang chạy `./start.sh` và điện thoại cùng Wi-Fi, mở `http://<IP-LAN>:8787`). Chế độ máy chủ có đủ thư viện truyện, nhạc YouTube (yt-dlp), VieNeu/Edge TTS, kiểm tra giọng, hội thoại… như trên laptop; đổi địa chỉ máy chủ bằng cách bấm vào URL trên thanh trên cùng. Khi laptop tắt hoặc khác Wi-Fi, app hiện trang báo lỗi và bạn vẫn dùng được bản ngoại tuyến.
- **Thư viện truyện ngoại tuyến (Android 1.3+):** bấm **Thư viện truyện — đọc ngoại tuyến**, dán link truyện `truyenfull.live` để tải danh sách chương trực tiếp trên điện thoại (không cần laptop), đọc chương và lưu tiến độ trên máy. Chương đã đọc được lưu lại; nhấn giữ truyện để **Tải toàn bộ chương** về máy, xem **Mục lục**, **Đồng bộ** hoặc **Xóa**. Trình đọc có chuyển chương, **Đọc to** bằng TTS hệ thống (vi-VN) và tự lưu vị trí đang đọc.
- **Đồng bộ tối giản:** server có `GET/POST /api/sync/snapshot` (lưu `~/.voxlens/sync.json`, gộp tiến độ đọc theo `updatedAt`, lịch sử OCR theo `text`+`ts`, tùy chọn đọc/tuỳ chọn máy). Đặt `VOXLENS_SYNC_TOKEN` để yêu cầu header `X-VoxLens-Sync-Token` (mặc định LAN mở như các API khác). Trên điện thoại, bấm **Đồng bộ** trong Thư viện (dùng địa chỉ ở chế độ Máy chủ) để gộp tiến độ truyện và lịch sử OCR với laptop. Trên web, mục **Đồng bộ ngay** trong Cài đặt gửi/ nhận lịch sử và tùy chọn đọc; tiến độ đọc web chưa tự đồng bộ trong bản này.
- **Android 8.0+ (API 26+)**. APK đã gồm sẵn model OCR **ML Kit Text Recognition v2 (Latin, bundled)** — nhận dạng tiếng Việt có dấu ngay trên máy, không gọi mạng, không cần Google Play Services.
- **Giọng đọc:** dùng **TextToSpeech tiếng Việt (`vi-VN`)** của hệ thống Android (Google Speech Services / giọng TTS đã cài trên máy). App tự kiểm tra; nếu máy chưa có giọng `vi-VN`, app hiện hướng dẫn vào **Cài đặt → Ngôn ngữ & đầu vào → Chuyển văn bản thành giọng nói** để tải giọng tiếng Việt (sau khi tải xong, đọc offline bình thường). Tốc độ đọc 0.5x–1.5x.
- **Cách dùng:** bấm **Chọn ảnh**, **Chụp ảnh** (mở app máy ảnh rồi chụp) hoặc **Dán ảnh** từ bộ nhớ tạm, hoặc chia sẻ/mở ảnh từ app khác (Gallery, Files, Zalo, Chrome…). App OCR ảnh, điền chữ vào khung (sửa được), rồi tự đọc to (có thể tắt **Tự động đọc sau khi nhận ảnh**). Có **Đọc to**, **Tạm dừng / Tiếp tục**, **Dừng**, **Sao chép**, **Lịch sử** (lưu 30 văn bản gần nhất trên máy); tốc độ đọc và tùy chọn tự động đọc được nhớ giữa các lần mở app.
- **Nghe nền + điều khiển:** khi bấm **Đọc to**, app chạy foreground service với thông báo điều khiển **(Câu trước, Tạm dừng/Tiếp tục, Câu sau, Dừng)** và MediaSession (tai nghe / màn hình khóa). Có thể thoát ra màn hình chính hoặc khóa máy mà giọng đọc vẫn tiếp tục; câu đang đọc được tô sáng trong khung văn bản. Android 13+ sẽ hỏi quyền **Thông báo** cho điều khiển này (từ chối vẫn đọc được).
- **Quyền:** ngoài quyền thông báo, foreground service phát media và **Internet** (chỉ dùng cho chế độ máy chủ LAN; bản ngoại tuyến không gọi mạng), app không xin quyền danh bạ, vị trí hay bộ nhớ; ảnh chụp được ghi vào bộ nhớ cache riêng của app qua FileProvider. Chế độ máy chủ dùng HTTP trong mạng LAN nên chỉ bật khi bạn dùng Wi-Fi tin cậy; không mở cổng máy chủ ra Internet công khai.
- **Chất lượng OCR:** ML Kit Latin đọc tốt chữ in tiếng Việt có dấu nhưng không chính xác bằng pipeline VietOCR trên PC; chữ mờ/nghiêng vẫn có thể sai — hãy sửa trực tiếp khung chữ trước khi nghe.
- **Tải APK:** tải file trong [GitHub Releases](https://github.com/phamminhdang429/vox-lens/releases) (hoặc tự build bên dưới), rồi cài (bật “Cài đặt từ nguồn không xác định”). Khi build debug, APK ký bằng debug key nên cài trực tiếp được.
- **Tự build:**

  ```bash
  cd android
  # Yêu cầu: JDK 17, Android SDK platform 35 + build-tools 35 (ANDROID_HOME hoặc android/local.properties)
  ./gradlew assembleDebug
  # APK: app/build/outputs/apk/debug/app-debug.apk
  ```

  Trên Windows dùng `gradlew.bat assembleDebug`. Build release cần tạo keystore riêng và cấu hình `signingConfigs`.

## OCR: đã chọn gì và vì sao?

Thử nghiệm trên 6 ảnh tổng hợp (nền tối, ảnh nhỏ, ảnh chụp, chữ nhỏ, nền xanh) và các ảnh đề thi/ảnh chụp thật:

| Phương án | Nhận xét trên ảnh thật | Kết quả |
| --- | --- | --- |
| **RapidOCR det + VietOCR vgg_transformer (greedy)** | Đúng dấu tiếng Việt tốt nhất, đọc đủ dòng; đệm viền cho dòng dài loại bỏ gần hết chữ bịa ở hai đầu | **Chọn làm chính** |
| VietOCR vgg_seq2seq (PyTorch/ONNX) | Nhanh hơn nhưng nhiều lỗi dấu và từ hơn bản transformer | Không chọn |
| PaddleOCR PP-OCRv6 (`lang=vi`) + bản fine-tune tiếng Việt | Nhiều lỗi dấu trên ảnh thử (`tőng ket`, `quỷ`, `củng kỷ`) | Không chọn |
| Tesseract (`vie+eng`, tiền xử lý PIL) | Ổn trên ảnh tổng hợp sạch, nhưng trên ảnh đề thi thật hay mất dấu, sai dấu, bỏ dòng | Giữ làm **dự phòng** |

- Trên 6 ảnh tổng hợp, pipeline mới chỉ sai 4 ký tự (`I/2027` → `1/2027` ở ảnh nhỏ/ảnh chụp/nền tối và thiếu dấu chấm cuối dòng), tương đương Tesseract; đổi lại trên ảnh thật (ảnh chụp đề thi, giấy in, ảnh hơi nghiêng) chất lượng dấu tiếng Việt tốt hơn rõ rệt.
- Không có OCR nào đúng 100%; ảnh mờ, nghiêng, chữ quá nhỏ hoặc nền phức tạp vẫn có thể sai. Hãy sửa trực tiếp trong khung chữ trước khi nghe nếu cần.
- Các cải tiến đã áp dụng cho OCR chính:
  - Tiền xử lý ảnh: đảo nền tối, cân bằng tương phản, phóng to ảnh nhỏ, ghép nền trắng cho ảnh trong suốt.
  - Dòng quá dài (>= 500 px và tỷ lệ rộng/cao >= 10.5) được đệm viền đen 4–8 px trước khi nhận dạng để tránh model bịa thêm chữ ở hai đầu.
  - Không dùng beam search (chậm gấp ~3 lần và kém chính xác hơn trên ảnh thật).
  - Model được nạp với `cnn.pretrained=False` để không tải thêm trọng số ImageNet VGG19 (~548 MB).

## Kiến trúc / thành phần

- `server.mjs`: Node.js HTTP server (không cần `npm install`), phục vụ giao diện trong `public/`.
  - `POST /api/ocr`: nhận ảnh → gửi worker OCR thường trú (tiền xử lý chạy luôn trong tiến trình OCR) → RapidOCR + VietOCR; nếu worker lỗi thì chạy một lần bằng CLI, nếu vẫn lỗi/không có chữ thì tự chuyển sang Tesseract (có tiền xử lý bằng `ocr_preprocess.py`). Trả `{ text, engine }`.
  - `POST /api/tts/stream`: tạo giọng đọc và **phát dần** theo NDJSON (`meta`, `chunk`, `done`, `error`; mỗi `chunk` là một đoạn MP3 mã hoá base64 kèm `text` để giao diện tô sáng đúng câu đang phát). Với VieNeu, worker chia câu/đoạn theo ranh giới câu rồi đọc từng đoạn (tối đa ~120 ký tự/đoạn, đổi bằng `VIENEU_STREAM_MAX_CHARS`), nên đoạn đầu phát ngay khi đọc xong. Nếu yêu cầu bị hủy, server gửi tín hiệu để worker dừng sau đoạn đang đọc mà vẫn giữ model trong RAM. Thứ tự dự phòng giống `/api/tts`.
  - `POST /api/tts`: tạo toàn bộ MP3 một lần (giữ lại để tương thích; giao diện dùng `/api/tts/stream`). Thứ tự ưu tiên theo giọng chọn:
    - Chọn giọng cục bộ (`vieneu:...`): VieNeu-TTS → Edge cùng giới tính → Google TTS.
    - Chọn giọng Edge (`vi-VN-...`): Edge → VieNeu-TTS cùng giới tính → Google TTS.
  - `GET /api/health`: tình trạng server, giọng đọc, `vieneuReady`, `ocrWorkerReady`, `ocrEngine`, `vietocrReady`.
- `ocr_preprocess.py`: tiền xử lý ảnh bằng PIL (đảo nền tối, autocontrast, phóng to ảnh nhỏ, giới hạn ảnh quá lớn); chỉ dùng cho đường Tesseract dự phòng.
- `ocr_vietocr.py`: OCR chính. RapidOCR phát hiện các dòng chữ, VietOCR `vgg_transformer` nhận dạng từng dòng theo lô nhóm theo bề rộng ảnh (giữ nguyên kết quả như chạy lần lượt), rồi **dựng lại bố cục** từ toạ độ dòng: gộp các dòng cùng đoạn thành một đoạn văn (nối bằng dấu cách, ghép từ ngắt dòng bằng gạch nối), giữ riêng tiêu đề/đầu mục/chú thích và đẩy chữ ở cột phụ/hình vẽ sang sau cùng. Nhờ vậy TTS đọc theo từng đoạn/câu liền mạch thay vì ngắt nghỉ ở mỗi dòng OCR. In JSON `{ text, lines }`. Hỗ trợ `--worker` (JSONL, giữ model trong RAM và nạp sẵn khi server khởi động).
- `config/vietocr_vgg_transformer.yml`: cấu hình model VietOCR (đóng gói sẵn để không phải tải config từ mạng mỗi lần chạy).
- `models/vietocr/vgg_transformer.pth`: model VietOCR (tải bằng `scripts/download_models.sh`, **không lưu trong git**).
- `tessdata/`: dữ liệu Tesseract (`vie.traineddata`, `eng.traineddata`; tải bằng script, **không lưu trong git**).
- `vieneu_worker.py` + `.venv-vieneu/`: worker Python giữ model VieNeu-TTS trong RAM, giao tiếp với Node qua JSONL.
- `edge_synth.py` + `.venv/`: helper gọi `edge-tts` (Python) với `max_retries=0` để lỗi trả về nhanh.
- `public/`: giao diện web (HTML/CSS/JS thuần, tiếng Việt) — phát dần, tạm dừng/tiếp tục, tô sáng câu đang đọc, lịch sử đọc và lưu tùy chọn trong `localStorage`.
- `scripts/install.sh`, `scripts/download_models.sh`, `scripts/create-desktop-shortcut.sh`: cài đặt, tải model, tạo lối tắt trên Linux/macOS.
- `scripts/install.ps1`, `scripts/download_models.ps1`, `scripts/create-desktop-shortcut.ps1`, `start.ps1`, `install.bat`, `start.bat`: bản native cho Windows (PowerShell; tự cài Node.js/ffmpeg bằng `winget` nếu thiếu, dùng `.venv\Scripts\python.exe`).
- `android/`: **app Android native** (Java, Gradle) — `MainActivity.java` (chọn/chụp/dán/chia sẻ ảnh, ML Kit OCR bundled, sửa chữ, tô sáng câu đang đọc, lịch sử đọc, lưu tùy chọn), `TtsService.java` (TextToSpeech tiếng Việt, foreground service + thông báo điều khiển + MediaSession, tạm dừng/tiếp tục, câu trước/sau, tốc độ đọc), `res/` (giao diện, chuỗi tiếng Việt, icon), model OCR nằm sẵn trong thư viện `com.google.mlkit:text-recognition:16.0.1`.
- `requirements-*.txt`: phiên bản thư viện đã khóa để dễ tái lập.

## Cài đặt thủ công (nếu không dùng `install.sh`)

```bash
# 1) Công cụ hệ thống: node >= 18, ffmpeg, curl, tesseract (tùy chọn)
# 2) uv: https://docs.astral.sh/uv/
# 3) Các môi trường Python
uv venv --python 3.13 .venv
uv venv --python 3.13 .venv-vieneu
uv venv --python 3.13 .venv-vietocr

uv pip install --python .venv/bin/python -r requirements-edge.txt
uv pip install --python .venv-vieneu/bin/python -r requirements-vieneu.txt

uv pip install --python .venv-vietocr/bin/python torch==2.16.0 torchvision==0.29.2 \
  --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv-vietocr/bin/python --no-deps vietocr==0.3.13
uv pip install --python .venv-vietocr/bin/python -r requirements-vietocr.txt

# 4) gTTS (giọng Google dự phòng cuối, tùy chọn)
uv tool install gTTS

# 5) Model OCR + dữ liệu Tesseract
bash scripts/download_models.sh
```

Biến môi trường tùy chọn:

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `PORT` | `8787` | Cổng HTTP |
| `HOST` | `0.0.0.0` (qua `start.sh`) | Địa chỉ lắng nghe; dùng `HOST=127.0.0.1 ./start.sh` để chỉ cho phép truy cập trên máy này |
| `VIETOCR_PYTHON` | `.venv-vietocr/bin/python` | Python chạy OCR chính |
| `VIETOCR_WEIGHTS` | `models/vietocr/vgg_transformer.pth` | Đường dẫn model VietOCR |
| `VIENEU_PYTHON` | `.venv-vieneu/bin/python` | Python chạy VieNeu-TTS |
| `VIENEU_STREAM_MAX_CHARS` | `120` | Độ dài tối đa (ký tự) mỗi đoạn khi phát dần giọng VieNeu |
| `EDGE_PYTHON` | `.venv/bin/python` | Python chạy `edge-tts` |
| `GTTS_CLI` | `~/.local/bin/gtts-cli` | Đường dẫn `gtts-cli` |

## Về giọng đọc

- Giọng cục bộ VieNeu-TTS sinh giọng hoàn toàn trên CPU của máy, không gửi văn bản đi đâu. Tốc độ đọc được chỉnh bằng `ffmpeg` (`atempo`), xuất MP3 qua `ffmpeg`.
- Giọng Edge là dịch vụ online miễn phí của Microsoft, không cần API key. Từ một số mạng (đặc biệt IP datacenter/VPN) Microsoft hay ngắt kết nối giữa chừng với lỗi `ConnectionClosedBeforeAudio` (close code 1006) — lỗi từ phía dịch vụ/mạng, không phải do app. Khi đó app tự chuyển sang giọng cục bộ và tạm bỏ qua Edge trong 10 phút (cooldown), sau đó tự thử lại.
- Giọng Google tiếng Việt (`gtts-cli --lang vi`) chỉ dùng khi cả giọng cục bộ và Edge đều lỗi, cần Internet.

## Xử lý sự cố

- Xem log server: `tail -f server.log`.
- Log có `[tts] VieNeu-TTS cục bộ sẵn sàng.` là giọng cục bộ đã nạp xong (khoảng 6–10 giây sau khi bật server). Tương tự, log có `[ocr] OCR cục bộ (RapidOCR + VietOCR) sẵn sàng.` là model OCR đã nạp xong.
- `GET /api/health` trả `"vietocrReady": false` hoặc log có `Thiếu model VietOCR`: chạy `bash scripts/download_models.sh`.
- OCR chậm: ảnh càng nhiều dòng càng lâu; bấm **Dừng** để hủy. Nếu chỉ muốn đọc nhanh, cắt ảnh gọn hơn.
- OCR sai nhiều: dùng ảnh chụp rõ, chữ to, ít nghiêng; hoặc sửa trực tiếp trong khung chữ rồi bấm **Đọc to**.
- Cổng đang bận: `PORT=9000 ./start.sh` (và mở đúng cổng đó).
- **Mở trên điện thoại:** kết nối điện thoại và máy chạy VoxLens vào cùng Wi-Fi, rồi mở URL mạng LAN được in trong log khởi động (dạng `http://<địa-chỉ-LAN>:8787`). Nếu không kết nối được, kiểm tra tường lửa trên máy có cho phép kết nối vào cổng này trong mạng riêng hay không. App không có đăng nhập: bất kỳ ai trên mạng LAN đều có thể truy cập thư viện và API, vì vậy chỉ bật khi bạn tin cậy mạng đang dùng.
- Không chạy được `./start.sh`: kiểm tra quyền thực thi `chmod +x start.sh scripts/*.sh`.
- **Bảo mật:** app không có đăng nhập và đọc file ảnh do người dùng gửi lên. Không mở ra Internet công khai nếu chưa thêm xác thực/giới hạn.
- **Windows:** nếu `install.ps1` báo thiếu `winget`, cài Node.js LTS (>= 18) và ffmpeg thủ công rồi chạy lại; nếu PowerShell chặn script, dùng đúng lệnh có `-ExecutionPolicy Bypass`. Xem lỗi server ở `server.log` / `server.err.log`. Nếu `server.log` báo lỗi đường dẫn Python, kiểm tra các thư mục `.venv\Scripts\python.exe`, `.venv-vieneu\Scripts\python.exe`, `.venv-vietocr\Scripts\python.exe` tồn tại (chạy lại `install.ps1`). Dừng server: `Stop-Process -Id (Get-Content .\server.pid)`.
- **Android:** nếu bấm **Đọc to** mà báo chưa có giọng tiếng Việt ngoại tuyến, vào **Cài đặt → Ngôn ngữ & đầu vào → Chuyển văn bản thành giọng nói → Google Speech Services (hoặc engine TTS đang dùng) → Tải dữ liệu giọng nói → Tiếng Việt**, tải xong rồi mở lại app. Nếu OCR sai dấu, sửa trực tiếp trong khung chữ rồi bấm **Đọc to**; ảnh càng rõ và chữ càng to càng chính xác. Không thấy nút điều khiển khi nghe nền: kiểm tra đã cho phép **Thông báo** cho VoxLens (Cài đặt → Ứng dụng → VoxLens → Thông báo) và tắt tối ưu pin nếu hãng điện thoại tự dừng dịch vụ nền. App không cần mạng và không có quyền Internet.

## Giấy phép và ghi công

Mã nguồn của dự án theo giấy phép **MIT** (xem [`LICENSE`](LICENSE)).

Các thành phần bên thứ ba (không nằm trong repo, được cài/tải riêng):

- [VietOCR](https://github.com/pbcquoc/vietocr) và model `vgg_transformer.pth` — Apache-2.0.
- [RapidOCR](https://github.com/RapidAI/RapidOCR) (model phát hiện PP-OCRv6 det) — Apache-2.0.
- [VieNeu-TTS](https://github.com/pnnbao97/VieNeu-TTS) — Apache-2.0.
- [edge-tts](https://github.com/rany2/edge-tts) — LGPL-3.0.
- [gTTS](https://github.com/pndurette/gTTS) — MIT.
- [Tesseract](https://github.com/tesseract-ocr/tesseract) + `tessdata_fast` — Apache-2.0.
- [FFmpeg](https://ffmpeg.org/) — LGPL/GPL tùy bản build.
- [PyTorch](https://pytorch.org/) — BSD-3-Clause.
- [Google ML Kit Text Recognition v2](https://developers.google.com/ml-kit/vision/text-recognition/v2/android) — thư viện bundled trong app Android, theo điều khoản Google APIs; hoạt động ngoại tuyến, không cần Google Play Services. Giọng đọc Android dùng TextToSpeech của hệ thống (Google Speech Services hoặc engine TTS người dùng cài).

Cảm ơn các tác giả và cộng đồng đã công bố mã nguồn, model mở để dự án này có thể chạy hoàn toàn cục bộ.
