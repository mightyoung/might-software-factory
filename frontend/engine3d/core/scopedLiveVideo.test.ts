import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { createScopedLiveVideo } from "./scopedLiveVideo.ts";

const pending = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const placement = { mode: "floor", x: 0, y: 0, z: 0, width: 6, height: 3, yaw: 15 };
function setup() {
  const calls = [];
  const scopes = [];
  const requests = [];
  let visible;
  const surface = {
    setSceneVideoPlane(plane, video) { calls.push(["paint", plane.mode, video.srcObject.label]); visible = video.srcObject.label; return true; },
    clearVideoSurface() { calls.push(["clear", visible]); visible = undefined; },
  };
  const transport = { open(scope, signal) {
    const answer = pending();
    calls.push(["open", scope.screenId, scope.version]);
    signal.addEventListener("abort", () => calls.push(["abort", scope.version]), { once: true });
    scopes.push(scope);
    requests.push(answer);
    return answer.promise;
  } };
  const statuses = [];
  const createVideo = () => Object.assign(new EventTarget(), { play() { return this.srcObject.play?.() ?? Promise.resolve(); }, pause() {} });
  const player = createScopedLiveVideo(transport, createVideo, state => statuses.push(state));
  const set = (index, plane = placement, scope = { screenId: "same-screen", version: String(index) }) =>
    player.replace({ scope, placement: plane, surface });
  const answer = (index, label, scope = scopes[index], play?: () => Promise<void>) => {
    const terminal = new AbortController(), track = Object.assign(new EventTarget(), { readyState: "live" });
    const stream = { active: true, getVideoTracks: () => [track] };
    const opened = { scope, stream, terminal: terminal.signal, close: () => calls.push(["close", label]) };
    Object.assign(stream, { label, play });
    requests[index].resolve(opened);
    return { terminal, track };
  };
  return { player, calls, statuses, surface, set, answer, visible: () => visible };
}

test("pending A is aborted before B opens; late A closes but cannot paint or clear B", async () => {
  const { set, answer, visible, calls } = setup();
  set(1);
  set(2, { ...placement, mode: "upright", y: 2 });
  answer(1, "B");
  await tick();
  equal(visible(), "B");
  const stale = answer(0, "A");
  await tick();
  stale.terminal.abort("revoked");
  equal(visible(), "B");
  deepEqual(calls, [
    ["open", "same-screen", "1"], ["abort", "1"], ["open", "same-screen", "2"],
    ["paint", "upright", "B"], ["close", "A"],
  ]);
});

test("switching tears down mounted A before opening B; only B revocation can clear B", async () => {
  const { player, set, answer, visible, calls, statuses } = setup();
  set(1);
  const a = answer(0, "A");
  await tick();
  set(2);
  const b = answer(1, "B");
  await tick();
  a.terminal.abort("revoked");
  equal(visible(), "B");
  b.terminal.abort("revoked");
  player.stop();
  equal(visible(), undefined);
  deepEqual(calls, [
    ["open", "same-screen", "1"], ["paint", "floor", "A"], ["abort", "1"], ["clear", "A"], ["close", "A"],
    ["open", "same-screen", "2"], ["paint", "floor", "B"], ["abort", "2"], ["clear", "B"], ["close", "B"],
  ]);
  deepEqual(statuses, ["connecting", "playing", "connecting", "playing", "revoked"]);
});

test("a response with the wrong version or screen is closed without attachment", async () => {
  const alternates = [{ version: "2" }, { screenId: "different" }];
  for (const alternate of alternates) {
    const { set, answer, calls, statuses } = setup();
    set(1);
    answer(0, "mismatch", { screenId: "same-screen", version: "1", ...alternate });
    await tick();
    deepEqual(calls, [["open", "same-screen", "1"], ["abort", "1"], ["close", "mismatch"]]);
    deepEqual(statuses, ["connecting", "unavailable"]);
  }
});

test("never opens unpinned or misplaced media; ended closes only the associated session", async () => {
  const { player, set, answer, calls, statuses, visible } = setup();
  set(0);
  set(1, placement, { screenId: "same-screen", version: 1 });
  set(1, { ...placement, y: 10 });
  deepEqual(calls, []);
  set(1);
  const a = answer(0, "A");
  await tick();
  a.track.dispatchEvent(new Event("ended"));
  equal(visible(), undefined);
  player.stop();
  equal(calls.filter(item => item[0] === "close").length, 1);
  equal(statuses.at(-1), "ended");
});

test("revocation while play() is pending prevents both eventual attachment and duplicate cleanup", async () => {
  const { set, answer, visible, calls, statuses } = setup();
  const ready = pending();
  set(1);
  const a = answer(0, "A", undefined, () => ready.promise);
  await tick();
  a.terminal.abort("revoked");
  set(2);
  answer(1, "B");
  await tick();
  ready.resolve();
  await tick();
  equal(visible(), "B");
  deepEqual(calls.filter(item => item[0] === "close"), [["close", "A"]]);
  deepEqual(statuses, ["connecting", "revoked", "connecting", "playing"]);
});
