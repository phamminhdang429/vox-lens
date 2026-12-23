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
let streamPlayback = null;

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

function disposeStreamPlayback() {
  if (!streamPlayback) return;
  for (const url of streamPlayback.urls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
  streamPlayback = null;
}

function resetAudio() {
  disposeStreamPlayback();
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

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function notifyFallback(usedVoice) {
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

/* ---------- Phát dần theo từng đoạn ---------- */

function loadStreamChunk(playback, index, shouldPlay) {
  if (streamPlayback !== playback || !playback.chunks[index]) return;
  playback.current = index;
  playback.waitingForNext = false;
  playback.switchingUntil = Date.now() + 300;
  const url = URL.createObjectURL(playback.chunks[index]);
  playback.urls.push(url);
  player.src = url;
  player.load();
  if (shouldPlay) {
    const attempt = player.play();
    if (attempt && typeof attempt.catch === "function") {
      attempt.catch(() => {
        if (streamPlayback !== playback) return;
        playback.wanting = false;
        setStatus("Đã có giọng đọc. Bấm ▶ trên trình phát để nghe.", "ok");
        updateButtons();
      });
    }
  }
  updateButtons();
}

function pushStreamChunk(playback, bytes) {
  const index = playback.chunks.length;
  playback.chunks.push(new Blob([bytes], { type: "audio/mpeg" }));
  playback.parts.push(bytes);
  if (index === 0 && playback.current === -1) {
    loadStreamChunk(playback, 0, playback.wanting);
  } else if (playback.waitingForNext && playback.current + 1 === index) {
    loadStreamChunk(playback, index, playback.wanting);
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
  setStatus("Đang nhận dạng chữ trong ảnh…", "busy");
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
  resetAudio();

  const speed = Number(speedEl.value) || 1;
  const rate = Math.round((speed - 1) * 100);

  const playback = {
    chunks: [],
    urls: [],
    parts: [],
    current: -1,
    total: null,
    done: false,
    wanting: true,
    waitingForNext: false,
    switchingUntil: 0,
    hadError: false,
  };
  streamPlayback = playback;

  const isCurrent = () =>
    !controller.signal.aborted && ttsController === controller && streamPlayback === playback;

  setStatus("Đang chuẩn bị giọng đọc…", "busy");
  updateButtons();

  let reader = null;
  try {
    const res = await fetch("/api/tts/stream", {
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
    if (!isCurrent()) return;

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleEvent = (event) => {
      if (!isCurrent()) return;
      if (event.type === "meta") {
        playback.total = event.total ?? null;
        if (event.fallback) notifyFallback(event.voice || "");
      } else if (event.type === "chunk") {
        pushStreamChunk(playback, base64ToBytes(event.audio));
      } else if (event.type === "done") {
        playback.done = true;
        if (playback.parts.length) {
          setDownload(new Blob(playback.parts, { type: "audio/mpeg" }));
        }
        updateButtons();
      } else if (event.type === "error") {
        throw new Error(event.message || "Không tạo được giọng đọc.");
      }
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (!isCurrent()) {
        reader.cancel().catch(() => {});
        return;
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        handleEvent(event);
        if (!isCurrent()) {
          reader.cancel().catch(() => {});
          return;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() && isCurrent()) {
      try {
        handleEvent(JSON.parse(buffer));
      } catch (err) {
        if (err instanceof SyntaxError) {
          /* bỏ dòng cuối bị cắt */
        } else {
          throw err;
        }
      }
    }
    if (!isCurrent()) return;

    if (!playback.chunks.length) {
      throw new Error("Không tạo được giọng đọc. Hãy thử lại.");
    }
    if (!playback.done) {
      playback.done = true;
      setDownload(new Blob(playback.parts, { type: "audio/mpeg" }));
    }
    ttsController = null;
    updateButtons();
  } catch (err) {
    if (err?.name === "AbortError") return;
    if (!isCurrent()) return;
    ttsController = null;
    playback.hadError = true;
    playback.done = true;
    const message = err?.message || "Không tạo được giọng đọc. Kiểm tra mạng rồi thử lại.";
    if (!playback.chunks.length) {
      resetAudio();
    } else {
      setDownload(new Blob(playback.parts, { type: "audio/mpeg" }));
    }
    setStatus(message, "error");
    toast(message);
    updateButtons();
  } finally {
    if (reader && controller.signal.aborted) {
      reader.cancel().catch(() => {});
    }
  }
}

function stopAll() {
  const wasDoing =
    ocrController || ttsController || !player.paused || (streamPlayback && !player.ended);
  cancelPending();
  const playback = streamPlayback;
  if (playback) {
    playback.wanting = false;
    playback.done = true;
    playback.waitingForNext = false;
    if (playback.chunks.length) {
      loadStreamChunk(playback, 0, false);
    } else {
      player.pause();
      if (player.currentTime > 0) player.currentTime = 0;
    }
  } else {
    player.pause();
    if (player.currentTime > 0) player.currentTime = 0;
  }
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
  if (streamPlayback) streamPlayback.wanting = true;
  setStatus("Đang phát…", "ok");
  updateButtons();
});

player.addEventListener("pause", () => {
  const playback = streamPlayback;
  if (playback && Date.now() < playback.switchingUntil) return;
  if (playback && !player.ended) playback.wanting = false;
  if (!player.ended && player.currentTime > 0) setStatus("Đã tạm dừng.", "");
  updateButtons();
});

player.addEventListener("ended", () => {
  const playback = streamPlayback;
  if (playback && !playback.hadError) {
    if (playback.current + 1 < playback.chunks.length) {
      loadStreamChunk(playback, playback.current + 1, true);
      return;
    }
    if (!playback.done) {
      playback.waitingForNext = true;
      playback.wanting = true;
      setStatus("Đang chuẩn bị đoạn tiếp theo…", "busy");
      updateButtons();
      return;
    }
  }
  if (playback && playback.hadError) {
    updateButtons();
    return;
  }
  setStatus("Đã đọc xong.", "ok");
  updateButtons();
});

window.addEventListener("beforeunload", () => {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  disposeStreamPlayback();
});

updateButtons();
