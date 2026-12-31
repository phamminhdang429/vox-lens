import test from "node:test";
import assert from "node:assert/strict";
import { guardLocalRequest } from "../lib/request-guard.mjs";

function req(headers, method = "GET") {
  return { headers, method };
}

test("guardLocalRequest cho phép Host và Origin cùng là localhost hoặc 127.0.0.1", () => {
  assert.doesNotThrow(() =>
    guardLocalRequest(req({ host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" }, "POST")),
  );
  assert.doesNotThrow(() =>
    guardLocalRequest(req({ host: "localhost:8787", origin: "http://localhost:8787" }, "POST")),
  );
  assert.doesNotThrow(() => guardLocalRequest(req({ host: "127.0.0.1:8787" }, "GET")));
  assert.doesNotThrow(() => guardLocalRequest(req({ host: "localhost:8787" }, "GET")));
});

test("guardLocalRequest từ chối Host lạ hoặc thiếu Host", () => {
  for (const host of ["evil.example:8787", "127.0.0.1.evil.example", "", undefined, "127.0.0.1@evil.example:8787", "127.0.0.1:8787/x"]) {
    assert.throws(
      () => guardLocalRequest(req({ host, origin: "http://127.0.0.1:8787" }, "POST")),
      (err) => err.status === 403,
      `host=${String(host)}`,
    );
  }
});

test("guardLocalRequest từ chối Origin khác gốc, Origin null và POST thiếu Origin", () => {
  for (const origin of ["http://evil.example", "http://127.0.0.1:9999", "http://localhost:8787", "null", "file://"]) {
    assert.throws(
      () => guardLocalRequest(req({ host: "127.0.0.1:8787", origin }, "POST")),
      (err) => err.status === 403,
      `origin=${origin}`,
    );
  }
  assert.throws(() => guardLocalRequest(req({ host: "127.0.0.1:8787" }, "POST")), (err) => err.status === 403);
  assert.throws(() => guardLocalRequest(req({ host: "127.0.0.1:8787" }, "PUT")), (err) => err.status === 403);
});

const LAN_INTERFACES = {
  wlan0: [{ address: "192.168.1.6", family: "IPv4", internal: false }],
  lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
};

test("guardLocalRequest cho phép Host LAN đang gán với Origin cùng gốc", () => {
  assert.doesNotThrow(() =>
    guardLocalRequest(
      req({ host: "192.168.1.6:8787", origin: "http://192.168.1.6:8787" }, "POST"),
      [],
      { interfaces: LAN_INTERFACES },
    ),
  );
});

test("guardLocalRequest từ chối Host LAN khi Origin khác hoặc thiếu", () => {
  for (const headers of [
    { host: "192.168.1.6:8787", origin: "http://192.168.1.7:8787" },
    { host: "192.168.1.6:8787" },
  ]) {
    assert.throws(
      () => guardLocalRequest(req(headers, "POST"), [], { interfaces: LAN_INTERFACES }),
      (err) => err.status === 403,
    );
  }
});

test("guardLocalRequest từ chối IP lạ và domain public-looking", () => {
  for (const host of ["203.0.113.8:8787", "vox.example:8787"]) {
    assert.throws(
      () =>
        guardLocalRequest(
          req({ host, origin: `http://${host}` }, "POST"),
          [],
          { interfaces: LAN_INTERFACES },
        ),
      (err) => err.status === 403,
    );
  }
});
