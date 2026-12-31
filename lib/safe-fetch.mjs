import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { AppError } from "./errors.mjs";

const blockList = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  blockList.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 96],
  ["64:ff9b::", 96],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
]) {
  blockList.addSubnet(address, prefix, "ipv6");
}

const USER_AGENT = "VoxLens/1.0 (personal reading app)";
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

function mappedIPv4(address) {
  const lower = address.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const tail = lower.slice(7);
  if (net.isIP(tail) === 4) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

export function isPrivateAddress(address) {
  if (typeof address !== "string") return true;
  const clean = address.replace(/^\[|\]$/g, "");
  const family = net.isIP(clean);
  if (family === 0) return true;
  if (family === 6) {
    const mapped = mappedIPv4(clean);
    if (mapped) return blockList.check(mapped, "ipv4");
  }
  return blockList.check(clean, family === 4 ? "ipv4" : "ipv6");
}

export function validateFetchUrl(raw, allowedHosts) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(403, "Địa chỉ nguồn không được phép.", "url_not_allowed");
  }
  const hosts = allowedHosts instanceof Set ? allowedHosts : new Set(allowedHosts || []);
  const allowed = new Set([...hosts].map((h) => String(h).toLowerCase()));
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new AppError(403, "Địa chỉ nguồn không được phép.", "url_not_allowed");
  }
  if (url.username || url.password) {
    throw new AppError(403, "Địa chỉ nguồn không được phép.", "url_not_allowed");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new AppError(403, "Địa chỉ nguồn không được phép.", "url_not_allowed");
  }
  if (!allowed.has(url.hostname.toLowerCase())) {
    throw new AppError(403, "Host không nằm trong danh sách cho phép.", "host_not_allowed");
  }
  return url;
}

async function resolvePublicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  const literal = net.isIP(host);
  if (literal) {
    if (isPrivateAddress(host)) throw new AppError(403, "Địa chỉ nội bộ bị chặn.", "blocked_address");
    return;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new AppError(502, "Không phân giải được tên miền của trang nguồn.", "dns_error");
  }
  if (!records.length) throw new AppError(502, "Không phân giải được tên miền của trang nguồn.", "dns_error");
  for (const record of records) {
    if (isPrivateAddress(record.address)) {
      throw new AppError(403, "Địa chỉ nội bộ bị chặn.", "blocked_address");
    }
  }
}

function mapNetworkError(err) {
  if (err instanceof AppError) return err;
  if (err?.name === "AbortError" || err?.name === "TimeoutError" || err?.code === "ABORT_ERR") {
    return new AppError(504, "Hết thời gian chờ trang nguồn.", "timeout");
  }
  return new AppError(502, "Không kết nối được trang nguồn.", "network_error");
}

function requestOnce(url, { headers, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const transport = url.protocol === "https:" ? https : http;
    const lookup = (hostname, options, callback) => {
      dns
        .lookup(hostname, { all: true, verbatim: true })
        .then((records) => {
          if (!records.length) {
            callback(new AppError(502, "Không phân giải được tên miền của trang nguồn.", "dns_error"));
            return;
          }
          for (const record of records) {
            if (isPrivateAddress(record.address)) {
              callback(new AppError(403, "Địa chỉ nội bộ bị chặn.", "blocked_address"));
              return;
            }
          }
          if (options?.all) {
            callback(null, records);
            return;
          }
          const wanted = options?.family === 4 || options?.family === 6 ? options.family : 0;
          const chosen = records.find((r) => wanted === 0 || r.family === wanted) || records[0];
          callback(null, chosen.address, chosen.family);
        })
        .catch(() => callback(new AppError(502, "Không phân giải được tên miền của trang nguồn.", "dns_error")));
    };

    let req;
    try {
      req = transport.request(
        url,
        {
          method: "GET",
          headers: {
            "User-Agent": USER_AGENT,
            "Accept-Language": "vi,en;q=0.8",
            ...headers,
          },
          lookup,
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
              res.destroy();
              done(reject, new AppError(502, "Nội dung trang nguồn quá lớn.", "too_large"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            done(resolve, {
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
          res.on("error", (err) => done(reject, mapNetworkError(err)));
        },
      );
    } catch (err) {
      done(reject, mapNetworkError(err));
      return;
    }
    req.on("timeout", () => req.destroy(new AppError(504, "Hết thời gian chờ trang nguồn.", "timeout")));
    req.on("error", (err) => done(reject, mapNetworkError(err)));
    req.end();
  });
}

export async function safeFetch(rawUrl, options = {}) {
  const {
    allowedHosts,
    headers = {},
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = MAX_REDIRECTS,
  } = options;
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = validateFetchUrl(current, allowedHosts);
    await resolvePublicHost(url.hostname);
    const response = await requestOnce(url, { headers, maxBytes, timeoutMs });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.headers.location) {
        throw new AppError(502, "Trang nguồn chuyển hướng không hợp lệ.", "bad_redirect");
      }
      if (hop === maxRedirects) {
        throw new AppError(502, "Trang nguồn chuyển hướng quá nhiều lần.", "too_many_redirects");
      }
      current = new URL(response.headers.location, url).toString();
      continue;
    }
    return response;
  }
  throw new AppError(502, "Trang nguồn chuyển hướng quá nhiều lần.", "too_many_redirects");
}
