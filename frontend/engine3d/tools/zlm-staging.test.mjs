import assert from "node:assert/strict";
import { test } from "node:test";
import { zlmBuildHash, zlmDeleteLocation } from "./zlm-staging.mjs";
import { closeViewerAtDeadline } from "./zlm-staging-deadline.mjs";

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

test("the deadline worker closes exactly one pinned viewer and requires deletion confirmation", async () => {
  let time = 1000;
  const calls = [], waits = [];
  const remove = async (url, options) => {
    calls.push([url, options.method, options.redirect, time]);
    return { status: calls.length === 1 ? 200 : 404 };
  };
  const wait = async ms => {
    waits.push(ms);
    time += Math.min(ms, 30);
  };
  const result = await closeViewerAtDeadline({ deadline: 1080, resource: location },
    { now: () => time, wait, remove });
  assert.deepEqual(waits, [80, 50, 20]);
  assert.deepEqual(calls, Array.from({ length: 2 }, () => [base + location, "DELETE", "error", 1080]));
  assert.deepEqual(result, { attemptedAt: 1080, removedAt: 1080, deleteStatus: 200, absentStatus: 404 });
  await assert.rejects(closeViewerAtDeadline({ deadline: 1080, resource: "//example.invalid" + location },
    { now: () => time, wait, remove }), /Invalid viewer resource/);
  assert.equal(calls.length, 2);
  await assert.rejects(closeViewerAtDeadline({ deadline: 1081, resource: location },
    { now: () => time, wait, remove: async () => ({ status: 200 }) }), /removal not confirmed/);
});

test("the media API contributes only an explicit validated commit hash", () => {
  assert.equal(zlmBuildHash({ code: 0, data: { commitHash: "ACf92e4", branchName: "never logged" } }), "acf92e4");
  for (const response of [{ code: -1, data: { commitHash: "acf92e4" } },
    { code: 0, data: { commitHash: "acf92e4 extra" } }, { code: 0 }, null])
    assert.equal(zlmBuildHash(response), null);
});
