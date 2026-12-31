import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeStoryUrl,
  chapterId,
  cleanChapterHtml,
  loadStory,
  parseChapterList,
  parseStoryPage,
  storyIdFromUrl,
} from "../adapters/truyenfull.mjs";

const noSleep = async (ms) => {
  noSleep.calls.push(ms);
};
noSleep.calls = [];

function storyHtml({ expected = 3, pages = 3 } = {}) {
  return `<!doctype html><html lang="vi"><head>
    <meta property="og:image" content="https://static.truyenfull.live/cover/example.webp">
    <script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Book",
      name: "Truyện Thử Nghiệm",
      author: [{ "@type": "Person", name: "Tác Giả Tiếng Việt" }],
      description: "Mô tả truyện.",
      creativeWorkStatus: "Hoàn thành",
      additionalProperty: { "@type": "PropertyValue", name: "Số chương", value: expected },
    })}</script></head><body>
    <div id="list-chapter">
      <ul class="list-chapter">${pages >= 1 ? '<li><a href="/truyen-thu-nghiem/chuong-2/">Chương 2: Hai</a></li>' : ""}</ul>
      <ul class="pagination">${pages > 1 ? "<li><a href=\"/truyen-thu-nghiem/trang-2/\">2</a></li>" : ""}${pages > 2 ? `<li><a href="/truyen-thu-nghiem/trang-${pages}/">Cuối »</a></li>` : ""}</ul>
    </div>
  </body></html>`;
}

function listHtml(entries, pages = 0) {
  const items = entries.map((entry) => {
    const [href, title] = Array.isArray(entry)
      ? entry
      : [entry, `Chương ${/chuong-(\d+)/.exec(entry)[1]}: Tiêu đề ${/chuong-(\d+)/.exec(entry)[1]}`];
    return `<li><span class="glyphicon"></span> <a href="${href}">${title}</a></li>`;
  });
  // Trang thật chia danh sách thành hai cột <ul class="list-chapter">.
  const mid = Math.ceil(items.length / 2);
  const columns = [items.slice(0, mid), items.slice(mid)].filter((column) => column.length);
  return `<div id="list-chapter"><div class="row">${columns
    .map((column) => `<div class="col-sm-6"><ul class="list-chapter">${column.join("")}</ul></div>`)
    .join("")}</div>${
    pages
      ? `<ul class="pagination"><li><a href="/truyen-thu-nghiem/trang-${pages}/">Cuối »</a></li></ul>`
      : ""
  }</div>`;
}

test("canonicalizeStoryUrl chuẩn hoá link giới thiệu và ID không chứa tên miền", () => {
  assert.equal(
    canonicalizeStoryUrl("https://truyenfull.live/ngao-the-cuu-trong-thien/#list-chapter"),
    "https://truyenfull.live/ngao-the-cuu-trong-thien/",
  );
  assert.equal(
    canonicalizeStoryUrl("https://www.truyenfull.live/ngao-the-cuu-trong-thien/trang-3/"),
    "https://truyenfull.live/ngao-the-cuu-trong-thien/",
  );
  assert.equal(
    storyIdFromUrl(canonicalizeStoryUrl("https://truyenfull.live/ngao-the-cuu-trong-thien/")),
    "truyenfull:ngao-the-cuu-trong-thien",
  );
  assert.equal(
    chapterId("truyenfull:ngao-the-cuu-trong-thien", "https://mirror.example/ngao-the-cuu-trong-thien/chuong-12/"),
    "truyenfull:ngao-the-cuu-trong-thien:chuong-12",
  );
  assert.throws(
    () => canonicalizeStoryUrl("https://truyenfull.live/ngao-the-cuu-trong-thien/chuong-1/"),
    /trang giới thiệu/i,
  );
  assert.throws(() => canonicalizeStoryUrl("https://example.com/truyen/"), /Chưa hỗ trợ trang này/i);
  assert.throws(() => canonicalizeStoryUrl("https://user:pass@truyenfull.live/truyen/"), /không hợp lệ/i);
});

test("parseStoryPage lấy đúng thông tin và tổng số trang phân trang", () => {
  const story = parseStoryPage(storyHtml({ expected: 3, pages: 54 }), "https://truyenfull.live/truyen-thu-nghiem/");
  assert.equal(story.title, "Truyện Thử Nghiệm");
  assert.equal(story.author, "Tác Giả Tiếng Việt");
  assert.equal(story.status, "Hoàn thành");
  assert.equal(story.description, "Mô tả truyện.");
  assert.equal(story.expectedChapterCount, 3);
  assert.equal(story.totalPages, 54);
  assert.equal(story.coverUrl, "https://static.truyenfull.live/cover/example.webp");
  assert.equal(story.id, "truyenfull:truyen-thu-nghiem");
});

test("parseChapterList đọc đủ cả hai cột chương trên cùng một trang", () => {
  const entries = Array.from({ length: 50 }, (_, i) => `/truyen-thu-nghiem/chuong-${1001 + i}/`);
  const html = listHtml(entries);
  const chapters = parseChapterList(html, "https://truyenfull.live/truyen-thu-nghiem/", "truyenfull:truyen-thu-nghiem");
  assert.equal(chapters.length, 50);
  assert.deepEqual(chapters.map((c) => c.number), Array.from({ length: 50 }, (_, i) => 1001 + i));
  assert.deepEqual(chapters.map((c) => c.number), [...chapters.map((c) => c.number)].sort((a, b) => a - b));
});

test("parseChapterList giữ thứ tự xuất hiện trong danh sách, không sắp theo số chương", () => {
  const html = listHtml([
    "https://mirror.example/truyen-thu-nghiem/chuong-2/",
    ["/truyen-thu-nghiem/chuong-1/", "Chương 1: A &amp; B"],
    "/truyen-thu-nghiem/chuong-2/",
  ]);
  const chapters = parseChapterList(html, "https://truyenfull.live/truyen-thu-nghiem/", "truyenfull:truyen-thu-nghiem");
  assert.deepEqual(
    chapters.map((c) => c.id),
    ["truyenfull:truyen-thu-nghiem:chuong-2", "truyenfull:truyen-thu-nghiem:chuong-1"],
  );
  assert.deepEqual(chapters.map((c) => c.number), [2, 1]);
  assert.equal(chapters[1].title, "Chương 1: A & B");
  assert.equal(chapters[0].url, "https://truyenfull.live/truyen-thu-nghiem/chuong-2/");
});

test("loadStory tải tuần tự, có nghỉ giữa trang, xếp vị trí theo danh sách", async () => {
  const calls = [];
  const sleeps = [];
  const pages = {
    "https://truyenfull.live/truyen-thu-nghiem/": storyHtml({ expected: 3, pages: 3 }),
    "https://truyenfull.live/truyen-thu-nghiem/trang-2/": listHtml(["/truyen-thu-nghiem/chuong-1/"]),
    "https://truyenfull.live/truyen-thu-nghiem/trang-3/": listHtml(["/truyen-thu-nghiem/chuong-3/"]),
  };
  const result = await loadStory("https://truyenfull.live/truyen-thu-nghiem/", {
    fetchText: async (url) => {
      calls.push(url);
      return { status: 200, contentType: "text/html; charset=utf-8", text: pages[url] };
    },
    fetchBinary: async () => ({ status: 200, contentType: "image/webp", bytes: Buffer.from("webp") }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    pageDelayMs: 650,
    retryDelaysMs: [1000, 2000],
  });
  assert.deepEqual(calls, [
    "https://truyenfull.live/truyen-thu-nghiem/",
    "https://truyenfull.live/truyen-thu-nghiem/trang-2/",
    "https://truyenfull.live/truyen-thu-nghiem/trang-3/",
  ]);
  assert.deepEqual(sleeps, [650, 650]);
  assert.deepEqual(result.chapters.map((c) => c.number), [2, 1, 3]);
  assert.deepEqual(result.chapters.map((c) => c.position), [1, 2, 3]);
  assert.deepEqual(result.cover.bytes, Buffer.from("webp"));
  assert.equal(result.story.chapterCount, 3);
});

test("loadStory thử lại khi trang lỗi rồi thành công", async () => {
  const attempts = {};
  const sleeps = [];
  let page = 0;
  const first = storyHtml({ expected: 2, pages: 2 });
  const result = await loadStory("https://truyenfull.live/truyen-thu-nghiem/", {
    fetchText: async (url) => {
      attempts[url] = (attempts[url] || 0) + 1;
      page = url.endsWith("/trang-2/") ? 2 : page || 1;
      if (url.endsWith("/trang-2/") && attempts[url] < 3) {
        return { status: 503, contentType: "text/html", text: "unavailable" };
      }
      return {
        status: 200,
        contentType: "text/html; charset=utf-8",
        text: url.endsWith("/trang-2/") ? listHtml(["/truyen-thu-nghiem/chuong-1/"]) : first,
      };
    },
    fetchBinary: async () => ({ status: 200, contentType: "image/webp", bytes: Buffer.from("webp") }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    pageDelayMs: 650,
    retryDelaysMs: [1000, 2000],
  });
  assert.equal(attempts["https://truyenfull.live/truyen-thu-nghiem/trang-2/"], 3);
  assert.deepEqual(sleeps, [650, 1000, 2000]);
  assert.deepEqual(result.chapters.map((c) => c.number), [2, 1]);
  assert.equal(page, 2);
});

test("loadStory thất bại và không trả danh sách thiếu khi một trang lỗi hết lượt thử", async () => {
  const sleeps = [];
  const calls = [];
  await assert.rejects(
    loadStory("https://truyenfull.live/truyen-thu-nghiem/", {
      fetchText: async (url) => {
        calls.push(url);
        if (url.endsWith("/trang-2/")) return { status: 503, contentType: "text/html", text: "unavailable" };
        return { status: 200, contentType: "text/html; charset=utf-8", text: storyHtml({ expected: 3, pages: 3 }) };
      },
      fetchBinary: async () => {
        throw new Error("không được tải bìa khi danh sách lỗi");
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      pageDelayMs: 650,
      retryDelaysMs: [1000, 2000],
    }),
    (err) => err.code === "incomplete_list" && /danh sách 2\/3/.test(err.message) && /Chưa lưu truyện/.test(err.message),
  );
  assert.equal(calls.filter((u) => u.endsWith("/trang-2/")).length, 3);
  assert.equal(calls.filter((u) => u.endsWith("/trang-3/")).length, 0);
  assert.deepEqual(sleeps, [650, 1000, 2000]);
});

test("loadStory báo thiếu nếu số chương ít hơn số trang ghi trong trang truyện", async () => {
  await assert.rejects(
    loadStory("https://truyenfull.live/truyen-thu-nghiem/", {
      fetchText: async () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        text: storyHtml({ expected: 5, pages: 1 }),
      }),
      fetchBinary: async () => {
        throw new Error("không được tải bìa khi danh sách thiếu");
      },
      sleep: noSleep,
    }),
    (err) => err.code === "incomplete_list" && /1\/5/.test(err.message),
  );
});

test("loadStory không thử lại khi trang truyện trả 404", async () => {
  let calls = 0;
  await assert.rejects(
    loadStory("https://truyenfull.live/truyen-thu-nghiem/", {
      fetchText: async () => {
        calls++;
        return { status: 404, contentType: "text/html", text: "not found" };
      },
      fetchBinary: async () => ({ status: 200, contentType: "image/webp", bytes: Buffer.from("webp") }),
      sleep: noSleep,
    }),
    (err) => err.status === 404 && /Không tìm thấy trang truyện/.test(err.message),
  );
  assert.equal(calls, 1);
});

test("loadStory báo lỗi rõ khi trang bị Cloudflare chặn", async () => {
  await assert.rejects(
    loadStory("https://truyenfull.live/truyen-thu-nghiem/", {
      fetchText: async () => ({
        status: 403,
        contentType: "text/html",
        text: "<title>Just a moment...</title>",
      }),
      sleep: noSleep,
    }),
    (err) => err.status === 403 && /chặn truy cập tự động/i.test(err.message),
  );
});

test("cleanChapterHtml giữ tiếng Việt có dấu, bỏ quảng cáo và chỉ xoá đúng câu rác", () => {
  const html = `<html><body>
    <h2>Chương 1: Khởi đầu</h2>
    <div id="chapter-c">
      <div id="ads-top"><div class="banner">QUẢNG CÁO MUA NGAY</div></div>
      <p>Trời hôm ấy mưa rất to, &ldquo;nàng&rdquo; đứng lặng nhìn về phía xa.</p>
      <p>Bạn đang đọc truyện được copy tại <a href="https://truyenfull.vn/">Truyện FULL</a></p>
      <p>Cô ấy nói: "Truyện copy tại đây rất hay."</p>
      <p>Bạn đang đọc truyện tại nhà mỗi tối.</p>
      <p>Anh đọc Truyện FULL rất chăm.</p>
      Bạn đang đọc truyện tại Truyện FULL hay lắm.<br>
      <p>Truyện copy tại Truyện FULL</p>
      <script>alert("rác")</script>
      <p>Hết chương một.</p>
    </div>
    <div id="ads-bottom">QUẢNG CÁO DƯỚI</div>
  </body></html>`;
  const result = cleanChapterHtml(html);
  assert.equal(result.title, "Chương 1: Khởi đầu");
  assert.match(result.text, /Trời hôm ấy mưa rất to, “nàng” đứng lặng nhìn về phía xa\./);
  assert.match(result.text, /Cô ấy nói: "Truyện copy tại đây rất hay\."/);
  assert.match(result.text, /Bạn đang đọc truyện tại nhà mỗi tối\./);
  assert.match(result.text, /Anh đọc Truyện FULL rất chăm\./);
  assert.match(result.text, /Bạn đang đọc truyện tại Truyện FULL hay lắm\./);
  assert.match(result.text, /Hết chương một\./);
  assert.doesNotMatch(result.text, /Bạn đang đọc truyện được copy tại/);
  assert.doesNotMatch(result.text, /^Truyện copy tại Truyện FULL$/m);
  assert.doesNotMatch(result.text, /QUẢNG CÁO/);
  assert.doesNotMatch(result.text, /alert/);
  assert.ok(result.paragraphs.includes("Hết chương một."));
  assert.ok(result.paragraphs.every((p) => !p.startsWith("Bạn đang đọc truyện được copy")));
});

test("cleanChapterHtml fail-closed khi thiếu nội dung chương hoặc nội dung rỗng", () => {
  assert.throws(() => cleanChapterHtml("<html><body>trang lỗi</body></html>"), /Không tìm thấy nội dung chương/);
  assert.throws(
    () => cleanChapterHtml('<div id="chapter-c"><div id="ads-1">QUẢNG CÁO</div></div>'),
    /Nội dung chương rỗng/,
  );
});
