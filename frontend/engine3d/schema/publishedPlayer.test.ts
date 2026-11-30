import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { loadPublishedPlayer } from "./publishedPlayer.ts";
import { MAX_STUDIO_BYTES } from "./studioSnapshot.ts";

const body = JSON.stringify({ snapshotVersion: 1, scene: { schemaVersion: 1, screenId: "screen-a", devices: [] },
  floorplan: { walls: [], zones: [] } });
const headers = {
  "Content-Type": "application/json", "X-Studio-Publication-Version": "9223372036854775807",
  ETag: '"' + createHash("sha256").update(body).digest("hex") + '"',
};
const signal = new AbortController().signal;

test("published loader preserves exact int64 version and refuses out-of-range values before fetching", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(body, { headers }));
  await assert.rejects(loadPublishedPlayer("../screen-a", "", signal), /屏幕标识/);
  await assert.rejects(loadPublishedPlayer("screen-a", "9223372036854775808", signal), /版本必须/);
  assert.equal(fetch.mock.callCount(), 0);
  const pin = headers["X-Studio-Publication-Version"];
  assert.equal((await loadPublishedPlayer("screen-a", pin, signal)).version, pin);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/v1/studio-player/screens/screen-a/snapshot?version=" + pin, {
    signal, credentials: "same-origin", cache: "no-store", mode: "same-origin", redirect: "error",
    headers: { Accept: "application/json" },
  }]);
});

test("published loader checks raw digest and cancels over-limit streams without rendering", async (t) => {
  let next = new Response(body + " ", { headers });
  t.mock.method(globalThis, "fetch", async () => next);
  await assert.rejects(loadPublishedPlayer("screen-a", "", signal), /摘要与内容不一致/);
  let cancelled = false;
  next = new Response(new ReadableStream({
    start(stream) { stream.enqueue(new Uint8Array(MAX_STUDIO_BYTES + 1)); },
    cancel() { cancelled = true; },
  }), { headers });
  await assert.rejects(loadPublishedPlayer("screen-a", "", signal), /超过大小限制/);
  assert.equal(cancelled, true);
});

test("a cancelled read cannot publish results even when the transport ignores abort", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return new Response(body, { headers });
  });
  await assert.rejects(loadPublishedPlayer("screen-a", "", controller.signal), { name: "AbortError" });
});
