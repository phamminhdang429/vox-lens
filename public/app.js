const $ = (id) => document.getElementById(id);

const dropzone = $("dropzone");
const pasteBtn = $("pasteBtn");
const fileInput = $("fileInput");
const previewWrap = $("previewWrap");
const preview = $("preview");
const statusEl = $("status");
const voiceEl = $("voice");
const speedEl = $("speed");
const speedVal = $("speedVal");
const autoReadEl = $("autoRead");
const textEl = $("text");
const readBtn = $("readBtn");
const stopBtn = $("stopBtn");
const downloadLink = $("downloadLink");
const player = $("player");
const toastEl = $("toast");

let previewUrl = null;
let audioUrl = null;
let ocrController = null;
let ttsController = null;
let toastTimer = null;

function setStatus(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = "status" + (kind ? " " + kind : "");
}

function toast(message, ms = 3200) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), ms);
}

function updateButtons() {
  const hasText = textEl.value.trim().length > 0;
  const generating = !!ttsController;
  const canStopAudio = !player.ended && (!player.paused || player.currentTime > 0);
  readBtn.disabled = !hasText || generating;
  stopBtn.disabled = !(ocrController || generating || canStopAudio);
}

function resetAudio() {
  player.pause();
  player.removeAttribute("src");
  player.load();
  if (audioUrl) {
    URL.revokeObjectURL(audioUrl);
    audioUrl = null;
  }
  downloadLink.classList.add("disabled");
  downloadLink.setAttribute("aria-disabled", "true");
  downloadLink.removeAttribute("href");
}

function setDownload(blob) {
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  downloadLink.href = audioUrl;
  downloadLink.download = `doc-voice-${stamp}.mp3`;
  downloadLink.classList.remove("disabled");
  downloadLink.setAttribute("aria-disabled", "false");
}

async function errorMessage(res) {
  try {
    const data = await res.json();
    if (data?.error) return data.error;
  } catch {
    /* ignore */
  }
  return `Lỗi ${res.status}`;
}

function cancelPending() {
  if (ocrController) {
    ocrController.abort();
    ocrController = null;
  }
  if (ttsController) {
    ttsController.abort();
    ttsController = null;
  }
}

async function handleImage(blob) {
  if (!blob || (blob.type && !blob.type.startsWith("image/"))) {
    toast("Chỉ hỗ trợ file ảnh (PNG, JPG, WEBP, BMP, GIF, TIFF).");
    return;
  }

  cancelPending();
  resetAudio();

  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(blob);
  preview.src = previewUrl;
  previewWrap.classList.remove("hidden");

  textEl.value = "";
  updateButtons();

  const controller = new AbortController();
  ocrController = controller;
  setStatus("Đang nhận dạng chữ trong ảnh… (ảnh nhiều chữ có thể mất 10–30 giây)", "busy");
  updateButtons();

  try {
    const res = await fetch("/api/ocr", {
      method: "POST",
      headers: { "Content-Type": blob.type || "image/png" },
      body: blob,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(await errorMessage(res));
    const data = await res.json();
    if (controller.signal.aborted) return;

    ocrController = null;
    const recognized = (data.text || "").trim();
    if (!recognized) {
      setStatus("Không tìm thấy chữ trong ảnh. Hãy thử ảnh rõ hơn hoặc chụp sát hơn.", "error");
      updateButtons();
      return;
    }

    textEl.value = recognized;
    updateButtons();

    if (autoReadEl.checked) {
      setStatus(`Đã nhận dạng ${recognized.length} ký tự. Đang chuẩn bị giọng đọc…`, "ok");
      await speak();
    } else {
      setStatus(`Đã nhận dạng ${recognized.length} ký tự. Bấm “Đọc to” để nghe.`, "ok");
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    ocrController = null;
    const message = err?.message || "Không đọc được ảnh. Vui lòng thử lại.";
    setStatus(message, "error");
    toast(message);
    updateButtons();
  }
}

async function speak() {
  const text = textEl.value.trim();
  if (!text) {
    toast("Chưa có chữ để đọc.");
    return;
  }

  if (ttsController) ttsController.abort();
  const controller = new AbortController();
  ttsController = controller;

  // Dừng âm thanh cũ (nếu có) trước khi tạo bản mới
  player.pause();
  player.removeAttribute("src");
  player.load();

  const speed = Number(speedEl.value) || 1;
  const rate = Math.round((speed - 1) * 100);

  setStatus("Đang tạo giọng đọc…", "busy");
  updateButtons();

  try {
    const res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        voice: voiceEl.value,
        rate,
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(await errorMessage(res));
    const fallbackVoice = res.headers.get("X-Voice-Fallback") === "1";
    const usedVoice = res.headers.get("X-Voice-Used") || "";
    const blob = await res.blob();
    if (controller.signal.aborted) return;

    ttsController = null;
    if (fallbackVoice) {
      const labels = {
        gtts: "Google tiếng Việt",
        "vi-VN-HoaiMyNeural": "Hoài My (Edge)",
        "vi-VN-NamMinhNeural": "Nam Minh (Edge)",
        "vieneu:Mai Anh": "Mai Anh (cục bộ)",
        "vieneu:Thùy Dung": "Thùy Dung (cục bộ)",
        "vieneu:Hải Đăng": "Hải Đăng (cục bộ)",
      };
      const label = labels[usedVoice] || usedVoice || "khác";
      if (usedVoice === "gtts") {
        toast("Giọng đang bận, tạm đọc bằng giọng Google tiếng Việt.");
      } else {
        toast(`Giọng đang bận, tạm chuyển sang giọng ${label}.`);
      }
    }
    setDownload(blob);
    player.src = audioUrl;
    player.load();
    updateButtons();

    try {
      await player.play();
      setStatus("Đang phát…", "ok");
    } catch {
      setStatus("Đã tạo xong giọng đọc. Bấm ▶ trên trình phát để nghe.", "ok");
    }
    updateButtons();
  } catch (err) {
    if (err?.name === "AbortError") return;
    ttsController = null;
    const message = err?.message || "Không tạo được giọng đọc. Kiểm tra mạng rồi thử lại.";
    setStatus(message, "error");
    toast(message);
    updateButtons();
  }
}

function stopAll() {
  const wasDoing = ocrController || ttsController || !player.paused;
  cancelPending();
  player.pause();
  if (player.currentTime > 0) player.currentTime = 0;
  if (wasDoing) setStatus("Đã dừng.", "");
  updateButtons();
}

/* ---------- Image sources ---------- */

window.addEventListener("paste", (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const imageItem = items.find((it) => it.kind === "file" && it.type.startsWith("image/"));
  if (!imageItem) return;
  const file = imageItem.getAsFile();
  if (!file) return;
  e.preventDefault();
  handleImage(file);
});

pasteBtn.addEventListener("click", async () => {
  try {
    if (!navigator.clipboard?.read) throw new Error("unsupported");
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (type) {
        const blob = await item.getType(type);
        handleImage(blob);
        return;
      }
    }
    toast("Trong clipboard không có ảnh.");
  } catch {
    toast("Trình duyệt không cho đọc clipboard. Hãy nhấn Ctrl+V để dán ảnh nhé.");
  }
});

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (file) handleImage(file);
});

dropzone.addEventListener("click", (e) => {
  if (e.target.closest("button, label, input, a")) return;
  fileInput.click();
});

dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});

window.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});

window.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) dropzone.classList.remove("dragover");
});

window.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length) return;
  const image =
    files.find((f) => f.type.startsWith("image/")) ||
    files.find((f) => /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(f.name));
  if (!image) {
    toast("Chỉ hỗ trợ file ảnh (PNG, JPG, WEBP, BMP, GIF, TIFF).");
    return;
  }
  handleImage(image);
});

/* ---------- Controls ---------- */

readBtn.addEventListener("click", () => speak());
stopBtn.addEventListener("click", stopAll);

textEl.addEventListener("input", updateButtons);

speedEl.addEventListener("input", () => {
  const value = Number(speedEl.value);
  speedVal.textContent = value.toFixed(2).replace(/0$/, "") + "x";
});

player.addEventListener("play", () => {
  setStatus("Đang phát…", "ok");
  updateButtons();
});

player.addEventListener("pause", () => {
  if (!player.ended && player.currentTime > 0) setStatus("Đã tạm dừng.", "");
  updateButtons();
});

player.addEventListener("ended", () => {
  setStatus("Đã đọc xong.", "ok");
  updateButtons();
});

window.addEventListener("beforeunload", () => {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  if (audioUrl) URL.revokeObjectURL(audioUrl);
});

updateButtons();
