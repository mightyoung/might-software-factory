import assert from "node:assert/strict";
import test from "node:test";
import { Mesh, Vector3 } from "three";
import { buildFloorplanGeometry } from "./floorplanGeometry.ts";

test("wall preview converts drafted endpoints to grounded metre geometry and releases shared resources", () => {
  const { group, dispose, walls } = buildFloorplanGeometry({ walls: [
    { id: 17, start: [-10, 20], end: [20, 60] },
    { id: 41, start: [20, 60], end: [30, 60] },
  ] });
  const [wall, second] = group.children;
  assert.ok(wall instanceof Mesh && second instanceof Mesh);
  const near = (actual: Vector3, expected: Vector3) => assert.ok(actual.distanceTo(expected) < 1e-10);
  near(wall.localToWorld(new Vector3(-0.5, -0.5, 0)), new Vector3(-1, 0, 2));
  near(wall.localToWorld(new Vector3(0.5, 0.5, 0)), new Vector3(2, 3, 6));
  assert.equal(wall.scale.z, 0.2);
  assert.equal(walls.get(17), wall);
  assert.equal(walls.get(41), second);
  assert.equal(wall.name, "floorplan-wall:17");
  assert.equal(wall.geometry, second.geometry);
  assert.equal(wall.material, second.material);
  let releases = 0;
  wall.geometry.addEventListener("dispose", () => { releases++; });
  wall.material.addEventListener("dispose", () => { releases++; });
  dispose();
  dispose();
  assert.equal(walls.size, 0);
  assert.equal(group.children.length, 0);
  assert.equal(releases, 2);
});

test("copies draft input into a detached immutable snapshot and keeps empty previews disposable", () => {
  const start: [number, number] = [0, 0];
  const end: [number, number] = [20, 20];
  const source = { walls: [{ id: 10000, start, end }] };
  const result = buildFloorplanGeometry(source);
  start[0] = 10;
  end[1] = 0;
  source.walls.pop();
  assert.deepEqual(result.snapshot, { walls: [{ id: 10000, start: [0, 0], end: [20, 20] }] });
  assert.ok(Object.isFrozen(result.snapshot) && Object.isFrozen(result.snapshot.walls));
  assert.ok(Object.isFrozen(result.snapshot.walls[0]) && Object.isFrozen(result.snapshot.walls[0].start));
  result.dispose();
  assert.equal(result.snapshot.walls.length, 1);
  const empty = buildFloorplanGeometry({ walls: [] });
  assert.equal(empty.group.children.length, 0);
  assert.equal(empty.walls.size, 0);
  empty.dispose();
  empty.dispose();
});

test("rejects wall metadata outside the existing draft contract", () => {
  const a = { id: 1, start: [0, 0], end: [20, 0] } as const;
  assert.throws(() => buildFloorplanGeometry({ walls: [{ ...a, id: 10001 }] }), /标识/);
  assert.throws(() => buildFloorplanGeometry({ walls: [a, { ...a, end: [40, 0] }] }), /标识/);
  assert.throws(() => buildFloorplanGeometry({ walls: [a, { id: 2, start: a.end, end: a.start }] }), /重复/);
  assert.throws(() => buildFloorplanGeometry({ walls: [{ ...a, end: [0, 0] }] }), /零长/);
  assert.throws(() => buildFloorplanGeometry({ walls: [{ ...a, end: [101, 0] }] }), /整分米/);
  assert.throws(() => buildFloorplanGeometry({ walls: Array.from({ length: 101 }, () => a) }), /100 条/);
});
