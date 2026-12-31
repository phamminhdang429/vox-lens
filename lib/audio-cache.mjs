import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { SEGMENT_PIPELINE_VERSION } from "./segments.mjs";

// Bump when segmenting, filtering, encoder or engine parameters change the audio.
export const PIPELINE_VERSION = SEGMENT_PIPELINE_VERSION;
export const DEFAULT_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const sha256 = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");

export function audioCacheKey({ text, engine, voice, config = "", pipelineVersion = PIPELINE_VERSION }) {
  const textHash = sha256(String(text));
  const key = sha256(
    JSON.stringify({ pipeline: pipelineVersion, engine, voice, config, text: textHash }),
  );
  return { key, textHash };
}

// Audio is stored at 1x; playback speed is applied by the browser's playbackRate.
// Every file has a sidecar metadata JSON. Writes/eviction share one lock.
export function createAudioCache({ dir, maxBytes = DEFAULT_CACHE_MAX_BYTES } = {}) {
  if (!dir) throw new Error("createAudioCache cần thư mục cache");
  const pinFile = path.join(dir, "pinned.json");
  // Nhóm ghim bền (chương đã "chuẩn bị trước"): LRU không được xoá khi chưa nghe.
  const pinGroups = new Map();
  const transientPinned = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(pinFile, "utf8"));
    for (const [id, group] of Object.entries(raw?.groups || {})) {
      const keys = Array.isArray(group) ? group : group?.keys;
      if (Array.isArray(keys) && keys.length) {
        pinGroups.set(id, {
          ...(group && typeof group === "object" && !Array.isArray(group) ? group : {}),
          storyId: group?.storyId || "",
          chapterId: group?.chapterId || "",
          keys: [...new Set(keys.filter((k) => typeof k === "string" && k))],
        });
      }
    }
  } catch {
    /* chưa có hoặc hỏng: bắt đầu danh sách ghim trống */
  }
  const pinned = new Set();
  function rebuildPinned() {
    pinned.clear();
    for (const key of transientPinned) pinned.add(key);
    for (const group of pinGroups.values()) for (const key of group.keys) pinned.add(key);
  }
  rebuildPinned();
  const inflight = new Map();
  let lockTail = Promise.resolve();

  function withLock(task) {
    const run = lockTail.then(task);
    lockTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  const mp3Path = (key) => path.join(dir, `${key}.mp3`);
  const metaPath = (key) => path.join(dir, `${key}.json`);

  async function removeFiles(key) {
    await fsp.rm(mp3Path(key), { force: true }).catch(() => {});
    await fsp.rm(metaPath(key), { force: true }).catch(() => {});
  }

  async function readValidated(spec) {
    const { key, textHash } = audioCacheKey(spec);
    const engine = String(spec.engine || "");
    const voice = String(spec.voice || "");
    const config = String(spec.config || "");
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(metaPath(key), "utf8"));
    } catch {
      return null;
    }
    const validMeta =
      meta &&
      meta.version === 1 &&
      meta.key === key &&
      meta.pipelineVersion === (spec.pipelineVersion || PIPELINE_VERSION) &&
      meta.engine === engine &&
      meta.voice === voice &&
      meta.config === config &&
      meta.textHash === textHash &&
      Number.isFinite(meta.durationMs) &&
      meta.durationMs > 0 &&
      Number.isInteger(meta.bytes) &&
      meta.bytes > 0;
    if (!validMeta) {
      if (!pinned.has(key)) await removeFiles(key);
      return null;
    }
    let bytes;
    try {
      bytes = await fsp.readFile(mp3Path(key));
    } catch {
      if (!pinned.has(key)) await removeFiles(key);
      return null;
    }
    if (bytes.length !== meta.bytes) {
      if (!pinned.has(key)) await removeFiles(key);
      return null;
    }
    return {
      key,
      textHash,
      engine,
      voice,
      config,
      pipelineVersion: meta.pipelineVersion,
      durationMs: meta.durationMs,
      bytes,
      cached: true,
    };
  }

  async function read(spec) {
    const entry = await readValidated(spec);
    if (!entry) return null;
    const now = new Date();
    await fsp.utimes(mp3Path(entry.key), now, now).catch(() => {});
    return entry;
  }

  async function evict() {
    let names;
    try {
      names = (await fsp.readdir(dir)).filter((n) => n.endsWith(".mp3"));
    } catch {
      return;
    }
    const entries = [];
    let total = 0;
    for (const name of names) {
      const key = name.slice(0, -4);
      try {
        const st = await fsp.stat(path.join(dir, name));
        total += st.size;
        entries.push({ key, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* file vừa bị xoá */
      }
    }
    if (total <= maxBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= maxBytes) break;
      if (pinned.has(entry.key)) continue;
      await removeFiles(entry.key);
      total -= entry.size;
    }
  }

  async function put(spec, { bytes, durationMs, synthMs = 0, queueWaitMs = 0 }) {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error("Audio rỗng");
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error("Thời lượng audio không hợp lệ");
    const { key, textHash } = audioCacheKey(spec);
    const engine = String(spec.engine || "");
    const voice = String(spec.voice || "");
    const config = String(spec.config || "");
    const pipelineVersion = spec.pipelineVersion || PIPELINE_VERSION;
    return withLock(async () => {
      await fsp.mkdir(dir, { recursive: true });
      const stamp = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
      const tempMp3 = `${mp3Path(key)}.${stamp}.tmp`;
      const tempMeta = `${metaPath(key)}.${stamp}.tmp`;
      const meta = {
        version: 1,
        key,
        pipelineVersion,
        engine,
        voice,
        config,
        textHash,
        durationMs: Math.round(durationMs),
        bytes: bytes.length,
        createdAt: new Date().toISOString(),
      };
      try {
        await fsp.writeFile(tempMp3, bytes);
        await fsp.writeFile(tempMeta, JSON.stringify(meta));
        await fsp.rename(tempMp3, mp3Path(key));
        await fsp.rename(tempMeta, metaPath(key));
      } catch (err) {
        await fsp.rm(tempMp3, { force: true }).catch(() => {});
        await fsp.rm(tempMeta, { force: true }).catch(() => {});
        throw err;
      }
      try {
        await evict();
      } catch {
        /* eviction lỗi không làm hỏng file vừa tạo */
      }
      return {
        key,
        textHash,
        engine,
        voice,
        pipelineVersion,
        durationMs: meta.durationMs,
        bytes,
        cached: false,
        synthMs: Number.isFinite(synthMs) ? Math.max(0, Math.round(synthMs)) : 0,
        queueWaitMs: Number.isFinite(queueWaitMs) ? Math.max(0, Math.round(queueWaitMs)) : 0,
      };
    });
  }

  function getOrCreate(spec, generator) {
    const { key } = audioCacheKey(spec);
    const existing = inflight.get(key);
    if (existing) {
      // Chờ chung tiến trình tạo; đoạn đang bay không được ghi cache lần nữa.
      return existing.then((entry) => ({ ...entry, cached: true }));
    }
    const run = (async () => {
      const hit = await readValidated(spec);
      if (hit) {
        const now = new Date();
        await fsp.utimes(mp3Path(hit.key), now, now).catch(() => {});
        return hit;
      }
      const generated = await generator();
      return put(spec, generated);
    })();
    inflight.set(key, run);
    return run.finally(() => {
      if (inflight.get(key) === run) inflight.delete(key);
    });
  }

  async function persistPins() {
    await fsp.mkdir(dir, { recursive: true });
    const stamp = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    const tmp = `${pinFile}.${stamp}.tmp`;
    const groups = {};
    for (const [id, g] of pinGroups) groups[id] = { ...g, keys: g.keys };
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, groups }));
    await fsp.rename(tmp, pinFile);
  }

  function pin(key) {
    if (!key) return;
    transientPinned.add(key);
    rebuildPinned();
  }

  function unpin(key) {
    transientPinned.delete(key);
    rebuildPinned();
  }

  // Ghim nhóm file của một chương để LRU bỏ qua cho tới khi chương được nghe xong.
  function pinGroup(id, keys, meta = {}) {
    return withLock(async () => {
      const existing = pinGroups.get(id);
      const all = new Set([...(existing?.keys || []), ...(keys || [])].filter(Boolean));
      pinGroups.set(id, {
        ...(existing || {}),
        ...meta,
        storyId: meta.storyId || existing?.storyId || "",
        chapterId: meta.chapterId || existing?.chapterId || "",
        keys: [...all],
      });
      rebuildPinned();
      await persistPins();
    });
  }

  function unpinGroup(id) {
    return withLock(async () => {
      if (!pinGroups.has(id)) return false;
      pinGroups.delete(id);
      rebuildPinned();
      await persistPins();
      return true;
    });
  }

  function listPinGroups() {
    return [...pinGroups.entries()].map(([id, g]) => ({ id, ...g }));
  }

  async function stats() {
    const files = await fsp.readdir(dir).catch(() => []);
    let totalBytes = 0;
    let audioFiles = 0;
    for (const name of files) {
      if (!name.endsWith(".mp3")) continue;
      const st = await fsp.stat(path.join(dir, name)).catch(() => null);
      if (!st) continue;
      audioFiles++;
      totalBytes += st.size;
    }
    return { dir, maxBytes, audioFiles, totalBytes, pinned: [...pinned] };
  }

  return {
    dir,
    maxBytes,
    keyFor: audioCacheKey,
    read,
    put,
    getOrCreate,
    evict: () => withLock(evict),
    pin,
    unpin,
    pinGroup,
    unpinGroup,
    listPinGroups,
    isPinned: (key) => pinned.has(key),
    stats,
  };
}
