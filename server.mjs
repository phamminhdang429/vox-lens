import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createLibrary } from "./lib/library.mjs";
import { createSyncStore, isSyncTokenValid } from "./lib/sync.mjs";
import { createAudioCache, DEFAULT_CACHE_MAX_BYTES } from "./lib/audio-cache.mjs";
import {
  createTtsPolicy,
  DEFAULT_VIENEU_CONFIG,
  normalizeVieneuConfig,
  resolveVoiceSpec,
  voiceLabel,
} from "./lib/tts-policy.mjs";
import { guardLocalRequest } from "./lib/request-guard.mjs";
import { timingLog, rotateTimingLog } from "./lib/timing-log.mjs";
import truyenfullAdapter from "./adapters/truyenfull.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === "win32";
const PUBLIC_DIR = path.join(__dirname, "public");
const TESSDATA_DIR = path.join(__dirname, "tessdata");
const venvPython = (venvDir, override) =>
  override ||
  (IS_WIN
    ? path.join(__dirname, venvDir, "Scripts", "python.exe")
    : path.join(__dirname, venvDir, "bin", "python"));
const EDGE_PYTHON = venvPython(".venv", process.env.EDGE_PYTHON);
// Buộc Python đọc/ghi UTF-8 kể cả trên Windows (mặc định codepage có thể làm hỏng tiếng Việt).
const PY_ENV = {
  ...process.env,
  PYTHONUTF8: "1",
  PYTHONIOENCODING: "utf-8",
  PYTHONUNBUFFERED: "1",
};
const EDGE_HELPER = path.join(__dirname, "edge_synth.py");
const PYTHON3_BIN = process.env.PYTHON3_BIN || (IS_WIN ? "python" : "python3");
const OCR_PREPROCESS = path.join(__dirname, "ocr_preprocess.py");
const VIETOCR_PYTHON = venvPython(".venv-vietocr", process.env.VIETOCR_PYTHON);
const VIETOCR_SCRIPT = path.join(__dirname, "ocr_vietocr.py");
const VIETOCR_WEIGHTS =
  process.env.VIETOCR_WEIGHTS || path.join(__dirname, "models", "vietocr", "vgg_transformer.pth");
const PREPROCESS_PYTHON = process.env.PREPROCESS_PYTHON || VIETOCR_PYTHON;
const VIENEU_PYTHON = venvPython(".venv-vieneu", process.env.VIENEU_PYTHON);
const VIENEU_WORKER = path.join(__dirname, "vieneu_worker.py");
const GTTS_CLI =
  process.env.GTTS_CLI ||
  path.join(os.homedir(), ".local", "bin", IS_WIN ? "gtts-cli.exe" : "gtts-cli");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const library = createLibrary({ adapter: truyenfullAdapter });
const syncStore = createSyncStore({ dataDir: library.dataDir });
const SETTINGS_FILE = path.join(library.dataDir, "settings.json");
const MUSIC_DIR = path.join(library.dataDir, "music");
const SPOTIFY_CONFIG_FILE = path.join(library.dataDir, "spotify.json");
const MPRIS_SCRIPT = path.join(__dirname, "scripts", "mpris_ctl.py");
const MPRIS_ACTIONS = new Set(["playpause", "play", "pause", "next", "prev", "seek", "volume", "loop", "open"]);
const MPRIS_BUS_RE = /^org\.mpris\.MediaPlayer2\.[A-Za-z0-9_.-]+$/;
const SPOTIFY_URI_RE = /^spotify:(track|album|playlist|artist|episode|show):[A-Za-z0-9]+$/;
const SPOTIFY_SEARCH_RE = /^spotify:search:.{1,200}$/;
let spotifyTokenCache = { token: "", expiresAt: 0, clientId: "" };
const spicetifyBridge = { lastSeen: 0, jobs: [], requests: new Map() };
const SPICETIFY_ORIGINS = ["https://open.spotify.com", "https://xpui.app.spotify.com", "null"];
const MUSIC_TYPES = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
};
const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
let youtubeDownloadBusy = false;
const audioCache = createAudioCache({
  dir: path.join(library.dataDir, "audio-cache"),
  maxBytes: Number(process.env.VOXLENS_AUDIO_CACHE_MAX_BYTES) || DEFAULT_CACHE_MAX_BYTES,
});

const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_TEXT = 15000;
const CHUNK_MAX = 1200;

// Edge TTS là dịch vụ miễn phí, đôi khi bỏ rơi kết nối (nhất là IP datacenter/VPN).
// Nếu cả 2 giọng Edge đều lỗi, tạm nghỉ một lúc rồi dùng giọng Google tiếng Việt thay thế.
const EDGE_TIMEOUT_MS = 10000;
const EDGE_PROBE_TIMEOUT_MS = 6000;
const EDGE_COOLDOWN_MS = 10 * 60 * 1000;
let edgeCooldownUntil = 0;
let edgeProbePromise = null;

const EDGE_VOICES = new Set(["vi-VN-HoaiMyNeural", "vi-VN-NamMinhNeural"]);
const VIENEU_VOICES = new Set([
  "Mai Anh",
  "Thùy Dung",
  "Hải Đăng",
  "Adam",
  "Ái Hân",
  "Mỹ Duyên",
  "Đức Trí",
  "Hữu Quân",
  "Xuân Tiên",
  "Trúc Ly",
  "Anh Khôi",
  "Minh Quân",
  "Mạnh Dũng",
]);
const DEFAULT_VOICE = "vieneu:Mai Anh";
const EDGE_TO_VIENEU = {
  "vi-VN-HoaiMyNeural": "Mai Anh",
  "vi-VN-NamMinhNeural": "Hải Đăng",
};
const VIENEU_TO_EDGE = {
  "Mai Anh": "vi-VN-HoaiMyNeural",
  "Thùy Dung": "vi-VN-HoaiMyNeural",
  "Hải Đăng": "vi-VN-NamMinhNeural",
};

function resolveVoice(raw) {
  if (typeof raw === "string") {
    if (raw === "gtts") return raw;
    if (raw.startsWith("vieneu:") && VIENEU_VOICES.has(raw.slice(7))) return raw;
    if (EDGE_VOICES.has(raw)) return raw;
  }
  return DEFAULT_VOICE;
}

const IMAGE_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/x-ms-bmp": "bmp",
  "image/gif": "gif",
  "image/tiff": "tiff",
};

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(httpError(413, "Ảnh quá lớn (tối đa 25MB)."));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function cleanOcr(text) {
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function runTesseract(imgPath, psm) {
  const { stdout } = await execFileAsync(
    "tesseract",
    [
      imgPath,
      "stdout",
      "-l",
      "vie+eng",
      "--tessdata-dir",
      TESSDATA_DIR,
      "--psm",
      String(psm),
    ],
    {
      timeout: 90000,
      maxBuffer: 20 * 1024 * 1024,
      encoding: "utf8",
    }
  );
  return cleanOcr(stdout || "");
}

/* ---------- OCR worker cục bộ (giữ RapidOCR + VietOCR trong RAM) ---------- */

const OCR_WORKER_INIT_TIMEOUT_MS = 3 * 60 * 1000;

let ocrProc = null;
let ocrReadyPromise = null;
let ocrIsReady = false;
let ocrShuttingDown = false;
let ocrNextId = 1;
const ocrPending = new Map();

function failOcr(err) {
  ocrIsReady = false;
  for (const [, p] of ocrPending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  ocrPending.clear();
}

function startOcrWorker() {
  if (ocrProc && ocrReadyPromise) return ocrReadyPromise;
  if (ocrShuttingDown) return Promise.reject(new Error("Server đang dừng"));

  let proc;
  try {
    proc = spawn(VIETOCR_PYTHON, [VIETOCR_SCRIPT, "--worker", "--weights", VIETOCR_WEIGHTS], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...PY_ENV, VIETOCR_WEIGHTS },
    });
  } catch (err) {
    return Promise.reject(err);
  }
  ocrProc = proc;
  ocrIsReady = false;

  let readyResolve, readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  readyPromise.catch(() => {});
  ocrReadyPromise = readyPromise;

  let settled = false;
  const initTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    const err = new Error("OCR worker khởi động quá lâu");
    readyReject(err);
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, OCR_WORKER_INIT_TIMEOUT_MS);

  const onGone = (err) => {
    clearTimeout(initTimer);
    if (!settled) {
      settled = true;
      readyReject(err);
    }
    failOcr(err);
    if (ocrProc === proc) {
      ocrProc = null;
      ocrReadyPromise = null;
    }
  };

  let outBuf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        console.error("[ocr] worker stdout:", line.slice(0, 300));
        continue;
      }
      if (msg.ready) {
        clearTimeout(initTimer);
        settled = true;
        ocrIsReady = true;
        readyResolve(true);
        console.log("[ocr] OCR cục bộ (RapidOCR + VietOCR) sẵn sàng.");
        continue;
      }
      if (msg.fatal) {
        onGone(new Error(msg.fatal));
        continue;
      }
      const p = ocrPending.get(msg.id);
      if (!p) continue;
      ocrPending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve({ text: msg.text || "", lines: msg.lines || [] });
      else p.reject(new Error(msg.error || "OCR worker lỗi không rõ"));
    }
  });

  let errBuf = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    errBuf += chunk;
    let idx;
    while ((idx = errBuf.indexOf("\n")) >= 0) {
      const line = errBuf.slice(0, idx).trim();
      errBuf = errBuf.slice(idx + 1);
      if (line) console.error("[ocr-py]", line.slice(0, 300));
    }
  });

  proc.stdin.on("error", () => {
    /* worker chết thì exit sẽ xử lý */
  });
  proc.on("error", (err) => onGone(err));
  proc.on("exit", (code, signal) => {
    if (!ocrShuttingDown) {
      console.warn(`[ocr] OCR worker đã thoát (code=${code}, signal=${signal}).`);
    }
    onGone(new Error(`OCR worker đã dừng (code=${code})`));
  });

  return readyPromise;
}

async function ocrWorkerRequest(imgPath) {
  await startOcrWorker();
  const proc = ocrProc;
  if (!proc || !proc.stdin.writable) throw new Error("OCR worker chưa sẵn sàng");
  const id = ocrNextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!ocrPending.has(id)) return;
      ocrPending.delete(id);
      reject(new Error("OCR xử lý quá lâu"));
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, 240000);
    ocrPending.set(id, { resolve, reject, timer });
    try {
      proc.stdin.write(JSON.stringify({ id, image: imgPath }) + "\n");
    } catch (err) {
      ocrPending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function runVietOcr(imgPath) {
  try {
    await fsp.access(VIETOCR_WEIGHTS);
    await fsp.access(VIETOCR_PYTHON);
  } catch {
    return null; // chưa cài VietOCR -> dùng Tesseract dự phòng
  }

  // Ưu tiên worker thường trú: model đã nằm sẵn trong RAM, không nạp lại mỗi ảnh.
  try {
    const data = await ocrWorkerRequest(imgPath);
    return cleanOcr(data.text || "");
  } catch (err) {
    console.error(
      "[ocr] OCR worker lỗi, thử chạy một lần:",
      String(err?.stderr || err?.message || err).trim().slice(0, 300)
    );
  }

  try {
    const { stdout, stderr } = await execFileAsync(VIETOCR_PYTHON, [VIETOCR_SCRIPT, imgPath], {
      timeout: 240000,
      maxBuffer: 20 * 1024 * 1024,
      encoding: "utf8",
      env: { ...process.env, VIETOCR_WEIGHTS },
    });
    if (stderr && /lỗi|error/i.test(stderr) && !/\[ocr_vietocr\]/.test(stderr)) {
      console.error("[ocr] vietocr stderr:", stderr.trim().slice(0, 500));
    }
    const data = JSON.parse(stdout);
    return cleanOcr(data?.text || "");
  } catch (err) {
    console.error(
      "[ocr] VietOCR lỗi, chuyển sang Tesseract:",
      String(err?.stderr || err?.message || err).trim().slice(0, 500)
    );
    return null;
  }
}

async function handleOcr(req, res) {
  const mime = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!mime.startsWith("image/")) {
    throw httpError(415, "Chỉ hỗ trợ file ảnh (PNG, JPG, WEBP, BMP, GIF, TIFF).");
  }
  const ext = IMAGE_EXT[mime] || "png";
  const body = await readBody(req, MAX_UPLOAD);
  if (!body.length) throw httpError(400, "Ảnh rỗng.");

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "imgreader-ocr-"));
  const imgPath = path.join(tmpDir, `input.${ext}`);
  const prepPath = path.join(tmpDir, "prepped.png");
  try {
    await fsp.writeFile(imgPath, body);

    // Chính: RapidOCR (phát hiện dòng) + VietOCR vgg_transformer (nhận dạng dấu tiếng Việt).
    // Tiền xử lý (đảo nền tối, tăng tương phản, phóng to ảnh nhỏ) chạy luôn trong tiến
    // trình OCR để khỏi phải khởi động thêm một tiến trình Python cho mỗi ảnh.
    let text = await runVietOcr(imgPath);
    let engine = "vietocr";
    if (!text) {
      // Dự phòng: Tesseract tiếng Việt (chạy được cả khi chưa tải model VietOCR).
      let ocrPath = imgPath;
      const preprocess = async (py) =>
        execFileAsync(py, [OCR_PREPROCESS, imgPath, prepPath], {
          timeout: 45000,
          maxBuffer: 10 * 1024 * 1024,
          env: PY_ENV,
        });
      try {
        await preprocess(PREPROCESS_PYTHON);
        const st = await fsp.stat(prepPath);
        if (st.size > 0) ocrPath = prepPath;
      } catch (err) {
        if (PREPROCESS_PYTHON !== PYTHON3_BIN) {
          try {
            await preprocess(PYTHON3_BIN);
            const st = await fsp.stat(prepPath);
            if (st.size > 0) ocrPath = prepPath;
          } catch (err2) {
            console.error(
              "[ocr] tiền xử lý ảnh lỗi, dùng ảnh gốc:",
              String(err2?.stderr || err2?.message || err2).trim().slice(0, 300)
            );
          }
        } else {
          console.error(
            "[ocr] tiền xử lý ảnh lỗi, dùng ảnh gốc:",
            String(err?.stderr || err?.message || err).trim().slice(0, 300)
          );
        }
      }
      engine = "tesseract";
      text = await runTesseract(ocrPath, 3);
      if (!text) {
        // Fallback cho ảnh chỉ có một khối chữ
        text = await runTesseract(ocrPath, 6);
      }
      if (!text && ocrPath !== imgPath) {
        text = await runTesseract(imgPath, 3);
        if (!text) text = await runTesseract(imgPath, 6);
      }
    }
    sendJson(res, 200, { text, engine });
  } catch (err) {
    console.error("[ocr]", err?.stderr || err?.message || err);
    throw httpError(500, "Không đọc được chữ trong ảnh. Hãy thử ảnh rõ hơn.");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

function splitIntoChunks(text, maxLen = CHUNK_MAX) {
  const chunks = [];
  const paragraphs = text
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let current = "";
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  const add = (piece) => {
    if (!piece) return;
    if (!current) {
      current = piece;
    } else if (current.length + 1 + piece.length <= maxLen) {
      current += " " + piece;
    } else {
      flush();
      current = piece;
    }
  };

  for (const para of paragraphs) {
    if (para.length <= maxLen) {
      add(para);
      continue;
    }
    const sentences = para.split(/(?<=[.!?…;:])\s+/);
    for (const sentence of sentences) {
      let rest = sentence.trim();
      while (rest.length > maxLen) {
        let cut = rest.lastIndexOf(" ", maxLen);
        if (cut < Math.floor(maxLen * 0.5)) cut = maxLen;
        add(rest.slice(0, cut).trim());
        flush();
        rest = rest.slice(cut).trim();
      }
      add(rest);
    }
  }
  flush();
  return chunks;
}

function parseTtsPayload(raw) {
  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    throw httpError(400, "Dữ liệu gửi lên không hợp lệ.");
  }

  const text = String(payload?.text || "").trim();
  if (!text) throw httpError(400, "Không có chữ để đọc.");
  if (text.length > MAX_TEXT) {
    throw httpError(413, `Đoạn chữ quá dài (tối đa ${MAX_TEXT.toLocaleString("vi-VN")} ký tự).`);
  }

  const requestedVoice = resolveVoice(payload?.voice);
  const vieneuConfig = normalizeVieneuConfig(payload?.vieneuConfig);
  let rate = Number(payload?.rate);
  if (!Number.isFinite(rate)) rate = 0;
  rate = Math.max(-50, Math.min(100, Math.round(rate)));
  const rateStr = `${rate >= 0 ? "+" : ""}${rate}%`;
  return { text, requestedVoice, vieneuConfig, rate, rateStr };
}

const shortError = (err) =>
  String(err?.stderr || err?.message || err).trim().split("\n").slice(-1)[0].slice(0, 300);

async function handleTts(req, res) {
  const raw = await readBody(req, 1024 * 1024);
  const { text, requestedVoice, vieneuConfig, rate, rateStr } = parseTtsPayload(raw);

  const chunks = splitIntoChunks(text);
  if (!chunks.length) throw httpError(400, "Không có chữ để đọc.");

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "imgreader-tts-"));
  const shortErr = shortError;
  try {
    let audio = null;
    let usedVoice = requestedVoice;
    let fallback = false;

    const tryVieneu = async (name, isFallback) => {
      try {
        audio = await synthesizeViaVieneu(text, name, rate, tmpDir, vieneuConfig);
        usedVoice = `vieneu:${name}`;
        fallback = isFallback;
        return true;
      } catch (err) {
        console.error("[tts] VieNeu-TTS thất bại:", shortErr(err));
        return false;
      }
    };

    const tryEdge = async (voiceName, isFallback) => {
      try {
        const result = await synthesizeViaEdge(chunks, voiceName, rateStr, tmpDir);
        audio = result.audio;
        usedVoice = result.voice;
        fallback = isFallback || result.fallback;
        return true;
      } catch (err) {
        console.error(`[tts] Edge TTS (${voiceName}) thất bại:`, shortErr(err));
        return false;
      }
    };

    const tryGtts = async () => {
      try {
        audio = await synthesizeViaGtts(chunks, rate, tmpDir);
        usedVoice = "gtts";
        fallback = true;
        return true;
      } catch (err) {
        console.error("[tts] Google TTS cũng lỗi:", shortErr(err));
        return false;
      }
    };

    let ok = false;
    if (requestedVoice.startsWith("vieneu:")) {
      const name = requestedVoice.slice(7);
      ok = await tryVieneu(name, false);
      if (!ok) ok = await tryEdge(VIENEU_TO_EDGE[name] || "vi-VN-HoaiMyNeural", true);
    } else if (EDGE_VOICES.has(requestedVoice)) {
      ok = await tryEdge(requestedVoice, false);
      if (!ok) ok = await tryVieneu(EDGE_TO_VIENEU[requestedVoice], true);
    }
    if (!ok) ok = await tryGtts();
    if (!ok) {
      throw httpError(502, "Không tạo được giọng đọc. Kiểm tra kết nối mạng rồi thử lại.");
    }

    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Length": audio.length,
      "Cache-Control": "no-store",
      "X-Chunk-Count": String(chunks.length),
      // Header HTTP chỉ nhận ASCII: mã hoá tên giọng có dấu (Thùy Dung, Hải Đăng).
      "X-Voice-Used": encodeURIComponent(usedVoice),
      "X-Voice-Fallback": fallback ? "1" : "0",
    });
    res.end(audio);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

/* ---------- VieNeu-TTS chạy cục bộ (worker Python giữ model trong RAM) ---------- */

const VIENEU_INIT_TIMEOUT_MS = 5 * 60 * 1000;

let vieneuProc = null;
let vieneuReadyPromise = null;
let vieneuIsReady = false;
let vieneuShuttingDown = false;
let vieneuNextId = 1;
const vieneuPending = new Map();

function failVieneu(err) {
  vieneuIsReady = false;
  for (const [, p] of vieneuPending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  vieneuPending.clear();
}

function startVieneuWorker() {
  if (vieneuProc && vieneuReadyPromise) return vieneuReadyPromise;
  if (vieneuShuttingDown) return Promise.reject(new Error("Server đang dừng"));

  let proc;
  try {
    proc = spawn(VIENEU_PYTHON, [VIENEU_WORKER], {
      stdio: ["pipe", "pipe", "pipe"],
      // All model assets are installed locally; skip Hub HEAD retries on startup.
      env: {
        ...PY_ENV,
        HF_HUB_OFFLINE: process.env.VIENEU_HF_HUB_OFFLINE ?? "1",
        VOXLENS_VIENEU_CONFIG: DEFAULT_VIENEU_CONFIG,
      },
    });
  } catch (err) {
    return Promise.reject(err);
  }
  vieneuProc = proc;
  vieneuIsReady = false;

  let readyResolve, readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // tránh unhandled rejection khi worker chết lúc chưa ai gọi
  readyPromise.catch(() => {});
  vieneuReadyPromise = readyPromise;

  let settled = false;
  let initTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    const err = new Error("VieNeu-TTS khởi động quá lâu");
    readyReject(err);
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, VIENEU_INIT_TIMEOUT_MS);

  const onGone = (err) => {
    clearTimeout(initTimer);
    if (!settled) {
      settled = true;
      readyReject(err);
    }
    failVieneu(err);
    if (vieneuProc === proc) {
      vieneuProc = null;
      vieneuReadyPromise = null;
    }
  };

  let outBuf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        console.error("[vieneu] stdout:", line.slice(0, 300));
        continue;
      }
      if (msg.ready) {
        clearTimeout(initTimer);
        settled = true;
        vieneuIsReady = true;
        readyResolve(true);
        console.log("[tts] VieNeu-TTS cục bộ sẵn sàng.");
        continue;
      }
      if (msg.fatal) {
        onGone(new Error(msg.fatal));
        continue;
      }
      const p = vieneuPending.get(msg.id);
      if (!p) continue;
      if (p.onMessage) {
        // Yêu cầu phát dần: các sự kiện start/chunk/done/error của worker
        if (msg.type === "error") {
          vieneuPending.delete(msg.id);
          clearTimeout(p.timer);
          p.reject(new Error(msg.error || "VieNeu-TTS lỗi không rõ"));
        } else if (msg.type === "done") {
          vieneuPending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve({ cancelled: !!msg.cancelled });
        } else {
          if (p.resetTimer) p.resetTimer();
          p.onMessage(msg);
        }
        continue;
      }
      vieneuPending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve();
      else p.reject(new Error(msg.error || "VieNeu-TTS lỗi không rõ"));
    }
  });

  let errBuf = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    errBuf += chunk;
    let idx;
    while ((idx = errBuf.indexOf("\n")) >= 0) {
      const line = errBuf.slice(0, idx).trim();
      errBuf = errBuf.slice(idx + 1);
      if (line && !line.includes("Warning: You are sending unauthenticated requests")) {
        console.error("[vieneu]", line.slice(0, 300));
      }
    }
  });

  proc.stdin.on("error", () => {
    /* worker chết thì exit sẽ xử lý */
  });
  proc.on("error", (err) => onGone(err));
  proc.on("exit", (code, signal) => {
    if (!vieneuShuttingDown) {
      console.warn(`[tts] VieNeu worker đã thoát (code=${code}, signal=${signal}).`);
    }
    onGone(new Error(`VieNeu worker đã dừng (code=${code})`));
  });

  return readyPromise;
}

async function vieneuRequest(text, voice, outPath, config = DEFAULT_VIENEU_CONFIG) {
  await startVieneuWorker();
  const proc = vieneuProc;
  if (!proc || !proc.stdin.writable) throw new Error("VieNeu worker chưa sẵn sàng");
  const id = vieneuNextId++;
  const timeoutMs = Math.min(600000, Math.max(120000, text.length * 150));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!vieneuPending.has(id)) return;
      vieneuPending.delete(id);
      reject(new Error("VieNeu-TTS xử lý quá lâu"));
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    vieneuPending.set(id, { resolve, reject, timer });
    try {
      proc.stdin.write(JSON.stringify({ id, text, voice, outPath, config }) + "\n");
    } catch (err) {
      vieneuPending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

// Hàng đợi riêng cho đoạn truyện: VieNeu xử lý tuần tự trong một worker, nên
// yêu cầu của đoạn sắp phát phải được ưu tiên trước các đoạn tải nền, và yêu cầu
// đã bị huỷ (đổi chương/vị trí) phải bị bỏ khỏi hàng đợi thay vì chiếm worker.
const vieneuLibraryQueue = [];
let vieneuLibraryRunning = false;
let vieneuLibrarySeq = 0;
let vieneuLibraryRunningJob = null;
let vieneuLibraryStartedAt = 0;

function pumpVieneuLibrary() {
  if (vieneuLibraryRunning) return;
  vieneuLibraryRunning = true;
  (async () => {
    while (vieneuLibraryQueue.length) {
      const live = [];
      for (const job of vieneuLibraryQueue.splice(0)) {
        if (job.shouldAbort?.()) {
          const err = new Error("Đã huỷ yêu cầu tạo audio.");
          err.status = 499;
          err.code = "aborted";
          job.reject(err);
        } else {
          live.push(job);
        }
      }
      if (!live.length) break;
      live.sort((a, b) => a.priority - b.priority || a.order - b.order);
      const job = live.shift();
      vieneuLibraryQueue.push(...live);
      vieneuLibraryRunningJob = job;
      const runStarted = Date.now();
      vieneuLibraryStartedAt = runStarted;
      timingLog("server", "vieneu-job-start", {
        requestId: job.requestId,
        priority: job.priority,
        queueWaitMs: runStarted - job.enqueuedAt,
        queueAhead: live.length,
        chars: job.text.length,
        queue: ttsQueueSnapshot(),
      });
      try {
        await vieneuRequest(job.text, job.voice, job.outPath, job.config);
        job.resolve({ queueWaitMs: runStarted - job.enqueuedAt, runStarted });
      } catch (err) {
        job.reject(err);
      } finally {
        vieneuLibraryRunningJob = null;
        vieneuLibraryStartedAt = 0;
      }
    }
    vieneuLibraryRunning = false;
  })();
}

function vieneuRequestScheduled(text, voice, outPath, { priority = 1, shouldAbort = null, requestId = null, config = DEFAULT_VIENEU_CONFIG } = {}) {
  return new Promise((resolve, reject) => {
    const job = {
      text,
      voice,
      config,
      outPath,
      priority: Math.max(0, Math.min(3, Number(priority) || 1)),
      shouldAbort,
      requestId,
      enqueuedAt: Date.now(),
      order: ++vieneuLibrarySeq,
      resolve,
      reject,
    };
    vieneuLibraryQueue.push(job);
    pumpVieneuLibrary();
  });
}

async function vieneuStreamOpen(text, voiceName, maxChars, outDir, onMessage, config = DEFAULT_VIENEU_CONFIG) {
  await startVieneuWorker();
  const proc = vieneuProc;
  if (!proc || !proc.stdin.writable) throw new Error("VieNeu worker chưa sẵn sàng");
  const id = vieneuNextId++;
  const cancelFile = path.join(outDir, `.cancel-${id}`);
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const entry = {
    resolve: resolveDone,
    reject: rejectDone,
    timer: null,
    onMessage,
    resetTimer: () => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (!vieneuPending.has(id)) return;
        vieneuPending.delete(id);
        rejectDone(new Error("VieNeu-TTS xử lý quá lâu"));
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 120000);
    },
  };
  vieneuPending.set(id, entry);
  entry.resetTimer();
  try {
    proc.stdin.write(
      JSON.stringify({
        id,
        mode: "stream",
        text,
        voice: voiceName,
        config,
        outDir,
        maxChars,
        cancelFile,
      }) + "\n"
    );
  } catch (err) {
    vieneuPending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    rejectDone(err);
  }
  const cancel = () => {
    // Báo worker dừng sau đoạn đang đọc; không giết tiến trình để giữ model trong RAM.
    // Trên Windows không gửi được SIGUSR1 nên worker theo dõi file huỷ trong outDir.
    if (!vieneuPending.has(id)) return;
    try {
      fsp.writeFile(cancelFile, "1").catch(() => {});
    } catch {
      /* ignore */
    }
    if (!IS_WIN) {
      try {
        proc.kill("SIGUSR1");
      } catch {
        /* ignore */
      }
    }
  };
  return { id, proc, done, cancel };
}

async function synthesizeViaVieneu(text, voiceName, rate, tmpDir, config = DEFAULT_VIENEU_CONFIG) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const wavPath = path.join(tmpDir, `vieneu-${stamp}.wav`);
  const mp3Path = path.join(tmpDir, `vieneu-${stamp}.mp3`);
  await vieneuRequest(text, voiceName, wavPath, config);
  const st = await fsp.stat(wavPath);
  if (!st.size) throw new Error("VieNeu-TTS trả về file rỗng");

  const speed = Math.max(0.5, Math.min(2, 1 + rate / 100));
  const args = ["-y", "-loglevel", "error", "-i", wavPath];
  if (Math.abs(speed - 1) > 0.005) args.push("-filter:a", `atempo=${speed.toFixed(3)}`);
  args.push("-codec:a", "libmp3lame", "-b:a", "96k", mp3Path);
  await execFileAsync("ffmpeg", args, { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
  return await fsp.readFile(mp3Path);
}

// WAV -> MP3 cho từng đoạn phát dần. Bỏ ID3/Xing để nối các đoạn thành một file MP3
// hợp lệ (đủ thời lượng, nghe liền mạch) cho nút "Tải MP3".
async function wavToStreamMp3(wavPath, mp3Path, rate) {
  const st = await fsp.stat(wavPath);
  if (!st.size) throw new Error("VieNeu-TTS trả về file rỗng");
  const speed = Math.max(0.5, Math.min(2, 1 + rate / 100));
  const args = ["-y", "-loglevel", "error", "-i", wavPath];
  if (Math.abs(speed - 1) > 0.005) args.push("-filter:a", `atempo=${speed.toFixed(3)}`);
  args.push(
    "-codec:a",
    "libmp3lame",
    "-b:a",
    "96k",
    "-id3v2_version",
    "0",
    "-write_xing",
    "0",
    "-write_id3v1",
    "0",
    mp3Path
  );
  await execFileAsync("ffmpeg", args, { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
  return await fsp.readFile(mp3Path);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function synthesizeEdgeChunk(
  text,
  voice,
  rateStr,
  outPath,
  attempts,
  timeoutMs = EDGE_TIMEOUT_MS
) {
  const textPath = outPath + ".txt";
  await fsp.writeFile(textPath, text, "utf8");
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await execFileAsync(
        EDGE_PYTHON,
        [EDGE_HELPER, voice, rateStr, textPath, outPath],
        { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env: PY_ENV }
      );
      const buf = await fsp.readFile(outPath);
      if (!buf.length) throw new Error("Edge TTS trả về file rỗng");
      return buf;
    } catch (err) {
      lastErr = err;
      const detail = String(err?.stderr || err?.message || err)
        .trim()
        .split("\n")
        .slice(-1)[0];
      console.error(`[tts] voice=${voice} attempt=${attempt}/${attempts} failed: ${detail}`);
      if (attempt < attempts) await sleep(700 * attempt);
    }
  }
  throw lastErr;
}

async function synthesizeEdgeAll(chunks, voice, rateStr, tmpDir, attempts) {
  const buffers = [];
  for (let i = 0; i < chunks.length; i++) {
    const outPath = path.join(tmpDir, `edge-${i}.mp3`);
    buffers.push(await synthesizeEdgeChunk(chunks[i], voice, rateStr, outPath, attempts));
  }
  return Buffer.concat(buffers);
}

async function synthesizeViaEdge(chunks, requestedVoice, rateStr, tmpDir) {
  // Chờ kết quả kiểm tra Edge lúc khởi động (nếu có) để khỏi đoán mò
  if (edgeProbePromise) {
    const probe = edgeProbePromise;
    edgeProbePromise = null;
    await probe;
  }
  if (Date.now() < edgeCooldownUntil) {
    throw new Error("Edge TTS đang trong thời gian tạm nghỉ");
  }
  try {
    const audio = await synthesizeEdgeAll(chunks, requestedVoice, rateStr, tmpDir, 1);
    return { audio, voice: requestedVoice, fallback: false };
  } catch (err) {
    // Một số thời điểm dịch vụ bỏ rơi 1 giọng nhưng giọng kia vẫn đọc được
    const otherVoice =
      requestedVoice === "vi-VN-HoaiMyNeural"
        ? "vi-VN-NamMinhNeural"
        : "vi-VN-HoaiMyNeural";
    console.error(`[tts] giọng ${requestedVoice} thất bại, thử ${otherVoice} một lần`);
    try {
      const audio = await synthesizeEdgeAll(chunks, otherVoice, rateStr, tmpDir, 1);
      return { audio, voice: otherVoice, fallback: true };
    } catch (err2) {
      edgeCooldownUntil = Date.now() + EDGE_COOLDOWN_MS;
      throw err2;
    }
  }
}

// Kiểm tra nhanh Edge TTS lúc khởi động: nếu mạng đang bị chặn thì bật cooldown
// ngay để lần dán ảnh đầu tiên không phải chờ vô ích.
async function probeEdge() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "imgreader-probe-"));
  try {
    await synthesizeEdgeChunk(
      "Xin chào.",
      "vi-VN-HoaiMyNeural",
      "+0%",
      path.join(tmpDir, "probe.mp3"),
      1,
      EDGE_PROBE_TIMEOUT_MS
    );
    console.log("[tts] Edge TTS sẵn sàng.");
  } catch {
    edgeCooldownUntil = Date.now() + EDGE_COOLDOWN_MS;
    console.warn("[tts] Edge TTS không khả dụng từ mạng này — dùng giọng Google dự phòng.");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function synthesizeGttsChunk(text, speed, tmpDir, tag) {
  const txtPath = path.join(tmpDir, `gtts-${tag}.txt`);
  const rawPath = path.join(tmpDir, `gtts-${tag}.mp3`);
  const outPath = path.join(tmpDir, `gtts-${tag}-speed.mp3`);
  await fsp.writeFile(txtPath, text, "utf8");
  try {
    await execFileAsync(
      GTTS_CLI,
      ["--lang", "vi", "--file", txtPath, "--output", rawPath],
      { timeout: 40000, maxBuffer: 10 * 1024 * 1024 }
    );
  } catch (err) {
    console.error("[gtts]", String(err?.stderr || err?.message || err).trim().slice(0, 500));
    throw err;
  }
  let buf = await fsp.readFile(rawPath);
  if (!buf.length) throw new Error("gTTS trả về file rỗng");

  // gTTS không có tham số tốc độ → chỉnh bằng ffmpeg atempo nếu người dùng đổi tốc độ
  if (Math.abs(speed - 1) > 0.005) {
    const factor = Math.max(0.5, Math.min(2, speed));
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        rawPath,
        "-filter:a",
        `atempo=${factor.toFixed(3)}`,
        "-codec:a",
        "libmp3lame",
        "-b:a",
        "64k",
        outPath,
      ],
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }
    );
    buf = await fsp.readFile(outPath);
  }
  return buf;
}

async function synthesizeViaGtts(chunks, rate, tmpDir) {
  const speed = 1 + rate / 100;
  const buffers = [];
  for (let i = 0; i < chunks.length; i++) {
    buffers.push(await synthesizeGttsChunk(chunks[i], speed, tmpDir, String(i)));
  }
  return Buffer.concat(buffers);
}

/* ---------- Phát dần giọng đọc (/api/tts/stream, NDJSON) ---------- */

// VieNeu chia câu theo ranh giới câu/đoạn rồi đọc từng đoạn: đoạn đầu (~100–120 ký tự)
// nên có tiếng sau vài giây, không phải chờ đọc xong cả bài. Chất lượng giọng giữ nguyên
// (cùng model fp32, cùng cách chia câu và khoảng nghỉ như engine.infer).
// 120 ký tự: đủ ngắn để có tiếng đầu sau vài giây, đồng thời các đoạn sau sinh nhanh
// hơn thời lượng phát nên không bị hụt tiếng giữa chừng. Có thể đổi bằng biến môi trường.
const VIENEU_STREAM_MAX_CHARS = Math.max(
  40,
  Math.min(256, Number(process.env.VIENEU_STREAM_MAX_CHARS) || 120)
);
const STREAM_FALLBACK_CHUNK_MAX = 320;

function createAsyncQueue() {
  const items = [];
  const waiters = [];
  let ended = false;
  let error = null;
  return {
    push(item) {
      if (ended) return;
      if (waiters.length) waiters.shift().resolve(item);
      else items.push(item);
    },
    end() {
      if (ended) return;
      ended = true;
      while (waiters.length) waiters.shift().resolve(null);
    },
    fail(err) {
      if (ended) return;
      ended = true;
      error = err;
      items.length = 0;
      while (waiters.length) waiters.shift().reject(err);
    },
    next() {
      if (items.length) return Promise.resolve(items.shift());
      if (error) return Promise.reject(error);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
  };
}

async function openVieneuSession(text, voiceName, rate, tmpDir, state, config = DEFAULT_VIENEU_CONFIG) {
  const outDir = path.join(tmpDir, "vw");
  await fsp.mkdir(outDir, { recursive: true });
  const queue = createAsyncQueue();
  await startVieneuWorker();
  const control = await vieneuStreamOpen(
    text,
    voiceName,
    VIENEU_STREAM_MAX_CHARS,
    outDir,
    (msg) => queue.push(msg),
    config,
  );
  state.control = control;
  control.done.then(
    (res) => {
      if (res?.cancelled) queue.fail(new Error("VieNeu-TTS đã dừng"));
      else queue.end();
    },
    (err) => queue.fail(err)
  );

  let firstMsg = null;
  let total = null;
  try {
    for (;;) {
      const msg = await queue.next();
      if (!msg) throw new Error("VieNeu-TTS không trả về âm thanh");
      if (msg.type === "start") {
        total = msg.total;
        continue;
      }
      if (msg.type === "chunk") {
        firstMsg = msg;
        break;
      }
    }
    if (state.clientGone) throw new Error("Kết nối đã đóng");
  } catch (err) {
    try {
      control.cancel();
    } catch {
      /* ignore */
    }
    throw err;
  }

  let first;
  try {
    first = await wavToStreamMp3(
      firstMsg.outPath,
      path.join(tmpDir, `vw-${firstMsg.index}.mp3`),
      rate
    );
  } catch (err) {
    control.cancel();
    throw err;
  }

  let ended = false;
  return {
    voice: `vieneu:${voiceName}`,
    fallback: false,
    total,
    first: { buf: first, text: firstMsg.text ?? null },
    async next() {
      if (ended) return null;
      for (;;) {
        const msg = await queue.next();
        if (!msg) {
          ended = true;
          return null;
        }
        if (msg.type === "chunk") {
          const buf = await wavToStreamMp3(
            msg.outPath,
            path.join(tmpDir, `vw-${msg.index}.mp3`),
            rate
          );
          return { buf, text: msg.text ?? null };
        }
      }
    },
    close() {
      ended = true;
      control.cancel();
    },
  };
}

async function openEdgeSession(text, requestedVoice, rateStr, tmpDir, state) {
  if (edgeProbePromise) {
    const probe = edgeProbePromise;
    edgeProbePromise = null;
    await probe;
  }
  if (Date.now() < edgeCooldownUntil) {
    throw new Error("Edge TTS đang trong thời gian tạm nghỉ");
  }
  const chunks = splitIntoChunks(text, STREAM_FALLBACK_CHUNK_MAX);
  if (!chunks.length) throw new Error("Không có chữ để đọc.");
  let index = 0;
  const outPath = () =>
    path.join(
      tmpDir,
      `edge-stream-${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${index}.mp3`
    );
  const otherVoice =
    requestedVoice === "vi-VN-HoaiMyNeural" ? "vi-VN-NamMinhNeural" : "vi-VN-HoaiMyNeural";
  let voice = requestedVoice;
  let fallback = false;
  let first;
  try {
    first = await synthesizeEdgeChunk(chunks[0], voice, rateStr, outPath(), 1);
  } catch (err) {
    if (state.clientGone) throw err;
    console.error(`[tts] giọng ${requestedVoice} thất bại, thử ${otherVoice} một lần`);
    try {
      voice = otherVoice;
      fallback = true;
      first = await synthesizeEdgeChunk(chunks[0], voice, rateStr, outPath(), 1);
    } catch (err2) {
      edgeCooldownUntil = Date.now() + EDGE_COOLDOWN_MS;
      throw err2;
    }
  }
  index = 1;
  return {
    voice,
    fallback,
    total: chunks.length,
    first: { buf: first, text: chunks[0] },
    async next() {
      if (index >= chunks.length) return null;
      const i = index++;
      const buf = await synthesizeEdgeChunk(chunks[i], voice, rateStr, outPath(), 1);
      return { buf, text: chunks[i] };
    },
    close() {},
  };
}

async function openGttsSession(text, rate, tmpDir) {
  const chunks = splitIntoChunks(text, STREAM_FALLBACK_CHUNK_MAX);
  if (!chunks.length) throw new Error("Không có chữ để đọc.");
  const speed = 1 + rate / 100;
  const first = await synthesizeGttsChunk(chunks[0], speed, tmpDir, "s0");
  let index = 1;
  return {
    voice: "gtts",
    fallback: true,
    total: chunks.length,
    first: { buf: first, text: chunks[0] },
    async next() {
      if (index >= chunks.length) return null;
      const i = index++;
      const buf = await synthesizeGttsChunk(chunks[i], speed, tmpDir, `s${i}`);
      return { buf, text: chunks[i] };
    },
    close() {},
  };
}

async function handleTtsStream(req, res) {
  const raw = await readBody(req, 1024 * 1024);
  const { text, requestedVoice, vieneuConfig, rate, rateStr } = parseTtsPayload(raw);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "imgreader-tts-"));
  const state = { clientGone: false, control: null, activeSession: null };
  let finished = false;

  const onClose = () => {
    if (finished) return;
    state.clientGone = true;
    if (state.control) {
      try {
        state.control.cancel();
      } catch {
        /* ignore */
      }
    }
  };
  res.on("close", onClose);

  const writeEvent = (obj) => {
    if (state.clientGone || res.writableEnded || res.destroyed) return;
    try {
      res.write(JSON.stringify(obj) + "\n");
    } catch {
      /* ignore */
    }
  };

  try {
    const candidates = [];
    if (requestedVoice.startsWith("vieneu:")) {
      const name = requestedVoice.slice(7);
      candidates.push({ kind: "vieneu", name, fallback: false });
      candidates.push({
        kind: "edge",
        voice: VIENEU_TO_EDGE[name] || "vi-VN-HoaiMyNeural",
        fallback: true,
      });
    } else if (EDGE_VOICES.has(requestedVoice)) {
      candidates.push({ kind: "edge", voice: requestedVoice, fallback: false });
      candidates.push({
        kind: "vieneu",
        name: EDGE_TO_VIENEU[requestedVoice] || "Mai Anh",
        fallback: true,
      });
    }
    candidates.push({ kind: "gtts", fallback: true });

    let session = null;
    let usedFallback = false;
    for (const cand of candidates) {
      if (state.clientGone) break;
      try {
        if (cand.kind === "vieneu") {
          session = await openVieneuSession(text, cand.name, rate, tmpDir, state, vieneuConfig);
        } else if (cand.kind === "edge") {
          session = await openEdgeSession(text, cand.voice, rateStr, tmpDir, state);
        } else {
          session = await openGttsSession(text, rate, tmpDir);
        }
        state.activeSession = session;
        usedFallback = cand.fallback || session.fallback;
        break;
      } catch (err) {
        if (cand.kind === "vieneu" && /Voice .+ not found\. Available:/i.test(String(err?.message || err))) {
          throw httpError(400, `Giọng ${cand.name} không có trong cấu hình VieNeu đang chọn. Hãy chọn giọng tương thích hoặc đổi sang v3 Turbo fp32.`);
        }
        console.error(`[tts] nguồn ${cand.kind} thất bại:`, shortError(err));
      }
    }

    if (state.clientGone) return;
    if (!session) {
      throw httpError(502, "Không tạo được giọng đọc. Kiểm tra kết nối mạng rồi thử lại.");
    }

    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.socket?.setNoDelay?.(true);

    writeEvent({
      type: "meta",
      voice: session.voice,
      fallback: usedFallback,
      total: session.total ?? null,
    });
    let index = 0;
    writeEvent({
      type: "chunk",
      index,
      total: session.total ?? null,
      text: session.first.text ?? null,
      audio: session.first.buf.toString("base64"),
    });
    index++;
    while (!state.clientGone) {
      const chunk = await session.next();
      if (!chunk) break;
      writeEvent({
        type: "chunk",
        index,
        total: session.total ?? null,
        text: chunk.text ?? null,
        audio: chunk.buf.toString("base64"),
      });
      index++;
    }
    if (!state.clientGone) {
      writeEvent({ type: "done", chunks: index });
      finished = true;
      res.end();
    }
  } catch (err) {
    if (!res.headersSent) {
      if (state.clientGone) return;
      throw err;
    }
    console.error("[tts] lỗi giữa luồng phát:", shortError(err));
    if (!state.clientGone) {
      writeEvent({
        type: "error",
        message: "Giọng đọc bị ngắt giữa chừng. Hãy thử lại.",
      });
      finished = true;
      res.end();
    }
  } finally {
    res.off("close", onClose);
    if (state.activeSession) {
      try {
        state.activeSession.close?.();
      } catch {
        /* ignore */
      }
    }
    const control = state.control;
    if (control) {
      await Promise.race([control.done.catch(() => {}), sleep(10000)]);
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function serveStatic(req, res, pathname) {
  if (pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  const rel = pathname === "/" ? "/index.html" : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    throw httpError(400, "Đường dẫn không hợp lệ.");
  }
  const filePath = path.resolve(PUBLIC_DIR, "." + decoded);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    throw httpError(403, "Forbidden");
  }
  let data;
  try {
    data = await fsp.readFile(filePath);
  } catch {
    throw httpError(404, "Not found");
  }
  const type = STATIC_MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  res.end(data);
}

async function readJsonBody(req, limit) {
  const raw = await readBody(req, limit);
  let data;
  try {
    data = JSON.parse(raw.toString("utf8") || "{}");
  } catch {
    throw httpError(400, "Dữ liệu gửi lên không phải JSON hợp lệ.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw httpError(400, "Dữ liệu gửi lên không hợp lệ.");
  }
  return data;
}

function decodePathPart(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw httpError(400, "Đường dẫn không hợp lệ.");
  }
}

async function probeDurationMs(filePath) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath],
    { timeout: 15000, maxBuffer: 1024 * 1024 },
  );
  const seconds = Number(String(stdout || "").trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Không đo được thời lượng audio");
  return Math.round(seconds * 1000);
}

const ttsActiveSynth = {};
const ttsActiveRequests = {};
// Hàng đợi ưu tiên chung cho mọi đoạn của trình nghe (mọi engine):
// 0 = đoạn sắp phát, 1 = lân cận, 2 = phần còn lại chương hiện tại, 3 = chương sau / chuẩn bị trước.
const ttsJobQueue = [];
let ttsJobSeq = 0;
let ttsJobRunning = false;
let ttsJobActive = null;
function ttsQueueSnapshot() {
  return {
    synth: { ...ttsActiveSynth },
    segmentQueue: ttsJobQueue.length,
    segmentActive: ttsJobActive
      ? {
          priority: ttsJobActive.priority,
          label: ttsJobActive.label,
          elapsedMs: Date.now() - ttsJobActive.startedAt,
        }
      : null,
    requests: { ...ttsActiveRequests },
    vieneuPending: vieneuPending.size,
    vieneuReady: vieneuIsReady,
    vieneuQueue: vieneuLibraryQueue.length,
    vieneuRunning: vieneuLibraryRunningJob
      ? {
          priority: vieneuLibraryRunningJob.priority,
          elapsedMs: vieneuLibraryStartedAt ? Date.now() - vieneuLibraryStartedAt : 0,
          chars: vieneuLibraryRunningJob.text.length,
        }
      : null,
  };
}

// Tổng hợp một đoạn ở đúng 1x; trình duyệt tự đổi tốc độ bằng playbackRate.
async function synthesizeLibrarySegment(spec, text, context = {}) {
  const requestStarted = Date.now();
  ttsActiveSynth[spec.engine] = (ttsActiveSynth[spec.engine] || 0) + 1;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-seg-"));
  let queueWaitMs = 0;
  let workStarted = requestStarted;
  try {
    let audioPath;
    if (spec.engine === "vieneu") {
      const wavPath = path.join(tmpDir, "v.wav");
      audioPath = path.join(tmpDir, "v.mp3");
      const job = await vieneuRequestScheduled(text, spec.voice, wavPath, {
        priority: context.priority,
        shouldAbort: context.shouldAbort,
        requestId: context.requestId,
        config: spec.config,
      });
      queueWaitMs = job.queueWaitMs;
      workStarted = job.runStarted;
      const st = await fsp.stat(wavPath);
      if (!st.size) throw new Error("VieNeu-TTS trả về file rỗng");
      await execFileAsync(
        "ffmpeg",
        ["-y", "-loglevel", "error", "-i", wavPath, "-codec:a", "libmp3lame", "-b:a", "96k",
          "-id3v2_version", "0", "-write_xing", "0", "-write_id3v1", "0", audioPath],
        { timeout: 120000, maxBuffer: 10 * 1024 * 1024 },
      );
    } else if (spec.engine === "edge") {
      if (Date.now() < edgeCooldownUntil) {
        throw new Error("Edge TTS đang tạm nghỉ sau lỗi gần đây");
      }
      audioPath = path.join(tmpDir, "e.mp3");
      try {
        await synthesizeEdgeChunk(text, spec.voice, "+0%", audioPath, 1, EDGE_TIMEOUT_MS);
      } catch (err) {
        edgeCooldownUntil = Date.now() + EDGE_COOLDOWN_MS;
        throw err;
      }
    } else if (spec.engine === "gtts") {
      workStarted = Date.now();
      const raw = await synthesizeGttsChunk(text, 1, tmpDir, "seg");
      if (!raw.length) throw new Error("gTTS trả về file rỗng");
      audioPath = path.join(tmpDir, "g.mp3");
      await fsp.writeFile(audioPath, raw);
    } else {
      throw new Error(`Engine không hỗ trợ: ${spec.engine}`);
    }
    const bytes = await fsp.readFile(audioPath);
    if (!bytes.length) throw new Error("Engine trả về file rỗng");
    const durationMs = await probeDurationMs(audioPath);
    const synthMs = Math.max(1, Date.now() - workStarted);
    timingLog("server", "synth-done", {
      engine: spec.engine,
      voice: spec.voice,
      chars: text.length,
      ms: Date.now() - requestStarted,
      queueWaitMs,
      synthMs,
      durationMs,
      queue: ttsQueueSnapshot(),
    });
    return { bytes, durationMs, synthMs, queueWaitMs };
  } finally {
    ttsActiveSynth[spec.engine] = Math.max(0, (ttsActiveSynth[spec.engine] || 1) - 1);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

const ttsPolicy = createTtsPolicy({
  cache: audioCache,
  synthesize: synthesizeLibrarySegment,
  timing: (kind, data) => timingLog("server", kind, data),
  getQueue: ttsQueueSnapshot,
});

function pumpTtsJobs() {
  if (ttsJobRunning) return;
  ttsJobRunning = true;
  (async () => {
    while (true) {
      const live = [];
      for (const job of ttsJobQueue.splice(0)) {
        if (job.shouldAbort?.()) {
          const err = new Error("Đã huỷ yêu cầu tạo audio.");
          err.status = 499;
          err.code = "aborted";
          job.reject(err);
        } else {
          live.push(job);
        }
      }
      if (!live.length) break;
      live.sort((a, b) => a.priority - b.priority || a.order - b.order);
      const job = live.shift();
      ttsJobQueue.push(...live);
      const startedAt = Date.now();
      ttsJobActive = { priority: job.priority, label: job.label, startedAt };
      timingLog("server", "segment-job-start", {
        label: job.label,
        priority: job.priority,
        queueWaitMs: startedAt - job.enqueuedAt,
        queue: ttsQueueSnapshot(),
      });
      try {
        job.resolve(await job.fn());
      } catch (err) {
        job.reject(err);
      } finally {
        ttsJobActive = null;
      }
    }
    ttsJobRunning = false;
  })();
}

function enqueueTtsJob(fn, { priority = 1, shouldAbort = null, label = "segment" } = {}) {
  const p = Math.max(0, Math.min(3, Number(priority) || 1));
  return new Promise((resolve, reject) => {
    ttsJobQueue.push({
      fn,
      priority: p,
      shouldAbort,
      label,
      enqueuedAt: Date.now(),
      order: ++ttsJobSeq,
      resolve,
      reject,
    });
    timingLog("server", "segment-job-queued", {
      label,
      priority: p,
      queue: ttsQueueSnapshot(),
    });
    pumpTtsJobs();
  });
}

function releaseListenedPins(storyId, progress) {
  const readThrough = Number(progress?.readThroughPosition || 0);
  const jobs = [];
  for (const group of audioCache.listPinGroups()) {
    if (group.storyId !== storyId) continue;
    if (Number(group.position || 0) > 0 && Number(group.position) <= readThrough) {
      jobs.push(audioCache.unpinGroup(group.id));
    }
  }
  return Promise.all(jobs);
}

const prepareJobs = new Map();
let prepareJobSeq = 0;

function startPrepareJob(storyId, story, body) {
  const running = prepareJobs.get(storyId);
  if (running?.status === "running") return { job: running, alreadyRunning: true };
  const chapters = story.chapters || [];
  if (!chapters.length) throw httpError(400, "Truyện không có chương nào để chuẩn bị.");
  const countRaw = Number(body?.count);
  const count = Number.isFinite(countRaw) ? Math.max(1, Math.min(20, Math.floor(countRaw))) : 3;
  let startIndex = chapters.findIndex((c) => c.id === body?.fromChapterId);
  if (startIndex < 0) {
    const pos = Number(story.progress?.lastChapterPosition || 1);
    startIndex = Math.max(0, Math.min(chapters.length - 1, (Number.isFinite(pos) ? Math.floor(pos) : 1) - 1));
  }
  const selected = chapters.slice(startIndex, startIndex + count);
  let voice = body?.voice || story.prefs?.voice || DEFAULT_VOICE;
  const vieneuConfig = normalizeVieneuConfig(body?.vieneuConfig);
  try {
    resolveVoiceSpec(voice);
  } catch {
    throw httpError(400, "Giọng đọc không hợp lệ.", "invalid_voice");
  }
  const job = {
    id: `prep-${Date.now().toString(36)}-${++prepareJobSeq}`,
    storyId,
    voice,
    vieneuConfig,
    status: "running",
    totalChapters: selected.length,
    completedChapters: 0,
    currentChapterId: null,
    currentChapterTitle: "",
    currentChapterPosition: 0,
    currentChapterDone: 0,
    currentChapterTotal: 0,
    totalSegments: 0,
    totalSegmentsDone: 0,
    cachedSegments: 0,
    generatedSegments: 0,
    fallbackSegments: 0,
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
  };
  prepareJobs.set(storyId, job);
  runPrepareJob(job, storyId, selected, voice, vieneuConfig).catch((err) => {
    console.error("[prepare] lỗi:", err?.message || err);
  });
  return { job, alreadyRunning: false };
}

async function runPrepareJob(job, storyId, selected, voice, vieneuConfig) {
  let requestedSpec;
  try {
    requestedSpec = resolveVoiceSpec(voice);
  } catch (err) {
    job.status = "error";
    job.error = err?.message || "Giọng đọc không hợp lệ.";
    job.finishedAt = Date.now();
    return;
  }
  if (requestedSpec.engine === "vieneu") requestedSpec.config = vieneuConfig;
  try {
    for (let ci = 0; ci < selected.length; ci++) {
      const chapter = selected[ci];
      const chapterPos = (await (async () => {
        const detail = await library.getDetail(storyId);
        const idx = detail?.chapters?.findIndex((c) => c.id === chapter.id) ?? -1;
        return idx >= 0 ? idx + 1 : 0;
      })());
      job.currentChapterId = chapter.id;
      job.currentChapterTitle = chapter.title || `Chương ${chapterPos}`;
      job.currentChapterPosition = chapterPos;
      job.currentChapterDone = 0;
      job.currentChapterTotal = 0;
      const content = await library.loadChapterContent(storyId, chapter.id);
      const segments = content.segments || [];
      job.currentChapterTotal = segments.length;
      job.totalSegments += segments.length;
      const groupKeys = [];
      for (const seg of segments) {
        groupKeys.push(audioCache.keyFor({ text: seg.text, ...requestedSpec }).key);
        if (requestedSpec.engine !== "gtts") {
          groupKeys.push(audioCache.keyFor({ text: seg.text, engine: "gtts", voice: "gtts" }).key);
        }
      }
      const groupId = `prep|${storyId}|${chapter.id}`;
      await audioCache.pinGroup(groupId, groupKeys, {
        storyId,
        chapterId: chapter.id,
        position: chapterPos,
        title: job.currentChapterTitle,
      });
      for (let si = 0; si < segments.length; si++) {
        const seg = segments[si];
        const result = await enqueueTtsJob(
          () =>
            ttsPolicy({
              text: seg.text,
              requestedVoice: voice,
              vieneuConfig,
              shouldAbort: () => false,
              requestId: `${job.id}-${ci}-${si}`,
              priority: 3,
            }),
          { priority: 3, shouldAbort: () => false, label: "prepare" },
        );
        job.currentChapterDone++;
        job.totalSegmentsDone++;
        if (result.cached) job.cachedSegments++;
        else job.generatedSegments++;
        if (result.fallback) job.fallbackSegments++;
      }
      job.completedChapters = ci + 1;
    }
    job.status = "done";
    job.finishedAt = Date.now();
  } catch (err) {
    job.status = "error";
    job.error = err?.message || String(err);
    job.finishedAt = Date.now();
  }
}

// Đoạn vừa giao cho trình phát (đang phát hoặc đã tải trước) được giữ khỏi LRU
// ít nhất 15 phút kể từ lần dùng gần nhất.
const CACHE_PIN_MS = 60 * 60 * 1000;
const cachePinTimers = new Map();
function pinCacheKey(key) {
  if (!key) return;
  audioCache.pin(key);
  const old = cachePinTimers.get(key);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    cachePinTimers.delete(key);
    audioCache.unpin(key);
  }, CACHE_PIN_MS);
  timer.unref?.();
  cachePinTimers.set(key, timer);
}

async function handleLibraryApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/library/stories") {
    sendJson(res, 200, { stories: await library.list() });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/library/timing") {
    const body = await readJsonBody(req, 16 * 1024);
    const kind = typeof body.kind === "string" ? body.kind.slice(0, 60) : "event";
    timingLog("client", kind, body.data && typeof body.data === "object" ? body.data : {});
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/library/tts/segment") {
    let aborted = false;
    res.on("close", () => {
      if (!res.writableEnded) aborted = true;
    });
    const body = await readJsonBody(req, 64 * 1024);
    const requestId = typeof body.requestId === "string" ? body.requestId.slice(0, 80) : null;
    const requestedVoice = body.voice;
    const priority = Number.isFinite(Number(body.priority))
      ? Math.max(0, Math.min(3, Number(body.priority)))
      : 1;
    ttsActiveRequests[requestedVoice] = (ttsActiveRequests[requestedVoice] || 0) + 1;
    timingLog("server", "tts-request", {
      requestId,
      requestedVoice,
      priority,
      chars: String(body.text || "").length,
      queue: ttsQueueSnapshot(),
    });
    const requestStarted = Date.now();
    let result;
    try {
      result = await enqueueTtsJob(
        () =>
          ttsPolicy({
            text: body.text,
            requestedVoice,
            vieneuConfig: body.vieneuConfig,
            shouldAbort: () => aborted,
            requestId,
            priority,
          }),
        { priority, shouldAbort: () => aborted, label: "play" },
      );
    } finally {
      ttsActiveRequests[requestedVoice] = Math.max(0, (ttsActiveRequests[requestedVoice] || 1) - 1);
    }
    timingLog("server", "tts-request-done", {
      requestId,
      requestedVoice,
      ms: Date.now() - requestStarted,
      aborted,
      queue: ttsQueueSnapshot(),
    });
    if (aborted) return;
    pinCacheKey(result.key);
    sendJson(res, 200, {
      audio: result.bytes.toString("base64"),
      engine: result.engine,
      voice: result.voice,
      engineLabel: voiceLabel(result.engine, result.voice),
      requestedVoice: result.requestedVoice,
      durationMs: result.durationMs,
      cached: result.cached,
      synthMs: result.synthMs,
      queueWaitMs: result.queueWaitMs || 0,
      queue: ttsQueueSnapshot(),
      fallback: result.fallback,
      retried: result.retried,
      fallbackReason: result.fallbackReason,
    });
    return;
  }
  const chapterMatch = /^\/api\/library\/stories\/([^/]+)\/chapters\/([^/]+)\/content$/.exec(url.pathname);
  if (req.method === "GET" && chapterMatch) {
    const storyId = decodePathPart(chapterMatch[1]);
    const chapterId = decodePathPart(chapterMatch[2]);
    const content = await library.loadChapterContent(storyId, chapterId);
    sendJson(res, 200, content);
    return;
  }
  const progressMatch = /^\/api\/library\/stories\/([^/]+)\/progress$/.exec(url.pathname);
  if (progressMatch) {
    const storyId = decodePathPart(progressMatch[1]);
    if (req.method === "GET") {
      sendJson(res, 200, await library.getProgress(storyId));
      return;
    }
    if (req.method === "PUT") {
      if (!/^application\/json(?:;|$)/i.test(String(req.headers["content-type"] || ""))) {
        throw httpError(415, "Nội dung gửi lên phải là JSON.");
      }
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      const result = await library.updateProgress(storyId, body.rev, body.progress);
      if (result.conflict) {
        sendJson(res, 409, {
          error: "Tiến trình đã được cập nhật ở tab khác. Tab này không ghi đè.",
          code: "progress_conflict",
          rev: result.rev,
          progress: result.progress,
        });
        return;
      }
      await releaseListenedPins(storyId, result.progress);
      sendJson(res, 200, result);
      return;
    }
    throw httpError(405, "Method not allowed");
  }
  const prefsMatch = /^\/api\/library\/stories\/([^/]+)\/prefs$/.exec(url.pathname);
  if (prefsMatch) {
    const storyId = decodePathPart(prefsMatch[1]);
    if (req.method === "PUT") {
      if (!/^application\/json(?:;|$)/i.test(String(req.headers["content-type"] || ""))) {
        throw httpError(415, "Nội dung gửi lên phải là JSON.");
      }
      const body = await readJsonBody(req, 4 * 1024);
      sendJson(res, 200, await library.updatePrefs(storyId, body));
      return;
    }
    throw httpError(405, "Method not allowed");
  }
  const prepareMatch = /^\/api\/library\/stories\/([^/]+)\/prepare$/.exec(url.pathname);
  if (prepareMatch) {
    const storyId = decodePathPart(prepareMatch[1]);
    if (req.method === "GET") {
      sendJson(res, 200, { job: prepareJobs.get(storyId) || null });
      return;
    }
    if (req.method === "POST") {
      if (!/^application\/json(?:;|$)/i.test(String(req.headers["content-type"] || ""))) {
        throw httpError(415, "Nội dung gửi lên phải là JSON.");
      }
      const body = await readJsonBody(req, 16 * 1024);
      const story = await library.getDetail(storyId);
      if (!story) throw httpError(404, "Không tìm thấy truyện trong thư viện.");
      const started = startPrepareJob(storyId, story, body);
      sendJson(res, started.alreadyRunning ? 200 : 202, started);
      return;
    }
    throw httpError(405, "Method not allowed");
  }
  const refreshMatch = /^\/api\/library\/stories\/([^/]+)\/refresh$/.exec(url.pathname);
  if (refreshMatch) {
    const storyId = decodePathPart(refreshMatch[1]);
    if (req.method === "POST") {
      sendJson(res, 200, await library.refreshStory(storyId));
      return;
    }
    throw httpError(405, "Method not allowed");
  }
  const coverMatch = /^\/api\/library\/stories\/([^/]+)\/cover$/.exec(url.pathname);
  if (req.method === "GET" && coverMatch) {
    const storyId = decodePathPart(coverMatch[1]);
    const cover = await library.getCover(storyId);
    if (!cover) throw httpError(404, "Không tìm thấy ảnh bìa.");
    res.writeHead(200, {
      "Content-Type": cover.contentType,
      "Content-Length": cover.bytes.length,
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(cover.bytes);
    return;
  }
  const detailMatch = /^\/api\/library\/stories\/([^/]+)$/.exec(url.pathname);
  if (req.method === "GET" && detailMatch) {
    const storyId = decodePathPart(detailMatch[1]);
    const story = await library.getDetail(storyId);
    if (!story) throw httpError(404, "Không tìm thấy truyện trong thư viện.");
    sendJson(res, 200, { story });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/library/import") {
    if (!/^application\/json(?:;|$)/i.test(String(req.headers["content-type"] || ""))) {
      throw httpError(415, "Nội dung gửi lên phải là JSON.");
    }
    const body = await readJsonBody(req, 16 * 1024);
    const prepared = library.prepareStoryUrl(body.url);
    const existing = await library.getDetail(prepared.storyId);
    if (existing) {
      sendJson(res, 200, { existed: true, story: existing });
      return;
    }
    const result = await library.importPrepared(prepared);
    sendJson(res, result.existed ? 200 : 201, result);
    return;
  }
  if (/^\/api\/library\/stories\/[^/]+\/cover$/.test(url.pathname) || detailMatch || url.pathname === "/api/library/import" || url.pathname === "/api/library/stories") {
    throw httpError(405, "Method not allowed");
  }
  throw httpError(404, "Không tìm thấy API thư viện.");
}

async function handleSettingsApi(req, res, url) {
  if (url.pathname !== "/api/settings") return false;
  if (req.method === "GET") {
    let config = DEFAULT_VIENEU_CONFIG;
    try {
      const saved = JSON.parse(await fsp.readFile(SETTINGS_FILE, "utf8"));
      config = normalizeVieneuConfig(saved?.vieneuConfig);
    } catch (err) {
      if (err?.code !== "ENOENT") console.warn("[settings] Không đọc được cài đặt, dùng mặc định.");
    }
    sendJson(res, 200, { vieneuConfig: config });
    return true;
  }
  if (req.method === "POST") {
    const body = await readJsonBody(req, 8 * 1024);
    const config = body?.vieneuConfig;
    if (!["fp32", "int8", "nano"].includes(config)) throw httpError(400, "Cấu hình VieNeu không hợp lệ.");
    await fsp.mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
    const temp = `${SETTINGS_FILE}.${process.pid}.tmp`;
    await fsp.writeFile(temp, JSON.stringify({ vieneuConfig: config }, null, 2));
    await fsp.rename(temp, SETTINGS_FILE);
    sendJson(res, 200, { vieneuConfig: config });
    return true;
  }
  throw httpError(405, "Method not allowed");
}

function normalizeSpotifyUri(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (SPOTIFY_URI_RE.test(raw) || SPOTIFY_SEARCH_RE.test(raw)) return raw;
  try {
    const u = new URL(raw);
    if (u.hostname === "open.spotify.com") {
      const parts = u.pathname.split("/").filter(Boolean);
      const offset = parts[0]?.startsWith("intl-") ? 1 : 0;
      const type = parts[offset];
      const id = parts[offset + 1];
      if (["track", "album", "playlist", "artist", "episode", "show"].includes(type) && /^[A-Za-z0-9]+$/.test(id || "")) {
        return `spotify:${type}:${id}`;
      }
      if (type === "search" && id) {
        return `spotify:search:${decodeURIComponent(id).slice(0, 200)}`;
      }
    }
  } catch { /* not a URL */ }
  return "";
}

async function readSpotifyConfig() {
  try {
    const raw = await fsp.readFile(SPOTIFY_CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const clientId = String(parsed?.clientId || "").trim();
    const clientSecret = String(parsed?.clientSecret || "").trim();
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret };
  } catch {
    return null;
  }
}

async function getSpotifyAccessToken(creds) {
  const now = Date.now();
  if (
    spotifyTokenCache.token &&
    spotifyTokenCache.clientId === creds.clientId &&
    spotifyTokenCache.expiresAt > now + 30_000
  ) {
    return spotifyTokenCache.token;
  }
  const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
  const resp = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basic}`,
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(8000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw httpError(resp.status === 400 || resp.status === 401 ? 401 : 502, data.error_description || "Client ID hoặc Client Secret không hợp lệ.");
  }
  spotifyTokenCache = {
    token: data.access_token,
    expiresAt: now + (Number(data.expires_in) || 3600) * 1000,
    clientId: creds.clientId,
  };
  return data.access_token;
}

async function handleSpotifyApi(req, res, url) {
  if (url.pathname.startsWith("/api/music/spicetify/")) {
    res.setHeader("Access-Control-Allow-Origin", SPICETIFY_ORIGINS.includes(req.headers.origin) ? req.headers.origin : "https://open.spotify.com");
    res.setHeader("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      res.writeHead(204);
      res.end();
      return true;
    }
    if (req.method === "GET" && url.pathname === "/api/music/spicetify/next") {
      spicetifyBridge.lastSeen = Date.now();
      sendJson(res, 200, { job: spicetifyBridge.jobs.shift() || null });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/music/spicetify/result") {
      const body = await readJsonBody(req, 128 * 1024);
      const id = String(body?.id || "");
      const pending = spicetifyBridge.requests.get(id);
      if (pending) {
        spicetifyBridge.requests.delete(id);
        pending.resolve(body);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/api/music/spicetify/status") {
      sendJson(res, 200, { connected: Date.now() - spicetifyBridge.lastSeen < 5000 });
      return true;
    }
    throw httpError(404, "Không tìm thấy API Spicetify.");
  }

  if (url.pathname === "/api/music/spotify/config") {
    if (req.method === "GET") {
      const creds = await readSpotifyConfig();
      sendJson(res, 200, {
        configured: Boolean(creds),
        clientIdPreview: creds ? `${creds.clientId.slice(0, 6)}…${creds.clientId.slice(-4)}` : "",
      });
      return true;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req, 8 * 1024);
      if (body?.clear) {
        await fsp.rm(SPOTIFY_CONFIG_FILE, { force: true });
        spotifyTokenCache = { token: "", expiresAt: 0, clientId: "" };
        sendJson(res, 200, { ok: true, configured: false, clientIdPreview: "" });
        return true;
      }
      const clientId = String(body?.clientId || "").trim();
      const clientSecret = String(body?.clientSecret || "").trim();
      if (!clientId || !clientSecret) {
        throw httpError(400, "Vui lòng nhập đủ Client ID và Client Secret.");
      }
      if (!/^[A-Za-z0-9]{16,128}$/.test(clientId) || !/^[A-Za-z0-9]{16,128}$/.test(clientSecret)) {
        throw httpError(400, "Client ID hoặc Client Secret không đúng định dạng.");
      }
      await getSpotifyAccessToken({ clientId, clientSecret });
      await fsp.mkdir(path.dirname(SPOTIFY_CONFIG_FILE), { recursive: true });
      await fsp.writeFile(SPOTIFY_CONFIG_FILE, JSON.stringify({ clientId, clientSecret }, null, 2), { mode: 0o600 });
      sendJson(res, 200, {
        ok: true,
        configured: true,
        clientIdPreview: `${clientId.slice(0, 6)}…${clientId.slice(-4)}`,
      });
      return true;
    }
    throw httpError(405, "Method not allowed");
  }

  if (url.pathname === "/api/music/spotify/search" && req.method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    if (!q) {
      sendJson(res, 200, { tracks: [] });
      return true;
    }
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get("limit")) || 10));
    if (Date.now() - spicetifyBridge.lastSeen >= 5000) {
      throw httpError(503, "Chưa kết nối extension Spicetify. Hãy mở Spotify và tải lại ứng dụng.");
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let timer;
    const result = await new Promise((resolve) => {
      timer = setTimeout(() => {
        spicetifyBridge.requests.delete(id);
        resolve(null);
      }, 15_000);
      spicetifyBridge.requests.set(id, { resolve });
      spicetifyBridge.jobs.push({ id, type: "search", query: q, limit });
    });
    clearTimeout(timer);
    if (!result) throw httpError(504, "Spotify chưa trả kết quả tìm kiếm. Hãy thử lại.");
    if (result.error) throw httpError(502, String(result.error).slice(0, 300));
    sendJson(res, 200, { tracks: Array.isArray(result.tracks) ? result.tracks.slice(0, limit) : [] });
    return true;
  }

  return false;
}

async function handleMprisApi(req, res, url) {
  if (url.pathname !== "/api/music/mpris") return false;
  if (IS_WIN) {
    sendJson(res, 200, { available: false, players: [], error: "MPRIS chỉ hỗ trợ Linux." });
    return true;
  }
  if (req.method === "GET") {
    try {
      const { stdout } = await execFileAsync("python3", [MPRIS_SCRIPT, "status"], {
        env: PY_ENV,
        timeout: 3000,
        maxBuffer: 1024 * 1024,
      });
      const data = JSON.parse(stdout || "{}");
      sendJson(res, 200, {
        available: Boolean(data.available),
        players: Array.isArray(data.players) ? data.players : [],
        ...(data.error ? { error: data.error } : {}),
      });
    } catch (err) {
      sendJson(res, 200, {
        available: false,
        players: [],
        error: err?.message || "Không đọc được D-Bus / MPRIS.",
      });
    }
    return true;
  }
  if (req.method === "POST") {
    const body = await readJsonBody(req, 16 * 1024);
    const busName = String(body?.busName || "");
    const action = String(body?.action || "");
    if (!MPRIS_BUS_RE.test(busName)) throw httpError(400, "Tên trình phát không hợp lệ.");
    if (!MPRIS_ACTIONS.has(action)) throw httpError(400, "Lệnh điều khiển không hợp lệ.");
    const args = [MPRIS_SCRIPT, "control", busName, action];
    if (action === "seek" || action === "volume") {
      const num = Number(body?.value);
      if (!Number.isFinite(num)) throw httpError(400, "Giá trị không hợp lệ.");
      args.push(String(action === "volume" ? Math.max(0, Math.min(1, num)) : Math.max(0, num)));
    } else if (action === "loop") {
      const loopVal = String(body?.value || "");
      if (!["None", "Playlist", "Track"].includes(loopVal)) throw httpError(400, "Chế độ lặp không hợp lệ.");
      args.push(loopVal);
    } else if (action === "open") {
      const uri = normalizeSpotifyUri(body?.value);
      if (!uri) throw httpError(400, "Link hoặc URI Spotify không hợp lệ.");
      args.push(uri);
    }
    try {
      const { stdout } = await execFileAsync("python3", args, {
        env: PY_ENV,
        timeout: 3000,
        maxBuffer: 1024 * 1024,
      });
      const data = JSON.parse(stdout || "{}");
      sendJson(res, data.ok === false ? 500 : 200, data);
    } catch (err) {
      const rawOut = err?.stdout || "";
      let parsed = null;
      try { parsed = JSON.parse(rawOut); } catch { /* ignore */ }
      throw httpError(502, parsed?.error || "Không điều khiển được ứng dụng nhạc.");
    }
    return true;
  }
  throw httpError(405, "Method not allowed");
}

function musicTrackTitle(name, ext) {
  return path.basename(name, ext).replace(/\s*\[[A-Za-z0-9_-]{11}\]$/, "");
}

function musicTrackEntry(name, st) {
  const ext = path.extname(name).toLowerCase();
  return {
    name,
    title: musicTrackTitle(name, ext),
    type: MUSIC_TYPES[ext],
    size: st.size,
    url: `/api/music/${encodeURIComponent(name)}`,
  };
}

async function findYoutubeDownload(id) {
  const entries = await fsp.readdir(MUSIC_DIR, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!MUSIC_TYPES[ext] || !entry.name.endsWith(` [${id}]${ext}`)) continue;
    const st = await fsp.stat(path.join(MUSIC_DIR, entry.name)).catch(() => null);
    if (st?.isFile()) return musicTrackEntry(entry.name, st);
  }
  return null;
}

async function runYtDlp(args, timeoutMs, failMessage) {
  try {
    const { stdout } = await execFileAsync(YTDLP_BIN, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: "1" },
    });
    return stdout;
  } catch (err) {
    console.warn("[music] yt-dlp lỗi:", String(err?.stderr || err?.message || err).slice(-400));
    if (err?.code === "ENOENT") {
      throw httpError(503, "Chưa cài yt-dlp trên máy này. Cài bằng: pipx install yt-dlp (hoặc brew install yt-dlp).");
    }
    if (err?.killed || err?.signal === "SIGTERM") {
      throw httpError(504, "YouTube phản hồi quá lâu. Thử lại sau ít giây.");
    }
    throw httpError(502, failMessage);
  }
}

async function handleMusicApi(req, res, url) {
  if (url.pathname === "/api/music/youtube/search" && req.method === "GET") {
    const q = String(url.searchParams.get("q") || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!q) {
      sendJson(res, 200, { tracks: [] });
      return true;
    }
    const limit = Math.max(1, Math.min(15, Number(url.searchParams.get("limit")) || 10));
    const stdout = await runYtDlp(
      ["--no-warnings", "--flat-playlist", "--dump-single-json", `ytsearch${limit}:${q}`],
      25_000,
      "Không tìm được bài hát trên YouTube. Thử lại sau.",
    );
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw httpError(502, "Không đọc được kết quả tìm kiếm YouTube.");
    }
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const tracks = entries
      .filter((entry) => entry && typeof entry.id === "string" && YOUTUBE_ID_RE.test(entry.id))
      .slice(0, limit)
      .map((entry) => ({
        id: entry.id,
        title: String(entry.title || "Không có tên").slice(0, 200),
        channel: String(entry.channel || entry.uploader || "").slice(0, 120),
        durationSec: Number.isFinite(entry.duration) ? entry.duration : null,
        thumb: `https://i.ytimg.com/vi/${entry.id}/mqdefault.jpg`,
      }));
    sendJson(res, 200, { tracks });
    return true;
  }

  if (url.pathname === "/api/music/youtube/download" && req.method === "POST") {
    const body = await readJsonBody(req, 4 * 1024);
    const id = String(body?.id || "");
    if (!YOUTUBE_ID_RE.test(id)) throw httpError(400, "Video YouTube không hợp lệ.");
    await fsp.mkdir(MUSIC_DIR, { recursive: true });
    const cached = await findYoutubeDownload(id);
    if (cached) {
      sendJson(res, 200, { track: cached, cached: true });
      return true;
    }
    if (youtubeDownloadBusy) throw httpError(429, "Đang tải một bài khác, thử lại sau ít giây.");
    youtubeDownloadBusy = true;
    try {
      await runYtDlp(
        [
          "--no-warnings",
          "--no-playlist",
          "-f", "bestaudio[ext=m4a]/bestaudio",
          "-x", "--audio-format", "m4a", "--audio-quality", "0",
          "--output", path.join(MUSIC_DIR, `%(title).120B [${id}].%(ext)s`),
          "--", `https://www.youtube.com/watch?v=${id}`,
        ],
        180_000,
        "Không tải được bài này từ YouTube. Thử bài khác hoặc kiểm tra kết nối mạng.",
      );
      const track = await findYoutubeDownload(id);
      if (!track) throw httpError(502, "yt-dlp đã chạy nhưng không tìm thấy tệp nhạc vừa tải.");
      sendJson(res, 200, { track });
    } finally {
      youtubeDownloadBusy = false;
    }
    return true;
  }

  if (url.pathname === "/api/music" && req.method === "GET") {
    await fsp.mkdir(MUSIC_DIR, { recursive: true });
    const entries = await fsp.readdir(MUSIC_DIR, { withFileTypes: true });
    const tracks = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!MUSIC_TYPES[ext]) continue;
      const st = await fsp.stat(path.join(MUSIC_DIR, entry.name)).catch(() => null);
      if (!st?.isFile()) continue;
      tracks.push(musicTrackEntry(entry.name, st));
    }
    tracks.sort((a, b) => a.title.localeCompare(b.title, "vi"));
    sendJson(res, 200, { tracks, musicDir: MUSIC_DIR });
    return true;
  }
  if (!url.pathname.startsWith("/api/music/") || req.method !== "GET") return false;
  let name;
  try {
    name = decodeURIComponent(url.pathname.slice("/api/music/".length));
  } catch {
    throw httpError(400, "Tên tệp nhạc không hợp lệ.");
  }
  if (!name || name !== path.basename(name) || name.includes("\\") || name.includes("\0")) {
    throw httpError(400, "Tên tệp nhạc không hợp lệ.");
  }
  const ext = path.extname(name).toLowerCase();
  const type = MUSIC_TYPES[ext];
  if (!type) throw httpError(415, "Định dạng nhạc không được hỗ trợ.");
  const target = path.join(MUSIC_DIR, name);
  const st = await fsp.lstat(target).catch(() => null);
  if (!st?.isFile()) throw httpError(404, "Không tìm thấy bài nhạc.");
  const total = st.size;
  const range = req.headers.range;
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return true;
    }
    if (!match[1]) {
      const suffix = Number(match[2]);
      start = Math.max(0, total - suffix);
    } else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    }
    if (start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return true;
    }
    status = 206;
  }
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${total}` } : {}),
  });
  fs.createReadStream(target, { start, end }).pipe(res);
  return true;
}

async function handleRequest(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const isSpicetifyBridge = url.pathname.startsWith("/api/music/spicetify/");
  guardLocalRequest(req, isSpicetifyBridge ? SPICETIFY_ORIGINS : []);
  if (url.pathname === "/api/sync/snapshot") {
    const requiredToken = process.env.VOXLENS_SYNC_TOKEN || "";
    if (!isSyncTokenValid(requiredToken, req.headers["x-voxlens-sync-token"])) {
      sendJson(res, 401, { error: "Mã đồng bộ không hợp lệ." });
      return;
    }
    if (req.method === "GET") {
      const { revision, updatedAt, data } = await syncStore.getSnapshot();
      sendJson(res, 200, { revision, updatedAt, data });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req, 1024 * 1024);
      if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
        sendJson(res, 400, { error: "Dữ liệu đồng bộ không hợp lệ." });
        return;
      }
      const { revision, updatedAt, data } = await syncStore.merge(body.data);
      sendJson(res, 200, { revision, updatedAt, data });
      return;
    }
    sendJson(res, 405, { error: "Phương thức không được hỗ trợ." });
    return;
  }
  if (await handleSettingsApi(req, res, url)) return;
  if (await handleSpotifyApi(req, res, url)) return;
  if (await handleMprisApi(req, res, url)) return;
  if (await handleMusicApi(req, res, url)) return;
  if (url.pathname.startsWith("/api/library")) {
    await handleLibraryApi(req, res, url);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/ocr") {
    await handleOcr(req, res);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/tts") {
    await handleTts(req, res);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/tts/stream") {
    await handleTtsStream(req, res);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/health") {
    let vietocrReady = false;
    try {
      await fsp.access(VIETOCR_WEIGHTS);
      await fsp.access(VIETOCR_PYTHON);
      vietocrReady = true;
    } catch {}
    sendJson(res, 200, {
      ok: true,
      voices: [
        ...[...VIENEU_VOICES].map((v) => `vieneu:${v}`),
        ...EDGE_VOICES,
      ],
      defaultVoice: DEFAULT_VOICE,
      vieneuReady: vieneuIsReady,
      ocrWorkerReady: ocrIsReady,
      ocrEngine: vietocrReady ? "vietocr" : "tesseract",
      vietocrReady,
    });
    return;
  }
  if (req.method === "GET") {
    await serveStatic(req, res, url.pathname);
    return;
  }
  throw httpError(405, "Method not allowed");
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status = err?.status || 500;
    const message = status < 500 ? err.message : err?.message || "Có lỗi xảy ra.";
    if (status >= 500) console.error("[server]", err);
    sendJson(res, status, { error: message, ...(err?.code ? { code: err.code } : {}) });
  });
});

rotateTimingLog();
server.listen(PORT, HOST, () => {
  console.log(`Đọc ảnh thành tiếng đang chạy tại http://${HOST}:${PORT}`);
  if (HOST === "0.0.0.0" || HOST === "::") {
    const lanAddresses = [...new Set(
      Object.values(os.networkInterfaces())
        .flatMap((entries) => entries || [])
        .filter((entry) => !entry.internal && entry.family === "IPv4")
        .map((entry) => entry.address),
    )];
    for (const address of lanAddresses) console.log(`Mở trên mạng LAN: http://${address}:${PORT}`);
  }
  // Nạp sẵn giọng cục bộ và model OCR để lần dán ảnh đầu tiên không phải chờ khởi động model
  startVieneuWorker().catch((err) => {
    console.error("[tts] Không khởi động được VieNeu-TTS:", err?.message || err);
  });
  startOcrWorker().catch((err) => {
    console.error("[ocr] Không khởi động được OCR worker:", err?.message || err);
  });
  edgeProbePromise = probeEdge();
});

function shutdown() {
  vieneuShuttingDown = true;
  ocrShuttingDown = true;
  if (vieneuProc) {
    try {
      vieneuProc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  if (ocrProc) {
    try {
      ocrProc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
