import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "./errors.mjs";
import { buildSegments, SEGMENT_PIPELINE_VERSION } from "./segments.mjs";
import { resolveVoiceSpec } from "./tts-policy.mjs";

const COVER_TYPES = {
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
};

function extensionForType(contentType) {
  const type = String(contentType || "").toLowerCase();
  if (type === "image/webp") return "webp";
  if (type === "image/jpeg" || type === "image/jpg") return "jpg";
  if (type === "image/png") return "png";
  if (type === "image/gif") return "gif";
  return null;
}

export function createLibrary({ dataDir, adapter } = {}) {
  if (!adapter) throw new Error("createLibrary cần adapter");
  const rootDir = dataDir || process.env.VOXLENS_DATA_DIR || path.join(os.homedir(), ".voxlens");
  const libraryFile = path.join(rootDir, "library.json");
  const coversDir = path.join(rootDir, "covers");
  const chaptersDir = path.join(rootDir, "chapters");
  const chapterInflight = new Map();
  let writeTail = Promise.resolve();

  function serialize(task) {
    const run = writeTail.then(task);
    writeTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function readAll() {
    let raw;
    try {
      raw = await fsp.readFile(libraryFile, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { version: 1, stories: [] };
      throw new AppError(500, "Không đọc được dữ liệu thư viện.", "library_read_error");
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new AppError(500, "Dữ liệu thư viện bị hỏng, không đọc được.", "library_read_error");
    }
    if (!data || !Array.isArray(data.stories)) {
      throw new AppError(500, "Dữ liệu thư viện không hợp lệ.", "library_read_error");
    }
    return data;
  }

  async function writeAll(data) {
    await fsp.mkdir(rootDir, { recursive: true });
    const tempFile = `${libraryFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tempFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      await fsp.rename(tempFile, libraryFile);
    } catch (err) {
      await fsp.rm(tempFile, { force: true }).catch(() => {});
      throw new AppError(500, "Không ghi được dữ liệu thư viện.", "library_write_error");
    }
  }

  async function writeCover(storyId, bytes, contentType) {
    const ext = extensionForType(contentType);
    if (!ext) throw new AppError(502, "Ảnh bìa có định dạng không hỗ trợ.", "cover_invalid");
    if (!bytes?.length) throw new AppError(502, "Ảnh bìa rỗng.", "cover_invalid");
    await fsp.mkdir(coversDir, { recursive: true });
    const fileName = `${crypto.createHash("sha1").update(storyId).digest("hex")}.${ext}`;
    const target = path.join(coversDir, fileName);
    const tempFile = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tempFile, bytes);
      await fsp.rename(tempFile, target);
    } catch {
      await fsp.rm(tempFile, { force: true }).catch(() => {});
      throw new AppError(500, "Không lưu được ảnh bìa.", "cover_write_error");
    }
    return fileName;
  }

  function coverUrlFor(story) {
    return story.coverFile ? `/api/library/stories/${encodeURIComponent(story.id)}/cover` : null;
  }

  function toSummary(story) {
    return {
      id: story.id,
      source: story.source || "truyenfull",
      title: story.title,
      author: story.author || "",
      description: story.description || "",
      status: story.status || "",
      cover: coverUrlFor(story),
      totalChapters: Array.isArray(story.chapters) ? story.chapters.length : 0,
      progress: story.progress || null,
      progressRev: story.progressRev || 0,
      prefs: story.prefs || null,
      addedAt: story.addedAt || null,
      updatedAt: story.updatedAt || null,
      lastCheckedAt: story.lastCheckedAt || null,
    };
  }

  function toDetail(story) {
    return {
      ...toSummary(story),
      sourceUrl: story.sourceUrl,
      chapters: (story.chapters || []).map((chapter, index) => ({
        id: chapter.id,
        position: chapter.position ?? index + 1,
        number: chapter.number ?? null,
        title: chapter.title,
        url: chapter.url,
      })),
    };
  }

  function prepareStoryUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      throw new AppError(400, "Hãy dán link trang giới thiệu truyện.", "invalid_url");
    }
    if (rawUrl.length > 2048) throw new AppError(400, "Link truyện quá dài.", "invalid_url");
    const canonicalUrl = adapter.canonicalizeStoryUrl(rawUrl.trim());
    const storyId = adapter.storyIdFromUrl(canonicalUrl);
    return { canonicalUrl, storyId };
  }

  async function list() {
    const data = await readAll();
    return [...data.stories]
      .sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")))
      .map(toSummary);
  }

  async function getDetail(storyId) {
    const data = await readAll();
    const story = data.stories.find((item) => item.id === storyId);
    return story ? toDetail(story) : null;
  }

  async function getCover(storyId) {
    const data = await readAll();
    const story = data.stories.find((item) => item.id === storyId);
    if (!story?.coverFile) return null;
    const fileName = path.basename(story.coverFile);
    const ext = path.extname(fileName).slice(1).toLowerCase();
    const contentType = COVER_TYPES[ext];
    if (!contentType) return null;
    try {
      const bytes = await fsp.readFile(path.join(coversDir, fileName));
      return { bytes, contentType };
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw new AppError(500, "Không đọc được ảnh bìa.", "cover_read_error");
    }
  }

  function importPrepared(prepared, options = {}) {
    return serialize(async () => {
      const data = await readAll();
      const existing = data.stories.find((item) => item.id === prepared.storyId);
      if (existing) return { existed: true, story: toDetail(existing) };

      const result = await adapter.loadStory(prepared.canonicalUrl, options);
      if (!result?.story || result.story.id !== prepared.storyId) {
        throw new AppError(502, "Dữ liệu truyện trả về không hợp lệ.", "adapter_error");
      }
      if (!Array.isArray(result.chapters) || !result.chapters.length) {
        throw new AppError(502, "Truyện không có chương nào để lưu.", "adapter_error");
      }

      let coverFile = null;
      if (result.cover?.bytes?.length) {
        coverFile = await writeCover(prepared.storyId, result.cover.bytes, result.cover.contentType);
      }
      const now = new Date().toISOString();
      const story = {
        id: prepared.storyId,
        source: result.story.source || adapter.id || "truyenfull",
        sourceUrl: result.story.sourceUrl || prepared.canonicalUrl,
        title: result.story.title,
        author: result.story.author || "",
        description: result.story.description || "",
        status: result.story.status || "",
        coverSourceUrl: result.story.coverUrl || null,
        coverFile,
        chapters: result.chapters.map((chapter, index) => ({
          id: chapter.id,
          position: chapter.position ?? index + 1,
          number: chapter.number ?? null,
          title: chapter.title,
          url: chapter.url,
        })),
        addedAt: now,
        updatedAt: now,
        lastCheckedAt: now,
      };
      data.stories.push(story);
      await writeAll(data);
      return { existed: false, story: toDetail(story) };
    });
  }

  function chapterCacheFile(storyId, chapterId) {
    const name = crypto.createHash("sha1").update(`${storyId}|${chapterId}`).digest("hex");
    return path.join(chaptersDir, `${name}.json`);
  }

  async function readChapterCache(storyId, chapterId) {
    let data;
    try {
      data = JSON.parse(await fsp.readFile(chapterCacheFile(storyId, chapterId), "utf8"));
    } catch {
      return null;
    }
    if (
      !data ||
      data.version !== SEGMENT_PIPELINE_VERSION ||
      data.storyId !== storyId ||
      data.chapterId !== chapterId ||
      typeof data.title !== "string" ||
      !Array.isArray(data.paragraphs) ||
      !Array.isArray(data.segments) ||
      typeof data.text !== "string"
    ) {
      return null;
    }
    return data;
  }

  async function loadChapterContent(storyId, chapterId) {
    const data = await readAll();
    const story = data.stories.find((item) => item.id === storyId);
    if (!story) throw new AppError(404, "Không tìm thấy truyện trong thư viện.", "not_found");
    const chapter = (story.chapters || []).find((c) => c.id === chapterId);
    if (!chapter) throw new AppError(404, "Không tìm thấy chương trong truyện.", "not_found");
    if (typeof adapter.loadChapter !== "function") {
      throw new AppError(500, "Adapter chưa hỗ trợ đọc chương.", "adapter_error");
    }
    const cacheKey = `${storyId}|${chapterId}`;
    const cached = await readChapterCache(storyId, chapterId);
    if (cached) return cached;
    if (chapterInflight.has(cacheKey)) return chapterInflight.get(cacheKey);

    const task = (async () => {
      let loaded;
      try {
        loaded = await adapter.loadChapter(chapter.url);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(502, `Không tải được nội dung chương: ${err?.message || "lỗi không rõ"}.`, "chapter_fetch_error");
      }
      const cleaned = typeof loaded === "string" ? { title: "", paragraphs: [loaded] } : loaded;
      if (!cleaned || !Array.isArray(cleaned.paragraphs) || !cleaned.paragraphs.length) {
        throw new AppError(502, "Nội dung chương rỗng hoặc không hợp lệ.", "chapter_empty");
      }
      const paragraphs = cleaned.paragraphs.map((p) => String(p || "").trim()).filter(Boolean);
      const { text, segments } = buildSegments(paragraphs);
      if (!segments.length) throw new AppError(502, "Nội dung chương rỗng hoặc không hợp lệ.", "chapter_empty");
      const record = {
        version: SEGMENT_PIPELINE_VERSION,
        storyId,
        chapterId,
        title: cleaned.title || chapter.title || "",
        paragraphs,
        text,
        segments,
        fetchedAt: new Date().toISOString(),
      };
      await fsp.mkdir(chaptersDir, { recursive: true });
      const target = chapterCacheFile(storyId, chapterId);
      const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        await fsp.writeFile(temp, JSON.stringify(record), "utf8");
        await fsp.rename(temp, target);
      } catch (err) {
        await fsp.rm(temp, { force: true }).catch(() => {});
        throw new AppError(500, "Không lưu được nội dung chương.", "chapter_write_error");
      }
      return record;
    })();
    chapterInflight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      chapterInflight.delete(cacheKey);
    }
  }

  function emptyProgress() {
    return {
      lastChapterId: null,
      lastChapterPosition: 0,
      charOffset: 0,
      readThroughPosition: 0,
      chapters: {},
    };
  }

  function normalizeProgress(input, story) {
    const bad = (message) => new AppError(400, message, "invalid_progress");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("Dữ liệu tiến trình không hợp lệ.");
    const chapterIds = new Set((story.chapters || []).map((c) => c.id));
    const total = (story.chapters || []).length;
    const isCount = (v) => Number.isInteger(v) && v >= 0;
    const lastChapterId = input.lastChapterId ?? null;
    if (lastChapterId !== null && !chapterIds.has(lastChapterId)) throw bad("Chương đang đọc không thuộc truyện.");
    const lastChapterPosition = input.lastChapterPosition ?? 0;
    const charOffset = input.charOffset ?? 0;
    const readThroughPosition = input.readThroughPosition ?? 0;
    if (!isCount(lastChapterPosition) || lastChapterPosition > total) throw bad("Vị trí chương không hợp lệ.");
    if (!isCount(charOffset) || charOffset > 10_000_000) throw bad("Vị trí ký tự không hợp lệ.");
    if (!isCount(readThroughPosition) || readThroughPosition > total) throw bad("Mốc chương đã đọc không hợp lệ.");
    const rawChapters = input.chapters ?? {};
    if (!rawChapters || typeof rawChapters !== "object" || Array.isArray(rawChapters)) throw bad("Dữ liệu chương không hợp lệ.");
    const chapters = {};
    const keys = Object.keys(rawChapters);
    if (keys.length > total) throw bad("Dữ liệu chương không hợp lệ.");
    for (const id of keys) {
      if (!chapterIds.has(id)) throw bad("Tiến trình có chương không thuộc truyện.");
      const entry = rawChapters[id];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad("Dữ liệu chương không hợp lệ.");
      const offset = entry.charOffset ?? 0;
      if (!isCount(offset) || offset > 10_000_000) throw bad("Vị trí ký tự không hợp lệ.");
      const heard = entry.heard ?? {};
      if (!heard || typeof heard !== "object" || Array.isArray(heard)) throw bad("Dữ liệu nghe không hợp lệ.");
      const heardKeys = Object.keys(heard);
      if (heardKeys.length > 20_000) throw bad("Dữ liệu nghe quá lớn.");
      const cleanHeard = {};
      for (const k of heardKeys) {
        if (!/^\d{1,9}$/.test(k)) throw bad("Khoá dữ liệu nghe không hợp lệ.");
        const v = heard[k];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) throw bad("Tỉ lệ nghe không hợp lệ.");
        if (v > 0) cleanHeard[k] = Math.round(v * 10000) / 10000;
      }
      chapters[id] = { charOffset: offset, heard: cleanHeard };
    }
    return { lastChapterId, lastChapterPosition, charOffset, readThroughPosition, chapters };
  }

  async function getProgress(storyId) {
    const data = await readAll();
    const story = data.stories.find((item) => item.id === storyId);
    if (!story) throw new AppError(404, "Không tìm thấy truyện trong thư viện.", "not_found");
    return { rev: story.progressRev || 0, progress: story.progress || null };
  }

  function updateProgress(storyId, rev, input) {
    return serialize(async () => {
      const data = await readAll();
      const story = data.stories.find((item) => item.id === storyId);
      if (!story) throw new AppError(404, "Không tìm thấy truyện trong thư viện.", "not_found");
      const currentRev = story.progressRev || 0;
      // So sánh phiên bản: tab cũ (rev thấp hơn) không được ghi đè tiến trình mới.
      if (!Number.isInteger(rev) || rev !== currentRev) {
        return { conflict: true, rev: currentRev, progress: story.progress || null };
      }
      const progress = normalizeProgress(input, story);
      story.progress = progress;
      story.progressRev = currentRev + 1;
      await writeAll(data);
      return { conflict: false, rev: story.progressRev, progress };
    });
  }

  function normalizePrefs(input, existing = null) {
    const bad = (message) => new AppError(400, message, "invalid_prefs");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw bad("Dữ liệu tuỳ chọn không hợp lệ.");
    }
    const next = { ...(existing || {}) };
    if (input.voice !== undefined) {
      if (input.voice === null) {
        delete next.voice;
      } else {
        // Xác thực theo danh sách giọng hợp lệ của tts-policy.
        resolveVoiceSpec(input.voice);
        next.voice = input.voice;
      }
    }
    if (input.speed !== undefined) {
      if (input.speed === null) {
        delete next.speed;
      } else {
        const s = Number(input.speed);
        if (!Number.isFinite(s) || s < 0.5 || s > 3) {
          throw bad("Tốc độ đọc không hợp lệ (0.5–3).");
        }
        next.speed = Math.round(s * 100) / 100;
      }
    }
    return next;
  }

  function updatePrefs(storyId, input) {
    return serialize(async () => {
      const data = await readAll();
      const story = data.stories.find((item) => item.id === storyId);
      if (!story) throw new AppError(404, "Không tìm thấy truyện trong thư viện.", "not_found");
      const prefs = normalizePrefs(input, story.prefs);
      story.prefs = prefs;
      await writeAll(data);
      return { prefs };
    });
  }

  function refreshStory(storyId, options = {}) {
    return serialize(async () => {
      const data = await readAll();
      const story = data.stories.find((item) => item.id === storyId);
      if (!story) throw new AppError(404, "Không tìm thấy truyện trong thư viện.", "not_found");
      if (typeof adapter.loadNewChapters !== "function") {
        throw new AppError(500, "Adapter chưa hỗ trợ cập nhật chương mới.", "adapter_error");
      }
      const existing = Array.isArray(story.chapters) ? story.chapters : [];
      const result = await adapter.loadNewChapters(story.sourceUrl, existing, options);
      const existingIds = new Set(existing.map((c) => c.id));
      const added = [];
      for (const ch of result?.newChapters || []) {
        if (!ch || !ch.id || existingIds.has(ch.id)) continue;
        existingIds.add(ch.id);
        added.push({
          id: ch.id,
          position: existing.length + added.length + 1,
          number: ch.number ?? null,
          title: ch.title,
          url: ch.url,
        });
      }
      const now = new Date().toISOString();
      if (added.length) {
        story.chapters = [...existing, ...added];
        story.updatedAt = now;
      }
      if (result?.story?.status && result.story.status !== story.status) {
        story.status = result.story.status;
        story.updatedAt = now;
      }
      story.lastCheckedAt = now;
      await writeAll(data);
      return {
        addedCount: added.length,
        newChapters: added,
        totalChapters: (story.chapters || []).length,
        status: story.status || "",
        lastCheckedAt: now,
        checkedPages: result?.checkedPages ?? 1,
        totalPages: result?.totalPages ?? 1,
        story: toDetail(story),
      };
    });
  }

  return {
    dataDir: rootDir,
    prepareStoryUrl,
    list,
    getDetail,
    getCover,
    importPrepared,
    refreshStory,
    loadChapterContent,
    getProgress,
    updateProgress,
    updatePrefs,
  };
}
