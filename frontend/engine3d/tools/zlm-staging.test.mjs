import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zlmBuildHash, zlmDeleteLocation } from "./zlm-staging.mjs";
import { closeViewerAtDeadline, readViewerDeadline } from "./zlm-staging-deadline.mjs";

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

test("a replacement uses the saved deadline, including when it is already overdue", async () => {
  const remove = async () => ({ status: calls++ === 0 ? 200 : 404 });
  let calls = 0;
  const now = () => 2000;
  const wait = async () => assert.fail("overdue recovery must not wait");
  const saved = { deadline: 1500, resource: base + location };
  await assert.rejects(closeViewerAtDeadline(saved, { now, wait, remove }), /Invalid fixture deadline/);
  assert.equal(calls, 0);
  const receipt = await closeViewerAtDeadline(saved, { now, wait, remove, recovery: true });
  assert.equal(receipt.removedAt, 2000);
  assert.equal(calls, 2);
});

test("reads only bounded owner-private deadline records without following links", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "msf-deadline-test-"));
  try {
    const path = join(scratch, "owner.json"), link = join(scratch, "link.json");
    const record = { deadline: 1500, resource: base + location };
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    assert.deepEqual(await readViewerDeadline(path), record);
    await symlink(path, link);
    await assert.rejects(readViewerDeadline(link));
    await chmod(path, 0o644);
    await assert.rejects(readViewerDeadline(path), /Invalid fixture record/);
    await chmod(path, 0o600);
    await writeFile(path, "x".repeat(2049));
    await assert.rejects(readViewerDeadline(path), /Invalid fixture record/);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
