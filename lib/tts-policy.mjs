import { AppError } from "./errors.mjs";

export const VIENEU_VOICE_NAMES = [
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
];
export const EDGE_VOICE_NAMES = ["vi-VN-HoaiMyNeural", "vi-VN-NamMinhNeural"];
export const VIENEU_CONFIGS = ["fp32", "int8", "nano"];
export const DEFAULT_VIENEU_CONFIG = "nano";

export function normalizeVieneuConfig(value) {
  return VIENEU_CONFIGS.includes(value) ? value : DEFAULT_VIENEU_CONFIG;
}

export function resolveVoiceSpec(raw) {
  if (typeof raw === "string") {
    if (raw === "gtts") return { engine: "gtts", voice: "gtts" };
    if (raw.startsWith("vieneu:") && VIENEU_VOICE_NAMES.includes(raw.slice(7))) {
      return { engine: "vieneu", voice: raw.slice(7) };
    }
    if (EDGE_VOICE_NAMES.includes(raw)) return { engine: "edge", voice: raw };
  }
  throw new AppError(400, "Giọng đọc không hợp lệ.", "invalid_voice");
}

export function voiceLabel(engine, voice) {
  if (engine === "vieneu") return `VieNeu ${voice}`;
  if (engine === "edge") return `Edge ${voice === "vi-VN-HoaiMyNeural" ? "Hoài My" : voice === "vi-VN-NamMinhNeural" ? "Nam Minh" : voice}`;
  if (engine === "gtts") return "gTTS (Google tiếng Việt)";
  return `${engine}:${voice}`;
}

const shortError = (err) =>
  String(err?.stderr || err?.message || err || "lỗi không rõ")
    .trim()
    .split("\n")
    .slice(-1)[0]
    .slice(0, 200);

// Chính sách lỗi cho trình nghe thư viện: mỗi engine thử đúng 2 lần (1 lần đầu +
// 1 lần thử lại); engine khác gTTS lỗi thì fallback sang gTTS; gTTS lỗi nữa thì
// dừng và báo lỗi, tuyệt đối không bỏ qua đoạn. Cache luôn ghi theo engine/giọng
// thực tế đã tạo ra audio.
export function createTtsPolicy({
  cache,
  synthesize,
  retryDelayMs = 400,
  sleep,
  log = console.error,
  timing = () => {},
  getQueue = () => ({}),
}) {
  const pause = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  async function attempt(spec, text, shouldAbort, requestId, context = {}) {
    let lastErr = null;
    for (let n = 1; n <= 2; n++) {
      if (shouldAbort?.()) throw new AppError(499, "Đã huỷ yêu cầu tạo audio.", "aborted");
      const started = Date.now();
      try {
        const entry = await cache.getOrCreate({ ...spec, text }, async () => {
          const generated = await synthesize(spec, text, context);
          return generated;
        });
        timing("tts-attempt", {
          requestId,
          engine: spec.engine,
          voice: spec.voice,
          attempt: n,
          chars: text.length,
          ms: Date.now() - started,
          cacheHit: entry.cached,
          engineMs: entry.synthMs || 0,
          durationMs: entry.durationMs,
          queue: getQueue(),
        });
        return { entry, attempts: n, lastErr };
      } catch (err) {
        if (err?.code === "aborted" || err?.status === 499) throw err;
        lastErr = err;
        log(`[tts-library] engine=${spec.engine} voice=${spec.voice} lần ${n}/2 lỗi: ${shortError(err)}`);
        timing("tts-attempt-fail", {
          requestId,
          engine: spec.engine,
          voice: spec.voice,
          attempt: n,
          chars: text.length,
          ms: Date.now() - started,
          error: shortError(err),
          queue: getQueue(),
        });
        if (n < 2) await pause(retryDelayMs);
      }
    }
    const wrapped = new Error(shortError(lastErr));
    wrapped.short = shortError(lastErr);
    throw wrapped;
  }

  return async function synthesizeSegment({ text, requestedVoice, vieneuConfig, shouldAbort, requestId = null, priority = 1 }) {
    if (typeof text !== "string" || !text.trim() || text.length > 1000) {
      throw new AppError(400, "Nội dung đoạn không hợp lệ.", "invalid_segment");
    }
    const requested = resolveVoiceSpec(requestedVoice);
    if (requested.engine === "vieneu") requested.config = normalizeVieneuConfig(vieneuConfig);
    const started = Date.now();
    let result = null;
    let fallback = false;
    let previousError = null;
    try {
      result = await attempt(requested, text, shouldAbort, requestId, { priority, requestId });
    } catch (err) {
      if (err?.status === 499) throw err;
      previousError = err;
    }

    if (!result) {
      if (requested.engine === "gtts") {
        throw new AppError(
          502,
          `Không tạo được giọng gTTS sau 2 lần thử (${previousError?.short || previousError?.message || "lỗi"}). Đã tạm dừng, chưa bỏ đoạn nào — bấm Thử lại để đọc tiếp.`,
          "tts_failed",
        );
      }
      if (requested.engine === "vieneu" && /Voice .+ not found\. Available:/i.test(String(previousError?.message || previousError))) {
        throw new AppError(
          400,
          `Giọng ${requested.voice} không có trong cấu hình VieNeu đang chọn. Chọn một giọng phù hợp hoặc đổi cấu hình sang v3 Turbo fp32.`,
          "voice_unavailable",
        );
      }
      if (shouldAbort?.()) throw new AppError(499, "Đã huỷ yêu cầu tạo audio.", "aborted");
      fallback = true;
      timing("tts-fallback", {
        requestId,
        requestedVoice: `${requested.engine}:${requested.voice}`,
        toEngine: "gtts",
        chars: text.length,
        reason: shortError(previousError),
        queue: getQueue(),
      });
      try {
        result = await attempt({ engine: "gtts", voice: "gtts" }, text, shouldAbort, requestId, { priority, requestId });
      } catch (err) {
        if (err?.status === 499) throw err;
        throw new AppError(
          502,
          `Giọng ${voiceLabel(requested.engine, requested.voice)} lỗi 2 lần và giọng dự phòng gTTS cũng lỗi 2 lần (${err?.short || err?.message || "lỗi"}). Đã tạm dừng, chưa bỏ đoạn nào — bấm Thử lại để đọc tiếp.`,
          "tts_failed",
        );
      }
    }

    const { engine, voice } = fallback ? { engine: "gtts", voice: "gtts" } : requested;
    // Chỉ đo thời gian của engine thực tế đã tạo ra audio (không tính lần lỗi
    // của engine khác hay thời gian chờ cache).
    const synthMs = result.entry.cached ? 0 : Math.max(0, result.entry.synthMs || 0);
    timing("tts-result", {
      requestId,
      requestedVoice: `${requested.engine}:${requested.voice}`,
      engine,
      voice,
      chars: text.length,
      preview: text.slice(0, 28),
      cached: Boolean(result.entry.cached),
      synthMs,
      durationMs: result.entry.durationMs,
      ratio: synthMs > 0 && result.entry.durationMs > 0 ? Number((synthMs / result.entry.durationMs).toFixed(2)) : null,
      fallback,
      attempts: result.attempts,
      policyMs: Date.now() - started,
      queue: getQueue(),
    });
    return {
      key: result.entry.key,
      engine,
      voice,
      durationMs: result.entry.durationMs,
      cached: result.entry.cached,
      synthMs,
      queueWaitMs: result.entry.queueWaitMs || 0,
      bytes: result.entry.bytes,
      requestedVoice: `${requested.engine}:${requested.voice}`,
      fallback,
      retried: result.attempts === 2,
      attempts: result.attempts,
      fallbackReason: fallback
        ? `${voiceLabel(requested.engine, requested.voice)} lỗi 2 lần (đã thử lại 1 lần): ${previousError?.short || previousError?.message || "lỗi"}`
        : null,
    };
  };
}
