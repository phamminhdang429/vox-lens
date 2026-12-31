import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_PATH =
  process.env.VOXLENS_TIMING_LOG || path.join(os.homedir(), ".voxlens", "timing.log");
const MAX_BYTES = 8 * 1024 * 1024;

export function rotateTimingLog() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > MAX_BYTES) fs.renameSync(LOG_PATH, `${LOG_PATH}.1`);
  } catch {
    /* file chưa có */
  }
}

export function timingLog(scope, kind, data = {}) {
  const entry = { ts: new Date().toISOString(), t: Date.now(), scope, kind, ...data };
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    fs.appendFileSync(LOG_PATH, `${JSON.stringify(entry)}\n`);
  } catch {
    /* log lỗi không được làm gián đoạn phát */
  }
  return entry;
}

export function timingLogPath() {
  return LOG_PATH;
}
