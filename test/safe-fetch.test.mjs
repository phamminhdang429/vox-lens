import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { isPrivateAddress, safeFetch, validateFetchUrl } from "../lib/safe-fetch.mjs";

test("isPrivateAddress chặn IPv4/IPv6 nội bộ, loopback, link-local và IPv4-mapped", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress("not-an-ip"), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("1.1.1.1"), false);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
});

test("validateFetchUrl chỉ cho phép host trong danh sách, cổng 80/443, không credentials", () => {
  const allowed = new Set(["truyenfull.live", "static.truyenfull.live"]);
  assert.equal(validateFetchUrl("https://truyenfull.live/a/", allowed).hostname, "truyenfull.live");
  assert.equal(validateFetchUrl("https://truyenfull.live:443/a/", allowed).hostname, "truyenfull.live");
  for (const bad of [
    "http://evil.example/a/",
    "https://truyenfull.live.evil.example/a/",
    "https://user:pass@truyenfull.live/a/",
    "https://truyenfull.live:8443/a/",
    "ftp://truyenfull.live/a/",
    "file:///etc/passwd",
  ]) {
    assert.throws(() => validateFetchUrl(bad, allowed), (err) => err.status === 403 || err.status === 400, bad);
  }
});

test("safeFetch chặn địa chỉ nội bộ ngay cả khi host nằm trong danh sách cho phép", async () => {
  let hit = false;
  const server = http.createServer((_req, res) => {
    hit = true;
    res.end("internal");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      safeFetch(`http://127.0.0.1:${port}/`, { allowedHosts: new Set(["127.0.0.1"]) }),
      (err) => err.status === 403 || err.code === "blocked_address" || err.code === "url_not_allowed",
    );
    assert.equal(hit, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
