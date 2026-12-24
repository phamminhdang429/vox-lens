import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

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
const VIENEU_VOICES = new Set(["Mai Anh", "Thùy Dung", "Hải Đăng"]);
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
  let rate = Number(payload?.rate);
  if (!Number.isFinite(rate)) rate = 0;
  rate = Math.max(-50, Math.min(100, Math.round(rate)));
  const rateStr = `${rate >= 0 ? "+" : ""}${rate}%`;
  return { text, requestedVoice, rate, rateStr };
}

const shortError = (err) =>
  String(err?.stderr || err?.message || err).trim().split("\n").slice(-1)[0].slice(0, 300);

async function handleTts(req, res) {
  const raw = await readBody(req, 1024 * 1024);
  const { text, requestedVoice, rate, rateStr } = parseTtsPayload(raw);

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
        audio = await synthesizeViaVieneu(text, name, rate, tmpDir);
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
      env: PY_ENV,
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

async function vieneuRequest(text, voice, outPath) {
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
      proc.stdin.write(JSON.stringify({ id, text, voice, outPath }) + "\n");
    } catch (err) {
      vieneuPending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function vieneuStreamOpen(text, voiceName, maxChars, outDir, onMessage) {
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

async function synthesizeViaVieneu(text, voiceName, rate, tmpDir) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const wavPath = path.join(tmpDir, `vieneu-${stamp}.wav`);
  const mp3Path = path.join(tmpDir, `vieneu-${stamp}.mp3`);
  await vieneuRequest(text, voiceName, wavPath);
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

async function openVieneuSession(text, voiceName, rate, tmpDir, state) {
  const outDir = path.join(tmpDir, "vw");
  await fsp.mkdir(outDir, { recursive: true });
  const queue = createAsyncQueue();
  await startVieneuWorker();
  const control = await vieneuStreamOpen(
    text,
    voiceName,
    VIENEU_STREAM_MAX_CHARS,
    outDir,
    (msg) => queue.push(msg)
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
  const { text, requestedVoice, rate, rateStr } = parseTtsPayload(raw);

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
          session = await openVieneuSession(text, cand.name, rate, tmpDir, state);
        } else if (cand.kind === "edge") {
          session = await openEdgeSession(text, cand.voice, rateStr, tmpDir, state);
        } else {
          session = await openGttsSession(text, rate, tmpDir);
        }
        state.activeSession = session;
        usedFallback = cand.fallback || session.fallback;
        break;
      } catch (err) {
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

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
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
    sendJson(res, status, { error: message });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Đọc ảnh thành tiếng đang chạy tại http://${HOST}:${PORT}`);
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
