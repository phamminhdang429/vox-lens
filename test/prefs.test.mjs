import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLibrary } from "../lib/library.mjs";

const sample = {
  story: {
    id: "truyenfull:truyen-prefs",
    source: "truyenfull",
    sourceUrl: "https://truyenfull.live/truyen-prefs/",
    title: "Truyện Tuỳ Chọn",
  },
  chapters: [
    { id: "truyenfull:truyen-prefs:chuong-1", position: 1, number: 1, title: "Chương 1", url: "https://truyenfull.live/truyen-prefs/chuong-1/" },
  ],
};

function makeAdapter() {
  return {
    canonicalizeStoryUrl: (raw) => raw,
    storyIdFromUrl: () => sample.story.id,
    async loadStory() {
      return sample;
    },
  };
}

test("lưu và giữ riêng giọng đọc, tốc độ theo từng truyện qua lần khởi động lại", async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-prefs-"));
  const lib = createLibrary({ dataDir, adapter: makeAdapter() });
  await lib.importPrepared(lib.prepareStoryUrl(sample.story.sourceUrl));

  assert.equal((await lib.getDetail(sample.story.id)).prefs, null);

  const r1 = await lib.updatePrefs(sample.story.id, { voice: "gtts" });
  assert.deepEqual(r1.prefs, { voice: "gtts" });

  const r2 = await lib.updatePrefs(sample.story.id, { speed: 1.5 });
  assert.deepEqual(r2.prefs, { voice: "gtts", speed: 1.5 });

  const r3 = await lib.updatePrefs(sample.story.id, { voice: "vieneu:Thùy Dung" });
  assert.deepEqual(r3.prefs, { voice: "vieneu:Thùy Dung", speed: 1.5 });

  const reloaded = createLibrary({ dataDir, adapter: makeAdapter() });
  assert.deepEqual((await reloaded.getDetail(sample.story.id)).prefs, { voice: "vieneu:Thùy Dung", speed: 1.5 });
  assert.deepEqual((await reloaded.list())[0].prefs, { voice: "vieneu:Thùy Dung", speed: 1.5 });
});

test("từ chối giọng đọc hoặc tốc độ không hợp lệ khi lưu tuỳ chọn truyện", async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-prefs-bad-"));
  const lib = createLibrary({ dataDir, adapter: makeAdapter() });
  await lib.importPrepared(lib.prepareStoryUrl(sample.story.sourceUrl));

  await assert.rejects(
    lib.updatePrefs(sample.story.id, { voice: "khong-ton-tai" }),
    (e) => e.status === 400 && e.code === "invalid_voice",
  );
  await assert.rejects(
    lib.updatePrefs(sample.story.id, { speed: 9 }),
    (e) => e.status === 400 && e.code === "invalid_prefs",
  );
  await assert.rejects(
    lib.updatePrefs(sample.story.id, { speed: 0.2 }),
    (e) => e.status === 400 && e.code === "invalid_prefs",
  );
  await assert.rejects(
    lib.updatePrefs("truyenfull:khong-co", { speed: 1.25 }),
    (e) => e.status === 404,
  );
  assert.equal((await lib.getDetail(sample.story.id)).prefs, null);
});
