import { test } from "node:test";
import assert from "node:assert/strict";
import { controlResponse, gowvpConfig, selectedChannel } from "./gowvp-staging.mjs";

test("uses the actual top-level GoWVP response and never accepts error data", () => {
  const data = { items: [{ id: "local", status: true }], total: 1 };
  assert.deepEqual(controlResponse(200, data).data, data);
  assert.equal(controlResponse(401, { reason: "UNAUTHORIZED", ...data }).data, undefined);
  assert.equal(controlResponse(200, { reason: "UNAUTHORIZED", ...data }).data, undefined);
  assert.equal(controlResponse(200, []).data, undefined);
});

test("binds a playback negotiation only to the created synthetic RTSP channel", () => {
  const row = { id: "RTSP-X", type: "RTSP", app: "pull", stream: "RTSP-X" };
  const play = { app: "pull", stream: "RTSP-X", items: [{ harmlessTestText: "discarded" }] };
  assert.deepEqual(selectedChannel(row, play), { id: "RTSP-X", app: "pull", stream: "RTSP-X" });
  for (const value of [{ ...play, stream: "other" }, { ...play, app: "other" }, null])
    assert.throws(() => selectedChannel(row, value));
  assert.throws(() => selectedChannel({ ...row, id: "../x", stream: "../x" }, { ...play, stream: "../x" }));
  assert.throws(() => selectedChannel(null, play));
});

test("does not accept external config or template interpolation", () => {
  const value = "a".repeat(32);
  const text = gowvpConfig({ controlKey: value, mediaKey: value, password: value });
  assert.match(text, /SDPIP = "127.0.0.1"/);
  assert.match(text, /Targets = \[\]/);
  assert.throws(() => gowvpConfig({ controlKey: "\n[evasion]", mediaKey: value, password: value }));
});
