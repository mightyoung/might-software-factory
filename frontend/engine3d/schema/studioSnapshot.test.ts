import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlayerSnapshot, parsePlayerSnapshot } from "./playerSnapshot.ts";
import { FloorplanDraft } from "../core/floorplan.ts";
import { MAX_STUDIO_BYTES, parseStudioSnapshot, serializeStudioSnapshot } from "./studioSnapshot.ts";

const snapshot = {
  snapshotVersion: 1,
  scene: { schemaVersion: 1, screenId: "test-line", devices: [] },
  floorplan: {
    walls: [{ id: 1, start: [0, 0], end: [20, 0] }],
    zones: [{ id: 2, points: [[0, 0], [20, 0], [20, 30], [0, 30]] }],
  },
};
test("round trips typed scene and geometry, computing rather than accepting area", () => {
  const parsed = parseStudioSnapshot(JSON.stringify(snapshot));
  assert.equal(parsed.scene.screenId, "test-line");
  assert.equal(parsed.floorplan.zones[0].area, 6);
  assert.equal(parsed.floorplan.walls[0].id, 1);
});
test("rejects duplicate or crossing geometry, outside assets, unsupported versions, and unbounded text", () => {
  for (const draft of [
    { ...snapshot, snapshotVersion: 2 },
    { ...snapshot, network: { url: "https://example.com" } },
    { ...snapshot, floorplan: { ...snapshot.floorplan, walls: [snapshot.floorplan.walls[0], { id: 4, start: [20,0], end: [0,0] }] } },
    { ...snapshot, floorplan: { ...snapshot.floorplan, zones: [{ id: 1, points: [[0,0],[0,30],[20,30],[20,0]] }] }},
    { ...snapshot, floorplan: { ...snapshot.floorplan, zones: [{ id: 2, points: [[0,0],[30,30],[0,30],[40,0]] }] }},
  ]) assert.throws(() => parseStudioSnapshot(JSON.stringify(draft)));
  assert.throws(() => parseStudioSnapshot(" ".repeat(256 * 1024 + 1)), /256/);
});

test("continue editing after importing a maximum shape ID without colliding", () => {
  const parsed = parseStudioSnapshot(JSON.stringify({ ...snapshot, floorplan: {
    ...snapshot.floorplan, walls: [{ id: 10000, start: [0, 0], end: [20, 0] },
      { id: 1, start: [20, 0], end: [30, 0] }],
  } }));
  const draft = new FloorplanDraft();
  draft.restore(parsed.floorplan);
  draft.add([0, 1]);
  draft.add([2, 1]);
  assert.deepEqual(parseStudioSnapshot(serializeStudioSnapshot(parsed.scene, draft.snapshot()))
    .floorplan.walls.map(({ id }) => id), [10000, 1, 3]);
});

test("export preserves an upper-range compact draft in UTF-8 within the input cap", () => {
  const value = { ...snapshot, scene: { ...snapshot.scene, devices: Array.from({ length: 460 }, (_, i) => ({
    id: `device-${i}`, label: "合".repeat(80), primitive: "box", position: [1, 2, 3],
    size: [1, 2, 3], state: "normal",
  })) } };
  for (const device of value.scene.devices) device.label = "\\".repeat(10) + "\u0001".repeat(70);
  const raw = JSON.stringify(value);
  assert.ok(Buffer.byteLength(raw) > 240 * 1024 && Buffer.byteLength(raw) <= MAX_STUDIO_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(value, null, 2)) > MAX_STUDIO_BYTES);
  const parsed = parseStudioSnapshot(raw);
  const draft = new FloorplanDraft();
  draft.restore(parsed.floorplan);
  const exported = serializeStudioSnapshot(parsed.scene, draft.snapshot());
  assert.equal(Buffer.byteLength(exported), Buffer.byteLength(raw));
  assert.deepEqual(parseStudioSnapshot(exported), parsed);
});

test("the import cap also accounts for defaulted rotation in canonical export", () => {
  const devices = Array.from({ length: 480 }, (_, i) => ({
    id: `device-${i}`, label: "a".repeat(80), primitive: "box", position: [1, 2, 3],
    size: [1, 2, 3], state: "normal",
  }));
  const value = { ...snapshot, scene: { ...snapshot.scene, devices: [
    ...devices, { id: "equipment", label: "equipment", position: [0, 0, 0], state: "normal",
      equipment: { kind: "CONVEYOR", dimensions: { length: 1, width: 1, height: 1 } } },
  ] } };
  const missing = MAX_STUDIO_BYTES - Buffer.byteLength(JSON.stringify(value));
  assert.ok(missing > 0 && missing < devices.length * 400);
  for (let n = 0; n < Math.floor(missing / 5); n++) {
    const device = devices[Math.floor(n / 80)];
    device.label = device.label.replace("a", "\u0001");
  }
  const raw = JSON.stringify(value);
  assert.ok(MAX_STUDIO_BYTES - Buffer.byteLength(raw) < 5);
  assert.throws(() => parseStudioSnapshot(raw), /256/);
});

test("keeps an authored named camera sequence and refuses unknown or duplicated devices", () => {
  const devices = [{ id: "sensor-one", label: "传感器", primitive: "box", position: [0,0,0], size: [1,1,1], state: "normal" }];
  const valid = { ...snapshot, scene: { ...snapshot.scene, devices },
    cameraTour: [{ deviceId: "sensor-one", label: "入口机位", dwellSeconds: 8 }] };
  assert.deepEqual(parseStudioSnapshot(JSON.stringify(valid)).cameraTour, valid.cameraTour);
  assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...valid, cameraTour: [...valid.cameraTour, ...valid.cameraTour] })));
  assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...valid, cameraTour: [{ ...valid.cameraTour[0], deviceId: "missing" }] })));
  assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...valid, cameraTour: [{ ...valid.cameraTour[0], dwellSeconds: 31 }] })));
});

test("accepts a bounded allowlisted HUD selection and never accepts arbitrary HTML or endpoints", () => {
  const hud = { ...snapshot, hudWidgets: ["devices", "alarms", "zones"] };
  assert.deepEqual(parseStudioSnapshot(JSON.stringify(hud)).hudWidgets, hud.hudWidgets);
  assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...hud, hudWidgets: ["devices", "devices"] })));
  assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...hud, hudWidgets: [{ url: "https://example.com" }] })));
});

const faceScene = { ...snapshot.scene, devices: [
  { id: "face-box", label: "箱体", primitive: "box", position: [0, 0, 0], size: [2, 2, 2], state: "normal" },
  { id: "round", label: "圆柱", primitive: "cylinder", position: [2, 0, 0], size: [2, 2, 2], state: "normal" },
] };
const binding = { deviceId: "face-box", face: "+Z", sourceRef: "vid_0123456789abcdef0123456789abcdef" };
test("Studio and Player round trip optional model-face references without changing legacy drafts", async () => {
  const parsed = parseStudioSnapshot(JSON.stringify({ ...snapshot, scene: faceScene, videoSurfaces: [binding] }));
  const plan = new FloorplanDraft();
  plan.restore(parsed.floorplan);
  const exported = serializeStudioSnapshot(parsed.scene, plan.snapshot(), [], undefined, parsed.videoSurfaces);
  assert.deepEqual((await parsePlayerSnapshot(await createPlayerSnapshot(exported))).videoSurfaces, [binding]);
  assert.equal(Object.hasOwn(parseStudioSnapshot(serializeStudioSnapshot(parsed.scene, plan.snapshot())), "videoSurfaces"), false);
});

test("rejects non-box targets, duplicates, excess bindings, invalid faces, URLs and extra fields", () => {
  for (const reference of [
    null, [{ ...binding, deviceId: "round" }], [{ ...binding, deviceId: "missing" }],
    [binding, { ...binding, face: "-X" }], Array(5).fill(binding), [{ ...binding, face: "front" }],
    [{ ...binding, sourceRef: "rtsp://camera.invalid/feed" }], [{ ...binding, password: "invalid-fixture" }],
  ]) assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...snapshot, scene: faceScene, videoSurfaces: reference })));
});

const floorVideo = { mode: "floor", x: -3.25, y: 0, z: 7, width: 6, height: 4, yaw: -180 } as const;
test("world video geometry round trips through both offline formats, including with box bindings", async () => {
  const raw = JSON.stringify({ ...snapshot, scene: faceScene, videoSurfaces: [binding], sceneVideoPlacement: floorVideo });
  const parsed = parseStudioSnapshot(raw);
  assert.deepEqual(parsed.sceneVideoPlacement, floorVideo);
  const plan = new FloorplanDraft();
  plan.restore(parsed.floorplan);
  const exported = serializeStudioSnapshot(parsed.scene, plan.snapshot(), [], undefined, parsed.videoSurfaces,
    parsed.sceneVideoPlacement);
  const restored = await parsePlayerSnapshot(await createPlayerSnapshot(exported));
  assert.deepEqual(restored.sceneVideoPlacement, floorVideo);
  assert.deepEqual(restored.videoSurfaces, [binding]);
  assert.equal(Object.hasOwn(parseStudioSnapshot(JSON.stringify(snapshot)), "sceneVideoPlacement"), false);
  const upright = { ...floorVideo, mode: "upright", y: 10, height: 20 };
  assert.deepEqual(parseStudioSnapshot(JSON.stringify({ ...snapshot, sceneVideoPlacement: upright })).sceneVideoPlacement, upright);
});

test("world video geometry rejects extra fields, non-finite coordinates and invalid elevation", () => {
  for (const placement of [
    null, [], { ...floorVideo, sourceRef: binding.sourceRef }, { ...floorVideo, url: "blob:example" },
    { ...floorVideo, mode: "device" }, { ...floorVideo, x: "5" }, { ...floorVideo, x: 10.0001 },
    { ...floorVideo, yaw: -180.1 }, { ...floorVideo, y: 0.001 }, { ...floorVideo, height: 0.19 },
    { ...floorVideo, mode: "upright", y: 1.99 }, { ...floorVideo, mode: "upright", y: 10.1 },
  ]) assert.throws(() => parseStudioSnapshot(JSON.stringify({ ...snapshot, sceneVideoPlacement: placement })));
  const raw = JSON.stringify({ ...snapshot, sceneVideoPlacement: floorVideo }).replace('"z":7', '"z":1e400');
  assert.throws(() => parseStudioSnapshot(raw));
});
