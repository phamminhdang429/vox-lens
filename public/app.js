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
const copyBtn = $("copyBtn");
const readBtn = $("readBtn");
const pauseBtn = $("pauseBtn");
const stopBtn = $("stopBtn");
const downloadLink = $("downloadLink");
const player = $("player");
const toastEl = $("toast");
const historyBtn = $("historyBtn");
const historyOverlay = $("historyOverlay");
const historyList = $("historyList");
const historyClose = $("historyClose");
const historyClear = $("historyClear");
const textMirror = $("textMirror");

let previewUrl = null;
let audioUrl = null;
let ocrController = null;
let ttsController = null;
let toastTimer = null;
let streamPlayback = null;
let paused = false;
let mirrorRange = null;

const HISTORY_KEY = "voxlens.history.v1";
const PREFS_KEY = "voxlens.prefs.v1";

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

/* ---------- Tô sáng câu đang đọc (mirror sau textarea) ---------- */

function renderTextMirror(range) {
  const text = textEl.value;
  textMirror.replaceChildren();
  let mark = null;
  if (range && range.start >= 0 && range.end <= text.length && range.end > range.start) {
    textMirror.appendChild(document.createTextNode(text.slice(0, range.start)));
    mark = document.createElement("mark");
    mark.textContent = text.slice(range.start, range.end);
    textMirror.appendChild(mark);
    textMirror.appendChild(document.createTextNode(text.slice(range.end)));
  } else {
    textMirror.textContent = text;
  }
  textMirror.scrollTop = textEl.scrollTop;
  return mark;
}

function setHighlightRange(range) {
  mirrorRange = range;
  const mark = renderTextMirror(range);
  if (mark) {
    const top = mark.offsetTop;
    const bottom = top + mark.offsetHeight;
    if (top < textEl.scrollTop + 12 || bottom > textEl.scrollTop + textEl.clientHeight - 12) {
      textEl.scrollTop = Math.max(0, top - textEl.clientHeight * 0.25);
      textMirror.scrollTop = textEl.scrollTop;
    }
  }
}

function makeLocator(source) {
  let norm = "";
  const map = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (!/\s/.test(ch)) {
      norm += ch.toLowerCase();
      map.push(i);
    }
  }
  return { norm, map };
}

function findChunkRange(playback, chunkText, index) {
  if (!playback.loc || !chunkText) return null;
  if (playback.ranges[index]) return playback.ranges[index];
  const needle = String(chunkText).toLowerCase().replace(/\s+/g, "");
  if (!needle) return null;
  let pos = playback.loc.norm.indexOf(needle, playback.cursor);
  if (pos < 0) return null;
  playback.cursor = pos + needle.length;
  const map = playback.loc.map;
  const range = {
    start: playback.baseOffset + map[pos],
    end: playback.baseOffset + map[pos + needle.length - 1] + 1,
  };
  playback.ranges[index] = range;
  return range;
}

function getSelectedRange() {
  const start = textEl.selectionStart;
  const end = textEl.selectionEnd;
  if (typeof start !== "number" || typeof end !== "number" || end <= start) return null;
  const slice = textEl.value.slice(start, end);
  if (!slice.trim()) return null;
  return { start, end, text: slice };
}

function playStatusLabel(playback) {
  if (playback && playback.total && playback.total > 1 && playback.current >= 0) {
    return `Đang phát… (${playback.current + 1}/${playback.total})`;
  }
  return "Đang phát…";
}

function highlightChunk(playback, index) {
  if (!playback || playback !== streamPlayback) return;
  if (textEl.value !== playback.rawText) return;
  const chunkText = playback.texts[index];
  if (!chunkText) {
    setHighlightRange(null);
    return;
  }
  const range = findChunkRange(playback, chunkText, index);
  setHighlightRange(range);
}

/* ---------- Lịch sử đọc ---------- */

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e) => e && typeof e.text === "string" && e.text.trim())
      .map((e) => ({ text: e.text, ts: Number(e.ts) || Date.now() }));
  } catch {
    return [];
  }
}

function persistHistory(list) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {
    /* localStorage có thể bị chặn hoặc đầy */
  }
}

function saveHistoryEntry(text) {
  const value = String(text || "").trim();
  if (!value) return;
  const list = loadHistory().filter((e) => e.text !== value);
  list.unshift({ text: value, ts: Date.now() });
  persistHistory(list.slice(0, 30));
}

function formatHistoryTime(ts) {
  try {
    return new Date(ts).toLocaleString("vi-VN", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function renderHistoryModal() {
  const list = loadHistory();
  historyList.replaceChildren();
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "Chưa có lịch sử. Ảnh nhận dạng xong sẽ được lưu tại đây.";
    historyList.appendChild(empty);
    return;
  }
  for (const entry of list) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "history-item";
    const time = document.createElement("span");
    time.className = "history-time";
    time.textContent = formatHistoryTime(entry.ts);
    const snippet = document.createElement("span");
    snippet.className = "history-snippet";
    const oneLine = entry.text.replace(/\s+/g, " ").trim();
    snippet.textContent = oneLine.length > 220 ? oneLine.slice(0, 220) + "…" : oneLine;
    item.append(time, snippet);
    item.addEventListener("click", () => {
      textEl.value = entry.text;
      setHighlightRange(null);
      updateButtons();
      closeHistory();
      setStatus("Đã mở từ lịch sử. Bấm “Đọc to” để nghe.", "ok");
    });
    historyList.appendChild(item);
  }
}

function openHistory() {
  renderHistoryModal();
  historyOverlay.classList.remove("hidden");
}

function closeHistory() {
  historyOverlay.classList.add("hidden");
}

/* ---------- Lưu tùy chọn ---------- */

function loadPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    if (typeof prefs.voice === "string" && Array.from(voiceEl.options).some((o) => o.value === prefs.voice)) {
      voiceEl.value = prefs.voice;
    }
    if (typeof prefs.speed === "number" && prefs.speed >= 0.5 && prefs.speed <= 1.5) {
      speedEl.value = String(prefs.speed);
    }
    if (typeof prefs.autoRead === "boolean") {
      autoReadEl.checked = prefs.autoRead;
    }
  } catch {
    /* ignore */
  }
  updateSpeedLabel();
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        voice: voiceEl.value,
        speed: Number(speedEl.value) || 1,
        autoRead: autoReadEl.checked,
      })
    );
  } catch {
    /* ignore */
  }
}

function updateSpeedLabel() {
  const value = Number(speedEl.value);
  speedVal.textContent = value.toFixed(2).replace(/0$/, "") + "x";
}

function updateButtons() {
  const hasText = textEl.value.trim().length > 0;
  const hasSelection = !!getSelectedRange();
  const generating = !!ttsController;
  const canStopAudio = !player.ended && (!player.paused || player.currentTime > 0);
  copyBtn.disabled = !hasText;
  readBtn.disabled = !hasText || generating;
  readBtn.textContent = hasSelection ? "▶ Đọc đoạn chọn" : "▶ Đọc to";
  stopBtn.disabled = !(ocrController || generating || canStopAudio || paused);
  const canPause =
    !!streamPlayback &&
    streamPlayback.chunks.length > 0 &&
    !streamPlayback.stopped &&
    (paused || generating || !player.paused);
  pauseBtn.disabled = !canPause;
  pauseBtn.textContent = paused ? "▶ Tiếp tục" : "⏸ Tạm dừng";
}

function disposeStreamPlayback() {
  if (!streamPlayback) return;
  streamPlayback.stopped = true;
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
  paused = false;
  setHighlightRange(null);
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
  if (paused) shouldPlay = false;
  const url = URL.createObjectURL(playback.chunks[index]);
  playback.urls.push(url);
  player.src = url;
  player.load();
  if (shouldPlay) {
    const attempt = player.play();
    if (attempt && typeof attempt.catch === "function") {
      attempt.catch(() => {
        if (streamPlayback !== playback) return;
        if (paused || playback.stopped) return;
        playback.wanting = false;
        setStatus("Đã có giọng đọc. Bấm ▶ trên trình phát để nghe.", "ok");
        updateButtons();
      });
    }
  }
  updateButtons();
}

function pushStreamChunk(playback, bytes, text) {
  const index = playback.chunks.length;
  playback.chunks.push(new Blob([bytes], { type: "audio/mpeg" }));
  playback.texts.push(text || "");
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
  renderTextMirror(null);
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
    setHighlightRange(null);
    saveHistoryEntry(recognized);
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

async function speak({ allowSelection = false } = {}) {
  const fullText = textEl.value;
  const sel = allowSelection ? getSelectedRange() : null;
  const text = (sel ? sel.text : fullText).trim();
  if (!text) {
    toast("Chưa có chữ để đọc.");
    return;
  }

  if (!sel) saveHistoryEntry(text);

  if (ttsController) ttsController.abort();
  const controller = new AbortController();
  ttsController = controller;

  // Dừng âm thanh cũ (nếu có) trước khi tạo bản mới
  resetAudio();

  const speed = Number(speedEl.value) || 1;
  const rate = Math.round((speed - 1) * 100);

  const playback = {
    chunks: [],
    texts: [],
    urls: [],
    parts: [],
    current: -1,
    total: null,
    done: false,
    wanting: true,
    waitingForNext: false,
    switchingUntil: 0,
    hadError: false,
    stopped: false,
    rawText: fullText,
    baseOffset: sel ? sel.start : 0,
    loc: makeLocator(sel ? sel.text : fullText),
    ranges: {},
    cursor: 0,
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
        vieneuConfig: window.VoxLensSettings?.getVieneuConfig?.() || "nano",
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
        pushStreamChunk(playback, base64ToBytes(event.audio), event.text);
      } else if (event.type === "done") {
        playback.done = true;
        if (playback.parts.length) {
          setDownload(new Blob(playback.parts, { type: "audio/mpeg" }));
        }
        if (playback.waitingForNext && playback.current >= playback.chunks.length - 1) {
          playback.waitingForNext = false;
          if (paused) {
            setStatus("Đã tạm dừng.", "");
          } else {
            playback.wanting = false;
            setHighlightRange(null);
            setStatus("Đã đọc xong.", "ok");
          }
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
  paused = false;
  setHighlightRange(null);
  const playback = streamPlayback;
  if (playback) {
    playback.wanting = false;
    playback.done = true;
    playback.waitingForNext = false;
    playback.stopped = true;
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

function togglePause() {
  const playback = streamPlayback;
  if (!playback || !playback.chunks.length || playback.stopped) return;
  if (!paused) {
    paused = true;
    playback.wanting = false;
    if (!player.paused) {
      player.pause();
    }
    setStatus("Đã tạm dừng.", "");
  } else {
    paused = false;
    playback.wanting = true;
    if (!player.ended && player.src) {
      const attempt = player.play();
      if (attempt && typeof attempt.catch === "function") {
        attempt.catch(() => {
          paused = true;
          playback.wanting = false;
          setStatus("Đã tạm dừng. Bấm “Tiếp tục” hoặc ▶ trên trình phát để nghe.", "");
          updateButtons();
        });
      }
    } else if (playback.current + 1 < playback.chunks.length) {
      loadStreamChunk(playback, playback.current + 1, true);
    } else if (playback.waitingForNext) {
      setStatus("Đang chuẩn bị đoạn tiếp theo…", "busy");
    } else {
      setStatus("Đã đọc xong.", "ok");
    }
  }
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
  window.switchView?.("paste");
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

async function copyText() {
  const text = textEl.value;
  if (!text.trim()) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("no clipboard api");
    }
    toast("Đã sao chép văn bản.");
  } catch {
    try {
      const prevStart = textEl.selectionStart;
      const prevEnd = textEl.selectionEnd;
      textEl.select();
      const ok = document.execCommand("copy");
      textEl.setSelectionRange(prevStart, prevEnd);
      toast(ok ? "Đã sao chép văn bản." : "Không sao chép được. Hãy nhấn Ctrl+C.");
    } catch {
      toast("Không sao chép được. Hãy nhấn Ctrl+C.");
    }
  }
}

copyBtn.addEventListener("click", copyText);
readBtn.addEventListener("click", () => speak({ allowSelection: true }));
pauseBtn.addEventListener("click", togglePause);
stopBtn.addEventListener("click", stopAll);

textEl.addEventListener("input", () => {
  setHighlightRange(null);
  if (streamPlayback) streamPlayback.rawText = textEl.value;
  updateButtons();
});
textEl.addEventListener("select", updateButtons);
textEl.addEventListener("keyup", updateButtons);
textEl.addEventListener("mouseup", updateButtons);
textEl.addEventListener("scroll", () => {
  textMirror.scrollTop = textEl.scrollTop;
});

speedEl.addEventListener("input", () => {
  updateSpeedLabel();
  savePrefs();
});

voiceEl.addEventListener("change", savePrefs);
autoReadEl.addEventListener("change", savePrefs);
window.addEventListener("voxlens:vieneu-config", () => {
  const changed = window.VoxLensSettings?.applyVoiceOptions?.(voiceEl);
  if (!changed?.changed) return;
  savePrefs();
  const oldName = changed.previous?.slice(7) || "giọng đã chọn";
  const newName = changed.value.slice(7);
  toast(`Nano không có ${oldName}; đã chọn ${newName}. Muốn dùng đúng giọng cũ, chọn Turbo fp32 trong Cài đặt.`);
});

historyBtn.addEventListener("click", openHistory);
historyClose.addEventListener("click", closeHistory);
historyClear.addEventListener("click", () => {
  persistHistory([]);
  renderHistoryModal();
});
historyOverlay.addEventListener("click", (e) => {
  if (e.target === historyOverlay) closeHistory();
});
window.addEventListener("keydown", (e) => {
  const modalOpen = !historyOverlay.classList.contains("hidden");
  if (e.key === "Escape") {
    if (modalOpen) {
      closeHistory();
    } else if (!stopBtn.disabled) {
      stopAll();
    }
    return;
  }
  if (modalOpen) return;
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    if (!readBtn.disabled) {
      e.preventDefault();
      speak({ allowSelection: true });
    }
    return;
  }
  if (e.code === "Space" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = e.target?.tagName;
    const inMusicPanel = Boolean(e.target?.closest?.(".music-panel"));
    if (
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      (!inMusicPanel && (tag === "INPUT" || tag === "BUTTON" || tag === "LABEL")) ||
      tag === "A" ||
      tag === "AUDIO" ||
      e.target?.isContentEditable
    ) {
      return;
    }
    if (!pauseBtn.disabled) {
      e.preventDefault();
      togglePause();
    }
  }
});

player.addEventListener("play", () => {
  const playback = streamPlayback;
  if (playback) {
    playback.wanting = true;
    if (!playback.stopped) {
      paused = false;
      highlightChunk(playback, playback.current);
    }
  }
  setStatus(playStatusLabel(playback), "ok");
  updateButtons();
});

player.addEventListener("pause", () => {
  const playback = streamPlayback;
  if (playback && Date.now() < playback.switchingUntil) return;
  if (!playback || playback.stopped) {
    updateButtons();
    return;
  }
  if (!player.ended) playback.wanting = false;
  if (!player.ended && player.currentTime > 0) {
    paused = true;
    setStatus("Đã tạm dừng.", "");
  }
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
      if (!paused) {
        playback.wanting = true;
        setStatus("Đang chuẩn bị đoạn tiếp theo…", "busy");
      }
      updateButtons();
      return;
    }
  }
  if (playback && playback.hadError) {
    paused = false;
    updateButtons();
    return;
  }
  paused = false;
  setHighlightRange(null);
  setStatus("Đã đọc xong.", "ok");
  updateButtons();
});

window.addEventListener("beforeunload", () => {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  disposeStreamPlayback();
});

loadPrefs();
renderTextMirror(null);
updateButtons();
