import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAudioCache } from "../lib/audio-cache.mjs";
import { createTtsPolicy } from "../lib/tts-policy.mjs";

async function makePolicy(synthesize) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-policy-"));
  const cache = createAudioCache({ dir });
  const calls = [];
  const policy = createTtsPolicy({
    cache,
    sleep: async () => {},
    log: () => {},
    synthesize: async (spec, text) => {
      calls.push({ engine: spec.engine, voice: spec.voice, text });
      return synthesize(spec, text, calls.length);
    },
  });
  return { policy, calls, cache };
}

const ok = (spec) => ({ bytes: Buffer.from(`mp3-${spec.engine}-${spec.voice}`), durationMs: 1500, synthMs: 50 });

test("thành công lần đầu thì không thử lại, cache dùng lại theo nội dung + engine + giọng thực tế", async () => {
  const { policy, calls } = await makePolicy(ok);
  const first = await policy({ text: "Xin chào.", requestedVoice: "vieneu:Mai Anh" });
  assert.equal(first.engine, "vieneu");
  assert.equal(first.voice, "Mai Anh");
  assert.equal(first.cached, false);
  assert.equal(first.fallback, false);
  assert.equal(first.synthMs >= 0, true);
  const second = await policy({ text: "Xin chào.", requestedVoice: "vieneu:Mai Anh" });
  assert.equal(second.cached, true);
  assert.equal(second.synthMs, 0);
  assert.equal(second.bytes.toString(), first.bytes.toString());
  const otherVoice = await policy({ text: "Xin chào.", requestedVoice: "vieneu:Hải Đăng" });
  assert.equal(otherVoice.cached, false);
  assert.equal(otherVoice.voice, "Hải Đăng");
  const otherText = await policy({ text: "Xin chào!", requestedVoice: "vieneu:Mai Anh" });
  assert.equal(otherText.cached, false);
  assert.equal(calls.length, 3);
});

test("lỗi lần đầu được thử lại đúng 1 lần rồi thành công", async () => {
  const { policy, calls } = await makePolicy((spec, text, n) => {
    if (n === 1) throw new Error("tạm lỗi");
    return ok(spec);
  });
  const result = await policy({ text: "Đoạn một.", requestedVoice: "vi-VN-HoaiMyNeural" });
  assert.equal(calls.length, 2);
  assert.equal(result.engine, "edge");
  assert.equal(result.voice, "vi-VN-HoaiMyNeural");
  assert.equal(result.fallback, false);
  assert.equal(result.retried, true);
});

test("engine lỗi 2 lần thì fallback sang gTTS, báo rõ giọng thực tế và cache dưới gTTS", async () => {
  const { policy, calls, cache } = await makePolicy((spec) => {
    if (spec.engine === "edge") throw new Error("Edge đóng kết nối");
    return ok(spec);
  });
  const result = await policy({ text: "Đoạn hai.", requestedVoice: "vi-VN-HoaiMyNeural" });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.engine), ["edge", "edge", "gtts"]);
  assert.equal(result.engine, "gtts");
  assert.equal(result.voice, "gtts");
  assert.equal(result.fallback, true);
  assert.match(result.fallbackReason, /lỗi 2 lần/);
  assert.equal(await cache.read({ text: "Đoạn hai.", engine: "edge", voice: "vi-VN-HoaiMyNeural" }), null);
  assert.ok(await cache.read({ text: "Đoạn hai.", engine: "gtts", voice: "gtts" }));

  // Trình nghe chuyển phiên sang gTTS sau fallback: lần sau dùng lại cache gTTS.
  const again = await policy({ text: "Đoạn hai.", requestedVoice: "gtts" });
  assert.equal(again.engine, "gtts");
  assert.equal(again.voice, "gtts");
  assert.equal(again.fallback, false);
  assert.equal(again.cached, true);
  assert.equal(again.synthMs, 0);
  assert.equal(calls.length, 3, "cache gTTS dùng lại, không gọi engine lần nữa");
});

test("gTTS lỗi 2 lần thì dừng, báo lỗi và không âm thầm bỏ đoạn", async () => {
  const { policy, calls } = await makePolicy(() => {
    throw new Error("mất mạng");
  });
  await assert.rejects(
    policy({ text: "Đoạn ba.", requestedVoice: "gtts" }),
    (err) => err.status === 502 && err.code === "tts_failed" && /2 lần/.test(err.message),
  );
  assert.equal(calls.length, 2);
  await assert.rejects(
    policy({ text: "Đoạn bốn.", requestedVoice: "vieneu:Mai Anh" }),
    (err) => err.status === 502 && err.code === "tts_failed" && /gTTS/.test(err.message),
  );
  assert.equal(calls.length, 6, "VieNeu 2 lần + gTTS 2 lần mỗi lần gọi");
});

test("bị huỷ giữa chừng thì không gọi thêm lần thử hay fallback", async () => {
  const { policy, calls } = await makePolicy(() => {
    throw new Error("lỗi");
  });
  let aborted = false;
  await assert.rejects(
    policy({
      text: "Đoạn năm.",
      requestedVoice: "vieneu:Mai Anh",
      shouldAbort: () => {
        aborted = true;
        return aborted;
      },
    }),
    (err) => err.status === 499,
  );
  assert.equal(calls.length, 0);
});
