import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAudioCache, audioCacheKey, PIPELINE_VERSION } from "../lib/audio-cache.mjs";

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-cache-"));
}

const spec = { text: "Xin chào thế giới.", engine: "vieneu", voice: "Mai Anh" };

test("khoá cache tách biệt nội dung, engine, giọng thực tế và phiên bản pipeline", () => {
  const base = audioCacheKey(spec);
  assert.notEqual(base.key, audioCacheKey({ ...spec, text: "Xin chào thế giới!" }).key);
  assert.notEqual(base.key, audioCacheKey({ ...spec, engine: "gtts", voice: "gtts" }).key);
  assert.notEqual(base.key, audioCacheKey({ ...spec, voice: "Hải Đăng" }).key);
  assert.notEqual(base.key, audioCacheKey({ ...spec, pipelineVersion: "other" }).key);
  assert.equal(base.key.length, 64);
  assert.equal(PIPELINE_VERSION.length > 0, true);
});

test("cache ghi atomic, đọc lại đúng dữ liệu và cập nhật thời điểm dùng", async () => {
  const dir = await tempDir();
  const cache = createAudioCache({ dir, now: () => 1000 });
  let calls = 0;
  const specA = { ...spec, text: "đoạn một" };
  const first = await cache.getOrCreate(specA, async () => {
    calls++;
    return { bytes: Buffer.from("mp3-a"), durationMs: 1234 };
  });
  assert.equal(calls, 1);
  assert.equal(first.cached, false);
  assert.equal(first.durationMs, 1234);
  assert.equal(first.engine, "vieneu");
  assert.equal(first.voice, "Mai Anh");

  const second = await cache.getOrCreate(specA, async () => {
    calls++;
    return { bytes: Buffer.from("other"), durationMs: 1 };
  });
  assert.equal(calls, 1);
  assert.equal(second.cached, true);
  assert.deepEqual(second.bytes, Buffer.from("mp3-a"));

  const files = (await fsp.readdir(dir, { recursive: true })).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(files, []);
});

test("fallback lưu dưới engine và giọng thực tế, không gắn nhãn giọng yêu cầu", async () => {
  const dir = await tempDir();
  const cache = createAudioCache({ dir });
  const actualSpec = { text: "cùng câu", engine: "gtts", voice: "gtts" };
  await cache.put(actualSpec, { bytes: Buffer.from("gtts"), durationMs: 500 });
  const wrong = await cache.read({ text: "cùng câu", engine: "edge", voice: "vi-VN-HoaiMyNeural" });
  assert.equal(wrong, null);
  const hit = await cache.read(actualSpec);
  assert.equal(hit.bytes.toString(), "gtts");
  assert.equal(hit.engine, "gtts");
});

test("hai yêu cầu đồng thời chỉ tạo một lần và file hỏng bị tạo lại", async () => {
  const dir = await tempDir();
  const cache = createAudioCache({ dir });
  let calls = 0;
  const specA = { ...spec, text: "đồng thời" };
  const generator = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { bytes: Buffer.from("ok"), durationMs: 900 };
  };
  const [a, b] = await Promise.all([cache.getOrCreate(specA, generator), cache.getOrCreate(specA, generator)]);
  assert.equal(calls, 1);
  assert.equal(a.bytes.toString(), "ok");
  assert.equal(b.bytes.toString(), "ok");

  const { key } = audioCacheKey(specA);
  await fsp.writeFile(path.join(dir, `${key}.mp3`), "corrupt");
  const repaired = await cache.getOrCreate(specA, async () => {
    calls++;
    return { bytes: Buffer.from("fixed"), durationMs: 901 };
  });
  assert.equal(calls, 2);
  assert.equal(repaired.cached, false);
  assert.equal(repaired.bytes.toString(), "fixed");
});

test("LRU xoá file ít dùng nhất, không xoá file đang được ghim", async () => {
  const dir = await tempDir();
  let clock = 1000;
  const cache = createAudioCache({ dir, maxBytes: 12 });
  const make = (n) => ({ ...spec, text: `bài ${n}` });
  const a = await cache.put(make(1), { bytes: Buffer.from("aaaa"), durationMs: 1 });
  await new Promise((r) => setTimeout(r, 15));
  await cache.put(make(2), { bytes: Buffer.from("bbbb"), durationMs: 1 });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(await cache.read(make(1)));
  cache.pin(a.key); // giả lập giọng đang phát
  await new Promise((r) => setTimeout(r, 15));
  await cache.put(make(3), { bytes: Buffer.from("cccc"), durationMs: 1 });
  await new Promise((r) => setTimeout(r, 15));
  await cache.put(make(4), { bytes: Buffer.from("dddd"), durationMs: 1 });
  assert.ok(await cache.read(make(1)), "a phải còn vì đang ghim");
  assert.equal(await cache.read(make(2)), null, "b ít dùng nhất phải bị xoá");
  assert.ok(await cache.read(make(3)));
  assert.ok(await cache.read(make(4)));
  const stats = await cache.stats();
  assert.equal(stats.totalBytes, 12);
  assert.ok(stats.pinned.includes(a.key));
  cache.unpin(a.key);
});

test("evict tỉa đúng hạn mức khi không ghim", async () => {
  const dir = await tempDir();
  const cache = createAudioCache({ dir, maxBytes: 10 });
  const make = (n) => ({ ...spec, text: `đoạn ${n}` });
  await cache.put(make(1), { bytes: Buffer.from("1111"), durationMs: 1 });
  await new Promise((r) => setTimeout(r, 15));
  await cache.put(make(2), { bytes: Buffer.from("2222"), durationMs: 1 });
  await new Promise((r) => setTimeout(r, 15));
  await cache.put(make(3), { bytes: Buffer.from("3333"), durationMs: 1 });
  assert.equal(await cache.read(make(1)), null);
  assert.ok(await cache.read(make(2)));
  assert.ok(await cache.read(make(3)));
  const stats = await cache.stats();
  assert.equal(stats.totalBytes, 8);
});
