import { test } from "node:test";
import assert from "node:assert/strict";
import { BoxGeometry, CylinderGeometry, Mesh, MeshStandardMaterial, Texture } from "three";
import { createBoxVideoSurface } from "./BoxVideoSurface.ts";

test("video replaces only the selected box face and restores the original material", () => {
  const original = new MeshStandardMaterial();
  const device = new Mesh(new BoxGeometry(), original);
  device.scale.set(3, 3, 4);
  const texture = new Texture({ width: 426, height: 236 });
  const surface = createBoxVideoSurface(texture, "+Z");
  assert.equal(surface.paint(device, 426, 236), true);
  const materials = device.material as unknown as MeshStandardMaterial[];
  assert.equal(materials.length, 6);
  assert.equal(materials[4].map, texture);
  assert.deepEqual(materials.filter((_, index) => index !== 4), Array(5).fill(original));
  assert.ok(Math.abs(texture.repeat.x - 236/426) < 1e-12);
  assert.equal(texture.repeat.y, 1);
  assert.ok(Math.abs(texture.offset.x - (1 - 236/426)/2) < 1e-12);
  surface.clear();
  assert.equal(device.material, original);
});

test("state changes are retained and unrelated or unsupported renderables stay untouched", () => {
  const original = new MeshStandardMaterial(), newer = new MeshStandardMaterial();
  const device = new Mesh(new BoxGeometry(), original);
  const other = new Mesh(new CylinderGeometry(), original);
  const surface = createBoxVideoSurface(new Texture(), "-X");
  assert.equal(surface.paint(other, 16, 9), false);
  assert.equal(other.material,original);
  assert.equal(surface.paint(device, 16, 9), true);
  device.material = newer;
  assert.equal(surface.paint(device, 16, 9), true);
  assert.equal((device.material as unknown as MeshStandardMaterial[])[0], newer);
  assert.notEqual((device.material as unknown as MeshStandardMaterial[])[1], newer);
  assert.equal(surface.paint(device, 0, 9), false);
  assert.equal(device.material, newer);
  surface.dispose();
});
