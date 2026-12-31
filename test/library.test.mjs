import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLibrary } from "../lib/library.mjs";
import { AppError } from "../lib/errors.mjs";

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-lib-"));
}

function fakeAdapter(loadImpl) {
  return {
    canonicalizeStoryUrl(raw) {
      if (!/^https:\/\/truyenfull\.live\/[a-z0-9-]+\/$/.test(raw)) throw new AppError(400, "Link không hợp lệ.");
      return raw;
    },
    storyIdFromUrl(canonical) {
      return `truyenfull:${new URL(canonical).pathname.split("/")[1]}`;
    },
    async loadStory(canonical, options) {
      return loadImpl(canonical, options);
    },
  };
}

const sample = {
  story: {
    id: "truyenfull:truyen-thu-nghiem",
    source: "truyenfull",
    sourceUrl: "https://truyenfull.live/truyen-thu-nghiem/",
    title: "Truyện Thử Nghiệm",
    author: "Tác Giả",
    description: "Mô tả",
    status: "Hoàn thành",
    coverUrl: "https://static.truyenfull.live/cover/example.webp",
  },
  chapters: [
    { id: "truyenfull:truyen-thu-nghiem:chuong-2", position: 1, number: 2, title: "Chương 2", url: "https://truyenfull.live/truyen-thu-nghiem/chuong-2/" },
    { id: "truyenfull:truyen-thu-nghiem:chuong-1", position: 2, number: 1, title: "Chương 1", url: "https://truyenfull.live/truyen-thu-nghiem/chuong-1/" },
    { id: "truyenfull:truyen-thu-nghiem:chuong-3", position: 3, number: 3, title: "Chương 3", url: "https://truyenfull.live/truyen-thu-nghiem/chuong-3/" },
  ],
  cover: { bytes: Buffer.from("RIFFwebp"), contentType: "image/webp" },
};

test("library lưu truyện, bìa, thứ tự chương và đọc lại được sau khi tạo lại store", async () => {
  const dataDir = await tempDir();
  const lib = createLibrary({ dataDir, adapter: fakeAdapter(async () => sample) });
  const prepared = lib.prepareStoryUrl("https://truyenfull.live/truyen-thu-nghiem/");
  assert.equal(prepared.storyId, "truyenfull:truyen-thu-nghiem");
  assert.equal(await lib.getDetail(prepared.storyId), null);

  const progress = [];
  const result = await lib.importPrepared(prepared, { onProgress: (p) => progress.push(p) });
  assert.equal(result.existed, false);
  assert.equal(result.story.title, "Truyện Thử Nghiệm");
  assert.equal(result.story.totalChapters, 3);
  assert.deepEqual(result.story.chapters.map((c) => c.position), [1, 2, 3]);
  assert.deepEqual(result.story.chapters.map((c) => c.number), [2, 1, 3]);
  assert.ok(result.story.cover.startsWith("/api/library/stories/"));
  assert.equal(result.story.cover.endsWith("/cover"), true);

  const again = createLibrary({ dataDir, adapter: fakeAdapter(async () => sample) });
  const summaries = await again.list();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].totalChapters, 3);
  assert.equal(summaries[0].progress, null);
  assert.equal("chapters" in summaries[0], false);
  const detail = await again.getDetail(prepared.storyId);
  assert.deepEqual(detail.chapters.map((c) => c.number), [2, 1, 3]);
  const cover = await again.getCover(prepared.storyId);
  assert.deepEqual(cover.bytes, Buffer.from("RIFFwebp"));
  assert.equal(cover.contentType, "image/webp");

  const raw = JSON.parse(await fsp.readFile(path.join(dataDir, "library.json"), "utf8"));
  assert.equal(raw.stories[0].id, "truyenfull:truyen-thu-nghiem");
  assert.equal(raw.stories[0].chapters.length, 3);
});

test("library không lưu gì khi tải hoặc phân tích thất bại", async () => {
  const dataDir = await tempDir();
  const lib = createLibrary({
    dataDir,
    adapter: fakeAdapter(async () => {
      throw new AppError(502, "Không tải được trang danh sách 2/3 sau 3 lần thử.", "incomplete_list");
    }),
  });
  const prepared = lib.prepareStoryUrl("https://truyenfull.live/truyen-thu-nghiem/");
  await assert.rejects(lib.importPrepared(prepared), (err) => err.code === "incomplete_list");
  assert.deepEqual(await lib.list(), []);
  await assert.rejects(fsp.access(path.join(dataDir, "library.json")));
});

test("library không nhân đôi truyện đã có và giữ nguyên dữ liệu cũ khi bị bắt đầu lại", async () => {
  const dataDir = await tempDir();
  let calls = 0;
  const lib = createLibrary({
    dataDir,
    adapter: fakeAdapter(async () => {
      calls++;
      return sample;
    }),
  });
  const prepared = lib.prepareStoryUrl("https://truyenfull.live/truyen-thu-nghiem/");
  await lib.importPrepared(prepared);
  assert.equal((await lib.list()).length, 1);
  const second = await lib.importPrepared(prepared);
  assert.equal(second.existed, true);
  assert.equal(calls, 1);
  assert.equal((await lib.list()).length, 1);
});

test("library từ chối URL sai trước khi gọi adapter", () => {
  const lib = createLibrary({ dataDir: "/tmp/not-used", adapter: fakeAdapter(async () => sample) });
  assert.throws(() => lib.prepareStoryUrl("https://example.com/truyen/"), (err) => err.status === 400);
});
