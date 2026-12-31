import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const emptyData = () => ({ progress: {}, history: [], prefs: [] });
const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;

export function mergeSyncData(existing = emptyData(), incoming = emptyData()) {
  const progress = { ...(plainObject(existing.progress) ? existing.progress : {}) };
  if (plainObject(incoming.progress)) {
    for (const [id, item] of Object.entries(incoming.progress)) {
      if (!plainObject(item)) continue;
      const old = progress[id];
      if (!plainObject(old) || numeric(item.updatedAt) > numeric(old.updatedAt)) progress[id] = item;
    }
  }
  const historyByText = new Map();
  for (const item of [...(Array.isArray(existing.history) ? existing.history : []), ...(Array.isArray(incoming.history) ? incoming.history : [])]) {
    if (!plainObject(item) || typeof item.text !== "string" || !item.text.trim()) continue;
    const text = item.text.trim();
    const old = historyByText.get(text);
    if (!old || numeric(item.ts) > numeric(old.ts)) historyByText.set(text, { text, ts: item.ts });
  }
  const history = [...historyByText.values()].sort((a, b) => numeric(b.ts) - numeric(a.ts)).slice(0, 100);
  const prefsByKey = new Map();
  for (const item of [...(Array.isArray(existing.prefs) ? existing.prefs : []), ...(Array.isArray(incoming.prefs) ? incoming.prefs : [])]) {
    if (!plainObject(item) || typeof item.key !== "string") continue;
    const old = prefsByKey.get(item.key);
    if (!old || numeric(item.updatedAt) > numeric(old.updatedAt)) prefsByKey.set(item.key, item);
  }
  return { progress, history, prefs: [...prefsByKey.values()] };
}

export function isSyncTokenValid(expected, provided) {
  if (!expected) return true;
  if (typeof provided !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createSyncStore({ dataDir } = {}) {
  const rootDir = dataDir || process.env.VOXLENS_DATA_DIR || path.join(os.homedir(), ".voxlens");
  const file = path.join(rootDir, "sync.json");
  let tail = Promise.resolve();
  function serialize(task) {
    const run = tail.then(task);
    tail = run.then(() => {}, () => {});
    return run;
  }
  async function read() {
    try {
      const value = JSON.parse(await fsp.readFile(file, "utf8"));
      return { version: 1, revision: Number(value.revision) || 0, updatedAt: value.updatedAt ?? null, data: mergeSyncData(emptyData(), value.data || {}) };
    } catch (err) {
      if (err?.code === "ENOENT") return { version: 1, revision: 0, updatedAt: null, data: emptyData() };
      throw err;
    }
  }
  async function write(snapshot) {
    await fsp.mkdir(rootDir, { recursive: true });
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await fsp.rename(temp, file);
    } catch (err) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      throw err;
    }
  }
  return {
    dataDir: rootDir,
    getSnapshot: () => serialize(read),
    merge: (data) => serialize(async () => {
      const snapshot = await read();
      const next = { version: 1, revision: snapshot.revision + 1, updatedAt: Date.now(), data: mergeSyncData(snapshot.data, data) };
      await write(next);
      return next;
    }),
  };
}
