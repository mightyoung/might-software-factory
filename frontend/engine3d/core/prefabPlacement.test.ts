import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrefabBank } from "./prefabBank.ts";
import { placePrefab, relocatePrefab, removePrefab } from "./prefabPlacement.ts";
import { parseStudioSnapshot, serializeStudioSnapshot } from "../schema/studioSnapshot.ts";
import type { SceneDocument } from "../schema/scene.ts";

const scene: SceneDocument = { schemaVersion: 1, screenId: "synthetic", devices: [] };
const definition = (length: number) => ({
  id: "standard", name: "测试组件",
  equipment: { kind: "CONVEYOR", dimensions: { length, width: 1, height: 1 } },
  state: "warning", anchors: [{ id: "centre", position: [0, 0, 0] }],
});

test("pins selected immutable ID/version in actual scene while subsequent versions leave it unchanged", () => {
  const bank = createPrefabBank();
  const v1 = bank.save(definition(4));
  const first = placePrefab(scene, v1, "prefab-1", [2, -3]);
  const v2 = bank.save(definition(8));
  const second = placePrefab(first.scene, v2, "prefab-2", [4, 5]);
  assert.equal(scene.devices.length, 0);
  assert.deepEqual(first.placement, { prefabId: "standard", version: 1, deviceId: "prefab-1", metres: [2, -3] });
  assert.ok(Object.isFrozen(first.placement) && Object.isFrozen(first.placement.metres));
  assert.equal(second.placement.version, 2);
  assert.deepEqual(second.scene.devices.map((d) => d.position), [[2, 0, -3], [4, 0, 5]]);
  assert.deepEqual(second.scene.devices.map((d) => "equipment" in d && d.equipment.dimensions.length), [4, 8]);
});

test("rejects duplicate IDs, invalid coordinates or over-capacity placement without mutating original", () => {
  const v1 = createPrefabBank().save(definition(4));
  const first = placePrefab(scene, v1, "prefab-1", [0, 0]);
  assert.throws(() => placePrefab(first.scene, v1, "prefab-1", [0, 0]), /标识/);
  for (const x of [Infinity, NaN, 11]) assert.throws(() => placePrefab(first.scene, v1, "prefab-2", [x, 0]), /坐标/);
  const full = { ...scene, devices: Array.from({ length: 24 }, (_, i) => ({ ...first.scene.devices[0], id: "other-" + i })) };
  assert.throws(() => placePrefab(full, v1, "prefab-extra", [0, 0]), /24/);
  assert.equal(first.scene.devices.length, 1);
});

test("relocation keeps the exact device ID, version, geometry and tour reference while replacing only floor coordinates", () => {
  const bank = createPrefabBank();
  const source = definition(4);
  const v1 = bank.save({ ...source, equipment: { ...source.equipment, rotationYRad: Math.PI / 2 } });
  const first = placePrefab(scene, v1, "prefab-1", [2, -3]);
  bank.save(definition(8));
  const next = relocatePrefab(first.scene, first.placement, [-10, 10]);
  assert.deepEqual(next.scene.devices, [{ ...first.device, position: [-10, 0, 10] }]);
  assert.deepEqual(next.placement, { prefabId: "standard", version: 1, deviceId: "prefab-1", metres: [-10, 10] });
  assert.ok("equipment" in next.device);
  assert.equal(next.device.equipment.rotationYRad, Math.PI / 2);
  assert.deepEqual(first.placement.metres, [2, -3]);
  assert.deepEqual(first.scene.devices[0].position, [2, 0, -3]);
  assert.ok(Object.isFrozen(next.placement) && Object.isFrozen(next.placement.metres));
  const stop = { deviceId: first.device.id, label: "输送带机位", dwellSeconds: 3 };
  const beforeFailure = JSON.stringify(first);
  const reloaded = parseStudioSnapshot(serializeStudioSnapshot(next.scene, { walls: [], zones: [] }, [stop], ["zones"]));
  assert.deepEqual(reloaded.cameraTour, [stop]);
  assert.deepEqual(reloaded.hudWidgets, ["zones"]);
  assert.deepEqual(reloaded.scene.devices[0].position, [-10, 0, 10]);
  for (const x of [Infinity, NaN, 11]) assert.throws(() => relocatePrefab(first.scene, first.placement, [x, 0]), /坐标/);
  assert.throws(() => relocatePrefab(scene, first.placement, [0, 0]), /实例/);
  assert.equal(JSON.stringify(first), beforeFailure);
});

test("removing an instance rejects a live tour dependency and never removes the template or other devices", () => {
  const bank = createPrefabBank();
  const template = bank.save(definition(4));
  const first = placePrefab(scene, template, "prefab-1", [1, -1]);
  const second = placePrefab(first.scene, template, "prefab-2", [4, 5]);
  const protectedStop = { deviceId: "prefab-2", label: "需要保留", dwellSeconds: 3 };
  assert.throws(() => removePrefab(second.scene, second.placement, [protectedStop]), /巡检机位/);
  const keptStop = { ...protectedStop, deviceId: "prefab-1" };
  const next = removePrefab(second.scene, second.placement, [keptStop]);
  assert.deepEqual(next.devices, first.scene.devices);
  assert.equal(second.scene.devices.length, 2);
  assert.equal(bank.get(template.id, template.version), template);
  assert.throws(() => removePrefab(next, second.placement, []), /实例/);
  const snapshot = parseStudioSnapshot(serializeStudioSnapshot(next, { walls: [], zones: [] }, [keptStop]));
  assert.deepEqual(snapshot.cameraTour, [keptStop]);
});
