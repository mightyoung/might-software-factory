import assert from "node:assert/strict";
import test from "node:test";
import { Scene, Texture, Vector3 } from "three";
import { createSceneVideoPlane } from "./SceneVideoPlane.ts";
import { validSceneVideoPlane } from "../schema/sceneVideoPlacement.ts";

const placement = { mode: "floor", x: -3, y: 0, z: 4, width: 6, height: 4, yaw: 90 } as const;

test("ground video has world position, upward normal, depth and centered aspect crop", () => {
  const texture = new Texture();
  const plane = createSceneVideoPlane(texture, placement);
  assert.deepEqual(plane.mesh.position.toArray(), [-3, 0.015, 4]);
  assert.ok(new Vector3(0, 0, 1).applyQuaternion(plane.mesh.quaternion).distanceTo(new Vector3(0, 1, 0)) < 1e-8);
  assert.deepEqual(plane.mesh.scale.toArray(), [6, 4, 1]);
  assert.ok(plane.mesh.material.depthTest && plane.mesh.material.depthWrite);
  assert.equal(plane.mesh.visible, false);
  plane.paint(1920, 1080);
  assert.equal(plane.mesh.visible, true);
  assert.ok(Math.abs(texture.repeat.x - 0.84375) < 1e-8);
  plane.clear();
  assert.equal(plane.mesh.visible, false);
  const scene = new Scene();
  scene.add(plane.mesh);
  let disposed = 0;
  plane.mesh.geometry.addEventListener("dispose", () => disposed++);
  plane.mesh.material.addEventListener("dispose", () => disposed++);
  plane.dispose();
  assert.equal(scene.children.length, 0);
  assert.equal(disposed, 2);
});

test("upright plane accepts explicit height; rejects out-of-bounds or invalid geometry", () => {
  const wall = { ...placement, mode: "upright", y: 2.5 } as const;
  const plane = createSceneVideoPlane(new Texture(), wall);
  assert.equal(plane.mesh.position.y, 2.5);
  assert.ok(new Vector3(0, 0, 1).applyQuaternion(plane.mesh.quaternion).distanceTo(new Vector3(1, 0, 0)) < 1e-8);
  assert.equal(validSceneVideoPlane({ ...placement, x: NaN }), false);
  assert.equal(validSceneVideoPlane({ ...placement, y: 1 }), false);
  assert.equal(validSceneVideoPlane({ ...placement, width: 0 }), false);
  assert.equal(validSceneVideoPlane({ ...placement, z: 11 }), false);
  plane.dispose();
});
