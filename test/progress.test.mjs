import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLibrary } from "../lib/library.mjs";

const sample = {
  story: {
    id: "truyenfull:truyen-thu",
    source: "truyenfull",
    sourceUrl: "https://truyenfull.live/truyen-thu/",
    title: "Truyện Thử",
    author: "Tác Giả",
    status: "Hoàn thành",
  },
  chapters: [
    { id: "truyenfull:truyen-thu:chuong-1", position: 1, number: 1, title: "Chương 1", url: "https://truyenfull.live/truyen-thu/chuong-1/" },
    { id: "truyenfull:truyen-thu:chuong-2", position: 2, number: 2, title: "Chương 2", url: "https://truyenfull.live/truyen-thu/chuong-2/" },
    { id: "truyenfull:truyen-thu:chuong-3", position: 3, number: 3, title: "Chương 3", url: "https://truyenfull.live/truyen-thu/chuong-3/" },
  ],
};

function makeAdapter(overrides = {}) {
  return {
    canonicalizeStoryUrl: (raw) => raw,
    storyIdFromUrl: () => sample.story.id,
    async loadStory() {
      return sample;
    },
    async loadChapter(url) {
      this.chapterCalls = (this.chapterCalls || 0) + 1;
      const n = Number(/chuong-(\d+)/.exec(url)[1]);
      return {
        title: `Chương ${n}`,
        paragraphs: [`Mở đầu chương ${n}.`, `Câu thứ hai của chương ${n}!`],
      };
    },
    ...overrides,
  };
}

async function setup() {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-chapters-"));
  const adapter = makeAdapter();
  const lib = createLibrary({ dataDir, adapter });
  const prepared = lib.prepareStoryUrl("https://truyenfull.live/truyen-thu/");
  await lib.importPrepared(prepared);
  return { dataDir, adapter, lib };
}

test("nội dung chương được lọc, chia đoạn theo câu có offset và lưu cache", async () => {
  const { dataDir, adapter, lib } = await setup();
  const chapter = await lib.loadChapterContent(sample.story.id, sample.chapters[0].id);
  assert.equal(chapter.title, "Chương 1");
  assert.equal(chapter.text, "Mở đầu chương 1.\nCâu thứ hai của chương 1!");
  assert.ok(chapter.segments.length >= 1);
  for (const seg of chapter.segments) assert.equal(seg.text, chapter.text.slice(seg.start, seg.end));
  assert.equal(adapter.chapterCalls, 1);

  const again = await lib.loadChapterContent(sample.story.id, sample.chapters[0].id);
  assert.equal(again.text, chapter.text);
  assert.equal(adapter.chapterCalls, 1);

  const secondLib = createLibrary({ dataDir, adapter });
  const persisted = await secondLib.loadChapterContent(sample.story.id, sample.chapters[0].id);
  assert.equal(persisted.text, chapter.text);
  assert.equal(adapter.chapterCalls, 1);
  await assert.rejects(secondLib.loadChapterContent(sample.story.id, "truyenfull:truyen-thu:chuong-999"), (e) => e.status === 404);
});

test("hai yêu cầu đồng thời cùng chương chỉ tải một lần", async () => {
  const { adapter, lib } = await setup();
  await Promise.all([
    lib.loadChapterContent(sample.story.id, sample.chapters[1].id),
    lib.loadChapterContent(sample.story.id, sample.chapters[1].id),
  ]);
  assert.equal(adapter.chapterCalls, 1);
});

test("tiến trình lưu theo rev và tab cũ không ghi đè tiến trình mới", async () => {
  const { dataDir, lib } = await setup();
  assert.deepEqual(await lib.getProgress(sample.story.id), { rev: 0, progress: null });
  const p1 = {
    lastChapterId: sample.chapters[1].id,
    lastChapterPosition: 2,
    charOffset: 120,
    readThroughPosition: 1,
    chapters: {
      [sample.chapters[1].id]: { charOffset: 120, heard: { 0: 1, 45: 0.5 } },
    },
  };
  const saved = await lib.updateProgress(sample.story.id, 0, p1);
  assert.equal(saved.conflict, false);
  assert.equal(saved.rev, 1);
  assert.equal(saved.progress.charOffset, 120);

  const stale = await lib.updateProgress(sample.story.id, 0, { ...p1, charOffset: 10 });
  assert.equal(stale.conflict, true);
  assert.equal(stale.rev, 1);
  assert.equal(stale.progress.charOffset, 120);

  const saved2 = await lib.updateProgress(sample.story.id, 1, { ...p1, charOffset: 200, readThroughPosition: 2 });
  assert.equal(saved2.conflict, false);
  assert.equal(saved2.rev, 2);

  const reloaded = createLibrary({ dataDir, adapter: makeAdapter() });
  assert.equal((await reloaded.getProgress(sample.story.id)).progress.charOffset, 200);
  const detail = await reloaded.getDetail(sample.story.id);
  assert.equal(detail.progress.lastChapterId, sample.chapters[1].id);
});

test("tiến trình sai dữ liệu hoặc chương lạ bị từ chối, không ghi đĩa", async () => {
  const { lib } = await setup();
  const base = { lastChapterId: null, lastChapterPosition: 0, charOffset: 0, readThroughPosition: 0, chapters: {} };
  const badInputs = [
    null,
    "x",
    { ...base, charOffset: -1 },
    { ...base, charOffset: 1.5 },
    { ...base, lastChapterId: "truyenfull:khac:chuong-1" },
    { ...base, lastChapterPosition: 99 },
    { ...base, readThroughPosition: 4 },
    { ...base, chapters: { "truyenfull:khac:chuong-1": { charOffset: 0, heard: {} } } },
    { ...base, chapters: { [sample.chapters[0].id]: { charOffset: 0, heard: { abc: 1 } } } },
    { ...base, chapters: { [sample.chapters[0].id]: { charOffset: 0, heard: { 10: 1.5 } } } },
  ];
  for (const bad of badInputs) {
    await assert.rejects(lib.updateProgress(sample.story.id, 0, bad), (e) => e.status === 400 && e.code === "invalid_progress");
  }
  assert.equal((await lib.getProgress(sample.story.id)).rev, 0);
});
