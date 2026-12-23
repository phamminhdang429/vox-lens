import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const TESSDATA_DIR = path.join(__dirname, "tessdata");
const EDGE_PYTHON = process.env.EDGE_PYTHON || path.join(__dirname, ".venv", "bin", "python");
const EDGE_HELPER = path.join(__dirname, "edge_synth.py");
const PYTHON3_BIN = process.env.PYTHON3_BIN || "python3";
const OCR_PREPROCESS = path.join(__dirname, "ocr_preprocess.py");
const VIETOCR_PYTHON =
  process.env.VIETOCR_PYTHON || path.join(__dirname, ".venv-vietocr", "bin", "python");
const VIETOCR_SCRIPT = path.join(__dirname, "ocr_vietocr.py");
const VIETOCR_WEIGHTS =
  process.env.VIETOCR_WEIGHTS || path.join(__dirname, "models", "vietocr", "vgg_transformer.pth");
const PREPROCESS_PYTHON = process.env.PREPROCESS_PYTHON || VIETOCR_PYTHON;
const VIENEU_PYTHON =
  process.env.VIENEU_PYTHON || path.join(__dirname, ".venv-vieneu", "bin", "python");
const VIENEU_WORKER = path.join(__dirname, "vieneu_worker.py");
const GTTS_CLI =
  process.env.GTTS_CLI || path.join(os.homedir(), ".local", "bin", "gtts-cli");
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

async function runVietOcr(imgPath) {
  try {
    await fsp.access(VIETOCR_WEIGHTS);
    await fsp.access(VIETOCR_PYTHON);
  } catch {
    return null; // chưa cài VietOCR -> dùng Tesseract dự phòng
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

    // Tiền xử lý: đảo nền tối, tăng tương phản, phóng to ảnh nhỏ (chữ nhỏ/mờ đọc tốt hơn)
    let ocrPath = imgPath;
    const preprocess = async (py) =>
      execFileAsync(py, [OCR_PREPROCESS, imgPath, prepPath], {
        timeout: 45000,
        maxBuffer: 10 * 1024 * 1024,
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

    // Chính: RapidOCR (phát hiện dòng) + VietOCR vgg_transformer (nhận dạng dấu tiếng Việt).
    let text = await runVietOcr(ocrPath);
    let engine = "vietocr";
    if (!text) {
      // Dự phòng: Tesseract tiếng Việt (chạy được cả khi chưa tải model VietOCR).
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

async function handleTts(req, res) {
  const raw = await readBody(req, 1024 * 1024);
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

  const chunks = splitIntoChunks(text);
  if (!chunks.length) throw httpError(400, "Không có chữ để đọc.");

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "imgreader-tts-"));
  const shortErr = (err) =>
    String(err?.stderr || err?.message || err).trim().split("\n").slice(-1)[0].slice(0, 300);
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
      "X-Voice-Used": usedVoice,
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
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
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
        { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }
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

async function synthesizeViaGtts(chunks, rate, tmpDir) {
  const speed = 1 + rate / 100;
  const buffers = [];
  for (let i = 0; i < chunks.length; i++) {
    const txtPath = path.join(tmpDir, `gtts-${i}.txt`);
    const rawPath = path.join(tmpDir, `gtts-${i}.mp3`);
    const outPath = path.join(tmpDir, `gtts-${i}-speed.mp3`);
    await fsp.writeFile(txtPath, chunks[i], "utf8");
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
    buffers.push(buf);
  }
  return Buffer.concat(buffers);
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
  // Nạp sẵn giọng cục bộ để lần dán ảnh đầu tiên không phải chờ khởi động model
  startVieneuWorker().catch((err) => {
    console.error("[tts] Không khởi động được VieNeu-TTS:", err?.message || err);
  });
  edgeProbePromise = probeEdge();
});

function shutdown() {
  vieneuShuttingDown = true;
  if (vieneuProc) {
    try {
      vieneuProc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
