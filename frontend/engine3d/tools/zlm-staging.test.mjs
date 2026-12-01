import assert from "node:assert/strict";
import { test } from "node:test";
import { zlmDeleteLocation } from "./zlm-staging.mjs";

const base = "http://127.0.0.1:18889";
const location = "/index/api/delete_webrtc?id=viewer%2B1&token=T%2F1%3D";

test("pins the ZLM delete target and reconstructs only the server-owned viewer capability", () => {
  const parsed = zlmDeleteLocation(base, base + location);
  assert.equal(parsed.id, "viewer+1");
  assert.equal(parsed.url, base + location);
  assert.deepEqual(zlmDeleteLocation(base, location), parsed);
});

test("rejects alternate origins, routes, credentials, duplicate or unbounded parameters", () => {
  for (const candidate of [
    "//example.invalid" + location, "http://127.0.0.1:18890" + location,
    "http://x@127.0.0.1:18889" + location, location + "#x",
    location.replace("delete_webrtc", "close_streams"), location + "&token=extra",
    location + "&x=y", location.replace("viewer%2B1", "%20"),
    location.replace("T%2F1%3D", "x".repeat(129)), "",
  ]) assert.throws(() => zlmDeleteLocation(base, candidate));
});
