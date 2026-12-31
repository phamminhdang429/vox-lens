import { AppError } from "../lib/errors.mjs";
import { safeFetch } from "../lib/safe-fetch.mjs";

export const ADAPTER_ID = "truyenfull";
export const STORY_HOSTS = new Set(["truyenfull.live", "www.truyenfull.live"]);
export const COVER_HOSTS = new Set(["truyenfull.live", "www.truyenfull.live", "static.truyenfull.live"]);
export const PAGE_DELAY_MS = 650;
export const RETRY_DELAYS_MS = [1000, 2000];
const REQUEST_TIMEOUT_MS = 15000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const CANONICAL_ORIGIN = "https://truyenfull.live";

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

export function decodeHtml(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function stripTags(html) {
  return decodeHtml(String(html).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function metaContent(html, attr, value) {
  const re = new RegExp(`<meta\\b[^>]*\\b${attr}=["']${value}["'][^>]*\\bcontent=["']([^"']*)["'][^>]*>`, "i");
  const reverse = new RegExp(`<meta\\b[^>]*\\bcontent=["']([^"']*)["'][^>]*\\b${attr}=["']${value}["'][^>]*>`, "i");
  const match = re.exec(html) || reverse.exec(html);
  return match ? decodeHtml(match[1]).trim() : "";
}

function findBookJsonLd(html) {
  const re = /<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(re)) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (item && item["@type"] === "Book") return item;
        if (item && Array.isArray(item["@graph"])) {
          const found = item["@graph"].find((g) => g && g["@type"] === "Book");
          if (found) return found;
        }
      }
    } catch {
      /* thử script JSON-LD tiếp theo */
    }
  }
  return null;
}

function extractInnerDiv(html, startIndex, openTagLength) {
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = startIndex + openTagLength;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html))) {
    if (match[0].startsWith("</")) depth--;
    else depth++;
    if (depth === 0) return { inner: html.slice(startIndex + openTagLength, match.index), end: match.index + match[0].length };
  }
  return null;
}

function extractById(html, id) {
  const openRe = new RegExp(`<div\\b[^>]*\\bid=["']${id}["'][^>]*>`, "i");
  const match = openRe.exec(html);
  if (!match) return null;
  return extractInnerDiv(html, match.index, match[0].length);
}

function blockedError() {
  return new AppError(
    502,
    "Trang nguồn đang chặn truy cập tự động hoặc yêu cầu xác minh. VoxLens không vượt qua chặn.",
    "source_blocked",
  );
}

function isBlockedHtml(html) {
  return /Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare|cf-browser-verification|cf-chl-/i.test(html);
}

function parseTotalPages(html) {
  const pagination = /<ul\b[^>]*\bclass=["'][^"']*\bpagination\b[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i.exec(html);
  if (!pagination) return 1;
  let max = 1;
  for (const match of pagination[1].matchAll(/\/trang-(\d+)\/?/gi)) {
    const page = Number(match[1]);
    if (Number.isInteger(page) && page > max) max = page;
  }
  return max;
}

export function canonicalizeStoryUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new AppError(400, "Link truyện không hợp lệ.", "invalid_url");
  }
  if (url.username || url.password) {
    throw new AppError(400, "Link truyện không hợp lệ: không được chứa thông tin đăng nhập.", "invalid_url");
  }
  if (!STORY_HOSTS.has(url.hostname.toLowerCase())) {
    throw new AppError(400, "Chưa hỗ trợ trang này. Hiện chỉ hỗ trợ truyenfull.live.", "unsupported_site");
  }
  if (!["http:", "https:"].includes(url.protocol) || (url.port && url.port !== "80" && url.port !== "443")) {
    throw new AppError(400, "Link truyện không hợp lệ.", "invalid_url");
  }
  const match = /^\/([a-z0-9-]+)\/(?:trang-\d+\/?)?$/i.exec(url.pathname);
  if (!match) {
    if (/\/chuong-[^/]+\/?$/i.test(url.pathname)) {
      throw new AppError(400, "Hãy dán link trang giới thiệu truyện, không phải link chương.", "invalid_url");
    }
    throw new AppError(400, "Link không phải trang giới thiệu truyện của truyenfull.live.", "invalid_url");
  }
  return `${CANONICAL_ORIGIN}/${match[1].toLowerCase()}/`;
}

export function storyIdFromUrl(canonicalUrl) {
  let pathname;
  try {
    pathname = new URL(canonicalUrl).pathname;
  } catch {
    throw new AppError(400, "Link truyện không hợp lệ.", "invalid_url");
  }
  const match = /^\/([a-z0-9-]+)\/$/i.exec(pathname);
  if (!match) throw new AppError(400, "Link truyện không hợp lệ.", "invalid_url");
  return `${ADAPTER_ID}:${match[1].toLowerCase()}`;
}

export function chapterId(storyId, href) {
  let pathname;
  try {
    pathname = new URL(href, `${CANONICAL_ORIGIN}/`).pathname;
  } catch {
    throw new AppError(502, "Link chương không hợp lệ.", "chapter_parse_error");
  }
  const segment = pathname.split("/").filter(Boolean).pop() || "";
  if (!/^chuong-[^/]+$/i.test(segment)) {
    throw new AppError(502, "Link chương không hợp lệ.", "chapter_parse_error");
  }
  return `${storyId}:${segment.toLowerCase()}`;
}

export function parseStoryPage(html, sourceUrl) {
  if (typeof html !== "string" || !html.trim()) {
    throw new AppError(502, "Trang giới thiệu truyện rỗng.", "story_parse_error");
  }
  if (isBlockedHtml(html)) throw blockedError();
  if (!/id=["']list-chapter["']/i.test(html)) {
    throw new AppError(
      502,
      "Không đọc được trang giới thiệu truyện (cấu trúc trang có thể đã thay đổi).",
      "story_parse_error",
    );
  }
  const canonicalUrl = canonicalizeStoryUrl(sourceUrl);
  const storyId = storyIdFromUrl(canonicalUrl);
  const book = findBookJsonLd(html) || {};

  const title =
    (typeof book.name === "string" && book.name.trim()) || stripTags((/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || "");
  if (!title) {
    throw new AppError(502, "Không tìm thấy tên truyện trên trang giới thiệu.", "story_parse_error");
  }

  let author = "";
  if (Array.isArray(book.author)) {
    author = book.author
      .map((item) => (typeof item === "string" ? item : item?.name))
      .filter(Boolean)
      .join(", ");
  } else if (book.author && typeof book.author === "object" && book.author.name) {
    author = String(book.author.name);
  } else if (typeof book.author === "string") {
    author = book.author;
  }

  const description =
    (typeof book.description === "string" && book.description.trim()) ||
    metaContent(html, "name", "description") ||
    metaContent(html, "property", "og:description");

  let status = typeof book.creativeWorkStatus === "string" ? book.creativeWorkStatus.trim() : "";
  if (!status) {
    const infoText = stripTags(html);
    const match = /Trạng thái:\s*(Full|Hoàn thành|Đang ra|Đang viết)/i.exec(infoText);
    if (match) status = match[1];
  }

  let expectedChapterCount = null;
  const props = Array.isArray(book.additionalProperty) ? book.additionalProperty : [book.additionalProperty];
  for (const prop of props) {
    if (prop && /^Số chương$/i.test(String(prop.name || ""))) {
      const count = Number(prop.value);
      if (Number.isInteger(count) && count > 0) expectedChapterCount = count;
    }
  }

  let coverUrl = metaContent(html, "property", "og:image") || (typeof book.image === "string" ? book.image : "");
  if (!coverUrl) {
    const bookBlock = /<div\b[^>]*\bclass=["'][^"']*\bbook\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
    if (bookBlock) {
      const img = /<img\b[^>]*\bsrc=["']([^"']+)["']/i.exec(bookBlock[1]);
      if (img) coverUrl = decodeHtml(img[1]);
    }
  }
  coverUrl = coverUrl.trim() || null;
  if (coverUrl) {
    try {
      const resolved = new URL(coverUrl, canonicalUrl);
      coverUrl = COVER_HOSTS.has(resolved.hostname.toLowerCase()) ? resolved.toString() : null;
    } catch {
      coverUrl = null;
    }
  }

  return {
    id: storyId,
    source: ADAPTER_ID,
    sourceUrl: canonicalUrl,
    title: String(title).trim(),
    author: String(author).trim(),
    description: String(description || "").trim(),
    status: String(status || "").trim(),
    coverUrl,
    totalPages: parseTotalPages(html),
    expectedChapterCount,
  };
}

export function parseChapterList(html, sourceUrl, storyId) {
  if (isBlockedHtml(html)) throw blockedError();
  const canonicalUrl = canonicalizeStoryUrl(sourceUrl);
  const slug = new URL(canonicalUrl).pathname.split("/").filter(Boolean)[0];
  const listContainer = extractById(html, "list-chapter");
  if (!listContainer) {
    throw new AppError(502, "Không đọc được danh sách chương (cấu trúc trang có thể đã thay đổi).", "list_parse_error");
  }
  const chapterPathRe = new RegExp(`^/${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/chuong-([^/]+?)/?$`, "i");
  const seen = new Set();
  const chapters = [];
  const anchorRe = /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of listContainer.inner.matchAll(anchorRe)) {
    const href = decodeHtml(match[1]).trim();
    let parsed;
    try {
      parsed = new URL(href, canonicalUrl);
    } catch {
      continue;
    }
    const pathMatch = chapterPathRe.exec(parsed.pathname);
    if (!pathMatch) continue;
    const segment = `chuong-${pathMatch[1]}`;
    const key = segment.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const title = stripTags(match[2]);
    const numberMatch = /^Chương\s+(\d+)\b/i.exec(title);
    const number = numberMatch ? Number(numberMatch[1]) : /^\d+$/.test(pathMatch[1]) ? Number(pathMatch[1]) : null;
    chapters.push({
      id: `${storyId}:${key}`,
      number: Number.isInteger(number) ? number : null,
      title: title || `Chương ${number ?? chapters.length + 1}`,
      url: `${CANONICAL_ORIGIN}/${slug}/${segment}/`,
    });
  }
  return chapters;
}

const PROMO_PATTERN =
  /[ \t]*(?:Bạn đang đọc truyện(?: được copy)? tại|Truyện copy tại)[ \t]+Truyện FULL\.?[ \t]*(?=\n|$)/gimu;

function removeAdsDivs(inner) {
  const openRe = /<div\b[^>]*\bid=["']ads-[^"']*["'][^>]*>/gi;
  let result = inner;
  let searchFrom = 0;
  let match;
  while ((match = openRe.exec(result.slice(searchFrom)))) {
    const start = searchFrom + match.index;
    const extracted = extractInnerDiv(result, start, match[0].length);
    if (!extracted) break;
    result = result.slice(0, start) + result.slice(extracted.end);
    searchFrom = start;
    openRe.lastIndex = 0;
  }
  return result;
}

export function cleanChapterHtml(html) {
  if (typeof html !== "string" || !html.trim()) {
    throw new AppError(502, "Nội dung chương rỗng hoặc không hợp lệ.", "chapter_empty");
  }
  const chapter = extractById(html, "chapter-c");
  if (!chapter) {
    throw new AppError(
      502,
      "Không tìm thấy nội dung chương (trang lỗi hoặc cấu trúc trang đã thay đổi).",
      "chapter_parse_error",
    );
  }

  const titleMatch = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]) : "";

  let body = removeAdsDivs(chapter.inner);
  body = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|noscript|svg|form)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div|h[1-6]|li|ul|ol|blockquote|section|article|table|tr|td)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  body = decodeHtml(body)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  body = body.replace(PROMO_PATTERN, "");
  body = body
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (body.length < 20) {
    throw new AppError(502, "Nội dung chương rỗng hoặc quá ngắn để đọc.", "chapter_empty");
  }
  const paragraphs = body
    .split(/\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return { title, text: body, paragraphs };
}

export function parseChapterPage(html) {
  if (isBlockedHtml(html || "")) throw blockedError();
  return cleanChapterHtml(html);
}

function isBlockedResponse(response) {
  return [403, 503].includes(response.status) && isBlockedHtml(String(response.text || ""));
}

async function fetchWithRetry(fetchText, url, { referer, label, finalCode, retryDelaysMs, sleep, shouldAbort }) {
  let attempts = 0;
  let lastStatus = 0;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (shouldAbort?.()) throw new AppError(499, "Đã huỷ tải truyện.", "aborted");
    if (attempt > 0) {
      await sleep(retryDelaysMs[attempt - 1]);
      if (shouldAbort?.()) throw new AppError(499, "Đã huỷ tải truyện.", "aborted");
    }
    attempts++;
    let response;
    try {
      response = await fetchText(url, { referer });
    } catch (err) {
      if (err?.status === 403 || err?.status === 404 || err?.status === 400) throw err;
      continue;
    }
    lastStatus = response.status;
    if (response.status === 200) return response;
    if (isBlockedResponse(response)) {
      throw new AppError(
        403,
        "Trang nguồn đang chặn truy cập tự động (Cloudflare). VoxLens không vượt qua chặn.",
        "source_blocked",
      );
    }
    if (response.status === 404) {
      throw new AppError(404, `Không tìm thấy ${label} (404).`, "not_found");
    }
    if (![408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
      throw new AppError(502, `Không tải được ${label} (HTTP ${response.status}).`, "upstream_error");
    }
  }
  const suffix = lastStatus ? ` (HTTP cuối: ${lastStatus})` : "";
  const saved = finalCode === "incomplete_list" ? " Chưa lưu truyện." : "";
  throw new AppError(
    502,
    `Không tải được ${label} sau ${attempts} lần thử${suffix}.${saved}`,
    finalCode,
  );
}

function defaultFetchText(url, { referer }) {
  return safeFetch(url, {
    allowedHosts: STORY_HOSTS,
    headers: {
      Referer: referer,
      Accept: "text/html,application/xhtml+xml",
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxBytes: MAX_PAGE_BYTES,
  }).then((response) => ({
    status: response.status,
    contentType: String(response.headers["content-type"] || ""),
    text: response.body.toString("utf8"),
  }));
}

async function defaultFetchBinary(url, { referer }) {
  const response = await safeFetch(url, {
    allowedHosts: COVER_HOSTS,
    headers: {
      Referer: referer,
      Accept: "image/webp,image/png,image/jpeg,image/*;q=0.8",
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxBytes: MAX_COVER_BYTES,
  });
  if (response.status !== 200) {
    throw new AppError(502, `Không tải được ảnh bìa (HTTP ${response.status}).`, "cover_fetch_error");
  }
  const contentType = String(response.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(webp|jpeg|jpg|png|gif)$/.test(contentType) || !response.body.length) {
    throw new AppError(502, "Ảnh bìa trả về không phải ảnh hợp lệ.", "cover_fetch_error");
  }
  return { status: response.status, contentType, bytes: response.body };
}

export async function loadStory(inputUrl, options = {}) {
  const canonicalUrl = canonicalizeStoryUrl(inputUrl);
  const storyId = storyIdFromUrl(canonicalUrl);
  const fetchText = options.fetchText || defaultFetchText;
  const fetchBinary = options.fetchBinary || defaultFetchBinary;
  const sleep =
    options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pageDelayMs = options.pageDelayMs ?? PAGE_DELAY_MS;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const onProgress = options.onProgress || (() => {});
  const shouldAbort = options.shouldAbort;

  onProgress({ phase: "story" });
  const first = await fetchWithRetry(fetchText, canonicalUrl, {
    referer: canonicalUrl,
    label: "trang truyện",
    finalCode: "story_fetch_error",
    retryDelaysMs,
    sleep,
    shouldAbort,
  });
  const story = parseStoryPage(first.text, canonicalUrl);
  const totalPages = story.totalPages;
  const firstChapters = parseChapterList(first.text, canonicalUrl, storyId);
  if (!firstChapters.length) {
    throw new AppError(502, "Trang giới thiệu truyện không có danh sách chương đọc được.", "list_parse_error");
  }
  const chapters = [...firstChapters];
  onProgress({ phase: "list", page: 1, totalPages });

  for (let page = 2; page <= totalPages; page++) {
    await sleep(pageDelayMs);
    if (shouldAbort?.()) throw new AppError(499, "Đã huỷ tải truyện.", "aborted");
    const pageUrl = `${canonicalUrl}trang-${page}/`;
    const response = await fetchWithRetry(fetchText, pageUrl, {
      referer: canonicalUrl,
      label: `trang danh sách ${page}/${totalPages}`,
      finalCode: "incomplete_list",
      retryDelaysMs,
      sleep,
      shouldAbort,
    });
    const pageChapters = parseChapterList(response.text, canonicalUrl, storyId);
    if (!pageChapters.length) {
      throw new AppError(
        502,
        `Trang danh sách ${page}/${totalPages} không có chương nào (cấu trúc trang có thể đã thay đổi).`,
        "incomplete_list",
      );
    }
    chapters.push(...pageChapters);
    onProgress({ phase: "list", page, totalPages });
  }

  const seen = new Set();
  const ordered = [];
  for (const chapter of chapters) {
    if (seen.has(chapter.id)) continue;
    seen.add(chapter.id);
    ordered.push(chapter);
  }
  if (story.expectedChapterCount && ordered.length < story.expectedChapterCount) {
    throw new AppError(
      502,
      `Danh sách chương chưa đầy đủ: mới lấy ${ordered.length}/${story.expectedChapterCount} chương. Chưa lưu truyện.`,
      "incomplete_list",
    );
  }
  ordered.forEach((chapter, index) => {
    chapter.position = index + 1;
  });
  story.chapterCount = ordered.length;

  let cover = null;
  if (story.coverUrl) {
    let response;
    try {
      response = await fetchBinary(story.coverUrl, { referer: canonicalUrl });
    } catch (err) {
      if (err instanceof AppError && err.code === "cover_fetch_error") throw err;
      throw new AppError(502, `Đã tải xong danh sách chương nhưng không tải được ảnh bìa: ${err?.message || "lỗi không rõ"}.`, "cover_fetch_error");
    }
    if (!response || response.status !== 200 || !response.bytes?.length) {
      throw new AppError(
        502,
        `Đã tải xong danh sách chương nhưng không tải được ảnh bìa${response?.status ? ` (HTTP ${response.status})` : ""}.`,
        "cover_fetch_error",
      );
    }
    cover = { bytes: response.bytes, contentType: response.contentType };
  }

  return { story, chapters: ordered, cover };
}

export async function loadNewChapters(inputUrl, existingChapters = [], options = {}) {
  const canonicalUrl = canonicalizeStoryUrl(inputUrl);
  const storyId = storyIdFromUrl(canonicalUrl);
  const fetchText = options.fetchText || defaultFetchText;
  const sleep =
    options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pageDelayMs = options.pageDelayMs ?? PAGE_DELAY_MS;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const shouldAbort = options.shouldAbort;

  const existingIds = new Set((existingChapters || []).map((c) => c.id));
  const first = await fetchWithRetry(fetchText, canonicalUrl, {
    referer: canonicalUrl,
    label: "trang truyện",
    finalCode: "story_fetch_error",
    retryDelaysMs,
    sleep,
    shouldAbort,
  });
  const story = parseStoryPage(first.text, canonicalUrl);
  const totalPages = story.totalPages;
  const firstChapters = parseChapterList(first.text, canonicalUrl, storyId);
  if (!firstChapters.length) {
    throw new AppError(502, "Trang giới thiệu truyện không có danh sách chương đọc được.", "list_parse_error");
  }

  let checkedPages = 1;
  const tailPages = [];
  // Quét ngược từ trang cuối về trước và dừng ngay khi gặp trang đã có chương cũ,
  // tránh phải tải lại toàn bộ hàng chục trang khi truyện ít hoặc không có chương mới.
  for (let page = totalPages; page >= 2; page--) {
    await sleep(pageDelayMs);
    if (shouldAbort?.()) throw new AppError(499, "Đã huỷ cập nhật truyện.", "aborted");
    const pageUrl = `${canonicalUrl}trang-${page}/`;
    const response = await fetchWithRetry(fetchText, pageUrl, {
      referer: canonicalUrl,
      label: `trang danh sách ${page}/${totalPages}`,
      finalCode: "incomplete_list",
      retryDelaysMs,
      sleep,
      shouldAbort,
    });
    const pageChapters = parseChapterList(response.text, canonicalUrl, storyId);
    if (!pageChapters.length) {
      throw new AppError(
        502,
        `Trang danh sách ${page}/${totalPages} không có chương nào (cấu trúc trang có thể đã thay đổi).`,
        "incomplete_list",
      );
    }
    checkedPages++;
    tailPages.push({ page, chapters: pageChapters });
    const hasKnown = pageChapters.some((ch) => existingIds.has(ch.id));
    if (hasKnown) break;
  }

  tailPages.sort((a, b) => a.page - b.page);
  const seen = new Set(existingIds);
  const newChapters = [];
  for (const ch of firstChapters) {
    if (seen.has(ch.id)) continue;
    seen.add(ch.id);
    newChapters.push(ch);
  }
  for (const entry of tailPages) {
    for (const ch of entry.chapters) {
      if (seen.has(ch.id)) continue;
      seen.add(ch.id);
      newChapters.push(ch);
    }
  }
  const basePos = (existingChapters || []).length;
  newChapters.forEach((chapter, index) => {
    chapter.position = basePos + index + 1;
  });

  return { story, newChapters, checkedPages, totalPages };
}

export async function loadChapter(inputUrl, options = {}) {
  let url;
  try {
    url = new URL(String(inputUrl ?? ""));
  } catch {
    throw new AppError(400, "Link chương không hợp lệ.", "invalid_url");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !STORY_HOSTS.has(url.hostname.toLowerCase()) ||
    url.username ||
    url.password ||
    !/^\/[a-z0-9-]+\/chuong-[^/]+\/?$/i.test(url.pathname)
  ) {
    throw new AppError(400, "Link chương không hợp lệ.", "invalid_url");
  }
  const fetchText = options.fetchText || defaultFetchText;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const shouldAbort = options.shouldAbort;
  const canonicalUrl = `${CANONICAL_ORIGIN}${url.pathname.replace(/\/?$/, "/")}`;
  const response = await fetchWithRetry(fetchText, canonicalUrl, {
    referer: `${CANONICAL_ORIGIN}/`,
    label: "nội dung chương",
    finalCode: "chapter_fetch_error",
    retryDelaysMs,
    sleep,
    shouldAbort,
  });
  return parseChapterPage(response.text);
}

export default {
  id: ADAPTER_ID,
  canonicalizeStoryUrl,
  storyIdFromUrl,
  loadStory,
  loadNewChapters,
  loadChapter,
};
