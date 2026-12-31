import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSyncStore, isSyncTokenValid, mergeSyncData } from "../lib/sync.mjs";

test("sync merge keeps latest progress, deduplicates/caps history, and keeps latest prefs", () => {
  const history = Array.from({ length: 105 }, (_, i) => ({ text: `entry ${i}`, ts: i }));
  const result = mergeSyncData({
    progress: { s: { chapterIdx: 1, updatedAt: 5 } },
    history: [{ text: " same ", ts: 4 }, ...history],
    prefs: [{ key: "theme", value: "old", updatedAt: 5 }],
    ignored: true,
  }, {
    progress: { s: { chapterIdx: 2, updatedAt: 6 }, older: { chapterIdx: 1, updatedAt: 1 } },
    history: [{ text: "same", ts: 9 }, { text: "  ", ts: 50 }],
    prefs: [{ key: "theme", value: "new", updatedAt: 6 }, { key: "font", value: 2, updatedAt: 1 }, { value: 3 }],
    ignored: "dropped",
  });
  assert.equal(result.progress.s.chapterIdx, 2);
  assert.equal(result.history.length, 100);
  assert.equal(result.history.find((item) => item.text === "same").ts, 9);
  assert.ok(result.history.every((item, index, items) => index === 0 || items[index - 1].ts >= item.ts));
  assert.equal(result.prefs.find((item) => item.key === "theme").value, "new");
  assert.deepEqual(Object.keys(result).sort(), ["history", "prefs", "progress"]);
});

test("sync store persists canonical snapshots and reads them back", async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "voxlens-sync-"));
  const store = createSyncStore({ dataDir });
  const initial = await store.getSnapshot();
  assert.deepEqual(initial, { version: 1, revision: 0, updatedAt: null, data: { progress: {}, history: [], prefs: [] } });
  const saved = await store.merge({ progress: {}, history: [{ text: "hello", ts: 10 }], prefs: [], extra: true });
  assert.equal(saved.revision, 1);
  const reloaded = await createSyncStore({ dataDir }).getSnapshot();
  assert.deepEqual(reloaded, saved);
  const raw = JSON.parse(await fsp.readFile(path.join(dataDir, "sync.json"), "utf8"));
  assert.equal(raw.version, 1);
  assert.deepEqual(Object.keys(raw.data).sort(), ["history", "prefs", "progress"]);
});

test("sync token validation accepts unset tokens and checks configured tokens", () => {
  assert.equal(isSyncTokenValid("", undefined), true);
  assert.equal(isSyncTokenValid("secret", "secret"), true);
  assert.equal(isSyncTokenValid("secret", "wrong"), false);
  assert.equal(isSyncTokenValid("secret", undefined), false);
});
