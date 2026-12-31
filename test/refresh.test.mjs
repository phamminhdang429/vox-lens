import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadNewChapters } from "../adapters/truyenfull.mjs";
import { createLibrary } from "../lib/library.mjs";

function makeStoryPageHtml({ title = "Truyện Thử", status = "Đang ra", totalPages = 3, chapters = [] }) {
  const pagination =
    totalPages > 1
      ? `<ul class="pagination">${Array.from({ length: totalPages }, (_, i) => `<li><a href="https://truyenfull.live/truyen-thu/trang-${i + 1}/">${i + 1}</a></li>`).join("")}</ul>`
      : "";
  const list = chapters
    .map((c) => `<li><a href="https://truyenfull.live/truyen-thu/${c.slug}/">${c.title}</a></li>`)
    .join("");
  return `<!doctype html><html><head><title>${title}</title></head><body>
    <h1>${title}</h1>
    <script type="application/ld+json">${JSON.stringify({ "@type": "Book", name: title, creativeWorkStatus: status })}</script>
    <div id="list-chapter"><ul>${list}</ul>${pagination}</div>
  </body></html>`;
}

function makeChapters(from, to) {
  return Array.from({ length: to - from + 1 }, (_, i) => {
    const n = from + i;
    return { slug: `chuong-${n}`, title: `Chương ${n}: Tiêu đề ${n}` };
  });
}

test("loadNewChapters quét ngược từ trang cuối và dừng sớm khi gặp chương đã có", async () => {
  const calls = [];
  const pages = {
    "https://truyenfull.live/truyen-thu/": makeStoryPageHtml({ totalPages: 5, chapters: makeChapters(1, 2) }),
    "https://truyenfull.live/truyen-thu/trang-5/": makeStoryPageHtml({ totalPages: 5, chapters: makeChapters(9, 10) }),
    "https://truyenfull.live/truyen-thu/trang-4/": makeStoryPageHtml({ totalPages: 5, chapters: makeChapters(7, 8) }),
  };
  const existing = makeChapters(1, 10).map((c, i) => ({
    id: `truyenfull:truyen-thu:${c.slug}`,
    position: i + 1,
    number: i + 1,
    title: c.title,
    url: `https://truyenfull.live/truyen-thu/${c.slug}/`,
  }));
  const res = await loadNewChapters("https://truyenfull.live/truyen-thu/", existing, {
    pageDelayMs: 0,
    retryDelaysMs: [],
    sleep: async () => {},
    fetchText: async (url) => {
      calls.push(url);
      return { status: 200, text: pages[url] };
    },
  });
  assert.deepEqual(calls, [
    "https://truyenfull.live/truyen-thu/",
    "https://truyenfull.live/truyen-thu/trang-5/",
  ]);
  assert.equal(res.newChapters.length, 0);
  assert.equal(res.checkedPages, 2);
  assert.equal(res.totalPages, 5);
});

test("loadNewChapters lấy đủ chương mới khi có chương tràn sang trang mới và giữ đúng thứ tự", async () => {
  const calls = [];
  const pages = {
    "https://truyenfull.live/truyen-thu/": makeStoryPageHtml({ totalPages: 4, status: "Full", chapters: makeChapters(1, 2) }),
    "https://truyenfull.live/truyen-thu/trang-4/": makeStoryPageHtml({ totalPages: 4, chapters: makeChapters(7, 8) }),
    "https://truyenfull.live/truyen-thu/trang-3/": makeStoryPageHtml({ totalPages: 4, chapters: makeChapters(5, 6) }),
  };
  // Truyện cũ chỉ có chương 1..5 -> chương 6 (trang 3) và 7,8 (trang 4) là mới
  const existing = makeChapters(1, 5).map((c, i) => ({
    id: `truyenfull:truyen-thu:${c.slug}`,
    position: i + 1,
    number: i + 1,
    title: c.title,
    url: `https://truyenfull.live/truyen-thu/${c.slug}/`,
  }));
  const res = await loadNewChapters("https://truyenfull.live/truyen-thu/", existing, {
    pageDelayMs: 0,
    retryDelaysMs: [],
    sleep: async () => {},
    fetchText: async (url) => {
      calls.push(url);
      return { status: 200, text: pages[url] };
    },
  });
  assert.deepEqual(calls, [
    "https://truyenfull.live/truyen-thu/",
    "https://truyenfull.live/truyen-thu/trang-4/",
    "https://truyenfull.live/truyen-thu/trang-3/",
  ]);
  assert.deepEqual(
    res.newChapters.map((c) => [c.position, c.number]),
    [[6, 6], [7, 7], [8, 8]],
  );
  assert.equal(res.story.status, "Full");
});

test("refreshStory nối thêm chương mới nhưng giữ nguyên progress và prefs, lỗi không làm hỏng dữ liệu", async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-refresh-"));
  let failNext = false;
  const adapter = {
    canonicalizeStoryUrl: (raw) => raw,
    storyIdFromUrl: () => "truyenfull:truyen-thu",
    async loadStory() {
      return {
        story: {
          id: "truyenfull:truyen-thu",
          source: "truyenfull",
          sourceUrl: "https://truyenfull.live/truyen-thu/",
          title: "Truyện Thử",
          status: "Đang ra",
        },
        chapters: makeChapters(1, 2).map((c, i) => ({
          id: `truyenfull:truyen-thu:${c.slug}`,
          position: i + 1,
          number: i + 1,
          title: c.title,
          url: `https://truyenfull.live/truyen-thu/${c.slug}/`,
        })),
      };
    },
    async loadNewChapters(_url, existing) {
      if (failNext) throw new Error("mạng tạm lỗi");
      return {
        story: { status: "Full" },
        newChapters: [
          existing[1], // trùng -> phải bỏ qua
          {
            id: "truyenfull:truyen-thu:chuong-3",
            position: 3,
            number: 3,
            title: "Chương 3: Mới",
            url: "https://truyenfull.live/truyen-thu/chuong-3/",
          },
        ],
        checkedPages: 2,
        totalPages: 2,
      };
    },
  };
  const lib = createLibrary({ dataDir, adapter });
  await lib.importPrepared(lib.prepareStoryUrl("https://truyenfull.live/truyen-thu/"));
  await lib.updatePrefs("truyenfull:truyen-thu", { voice: "gtts", speed: 1.5 });
  await lib.updateProgress("truyenfull:truyen-thu", 0, {
    lastChapterId: "truyenfull:truyen-thu:chuong-2",
    lastChapterPosition: 2,
    charOffset: 42,
    readThroughPosition: 1,
    chapters: {},
  });

  failNext = true;
  await assert.rejects(lib.refreshStory("truyenfull:truyen-thu"), /mạng tạm lỗi/);
  assert.equal((await lib.getDetail("truyenfull:truyen-thu")).chapters.length, 2);

  failNext = false;
  const refreshed = await lib.refreshStory("truyenfull:truyen-thu");
  assert.equal(refreshed.addedCount, 1);
  assert.equal(refreshed.totalChapters, 3);
  assert.equal(refreshed.status, "Full");

  const reloaded = createLibrary({ dataDir, adapter });
  const detail = await reloaded.getDetail("truyenfull:truyen-thu");
  assert.equal(detail.chapters.length, 3);
  assert.equal(detail.chapters[2].position, 3);
  assert.equal(detail.status, "Full");
  assert.deepEqual(detail.prefs, { voice: "gtts", speed: 1.5 });
  assert.equal(detail.progress.charOffset, 42);
  assert.equal(detail.progressRev, 1);
  await assert.rejects(reloaded.refreshStory("truyenfull:khong-co"), (e) => e.status === 404);
});
