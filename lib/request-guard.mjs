import os from "node:os";
import net from "node:net";
import { AppError } from "./errors.mjs";

const LOCAL_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

function parseLocalHost(hostHeader, interfaces) {
  if (typeof hostHeader !== "string") return null;
  const match = LOCAL_HOST_RE.exec(hostHeader);
  if (match) {
    if (match[1] && Number(match[1]) > 65535) return null;
    return hostHeader.toLowerCase();
  }
  const lanMatch = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(hostHeader);
  if (!lanMatch || net.isIP(lanMatch[1]) !== 4 || (lanMatch[2] && Number(lanMatch[2]) > 65535)) return null;
  let networkInterfaces = interfaces;
  if (!networkInterfaces) {
    try {
      networkInterfaces = os.networkInterfaces();
    } catch {
      return null;
    }
  }
  const addresses = Object.values(networkInterfaces).flatMap((entries) => entries || []);
  if (!addresses.some((entry) => !entry.internal && entry.address === lanMatch[1])) return null;
  return hostHeader.toLowerCase();
}

export function guardLocalRequest(req, allowedOrigins = [], options = {}) {
  const host = parseLocalHost(req.headers?.host, options.interfaces);
  if (!host) throw new AppError(403, "Host không được phép.", "bad_host");

  const origin = req.headers?.origin;
  if (origin !== undefined) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new AppError(403, "Origin không được phép.", "bad_origin");
    }
    const isLocalOrigin = parsed.protocol === "http:" && parsed.host.toLowerCase() === host;
    if (!isLocalOrigin && !allowedOrigins.includes(origin)) {
      throw new AppError(403, "Origin không được phép.", "bad_origin");
    }
    return;
  }

  if (!["GET", "HEAD"].includes(req.method)) {
    throw new AppError(403, "Thiếu Origin hợp lệ.", "missing_origin");
  }
}
