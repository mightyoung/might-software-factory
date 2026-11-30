import { DoubleSide, Euler, FrontSide, Mesh, MeshBasicMaterial, PlaneGeometry, type Texture } from "three";

import { validSceneVideoPlane, type SceneVideoPlacement } from "../schema/sceneVideoPlacement.ts";

export function createSceneVideoPlane(texture: Texture, placement: SceneVideoPlacement) {
  if (!validSceneVideoPlane(placement)) throw new RangeError("无效的场景视频面位置或尺寸。");
  const { mode, x, y, z, width, height, yaw } = placement;
  const geometry = new PlaneGeometry(1, 1);
  const material = new MeshBasicMaterial({ map: texture, toneMapped: false, side: mode === "upright" ? DoubleSide : FrontSide });
  const mesh = new Mesh(geometry, material);
  // Scene Y=0 is the grid/ground; a small offset prevents depth fighting.
  mesh.position.set(x, mode === "floor" ? 0.015 : y, z);
  mesh.scale.set(width, height, 1);
  mesh.quaternion.setFromEuler(new Euler(mode === "floor" ? -Math.PI / 2 : 0, yaw * Math.PI / 180, 0, "YXZ"));
  mesh.visible = false;
  return {
    mesh,
    paint(videoWidth: number, videoHeight: number) {
      mesh.visible = [videoWidth, videoHeight].every(n => Number.isFinite(n) && n > 0);
      if (!mesh.visible) return;
      const ratio = (width / height) / (videoWidth / videoHeight);
      const u = Math.min(1, ratio), v = Math.min(1, 1 / ratio);
      texture.repeat.set(u, v);
      texture.offset.set((1 - u) / 2, (1 - v) / 2);
    },
    clear() { mesh.visible = false; },
    dispose() { mesh.removeFromParent(); geometry.dispose(); material.dispose(); },
  };
}
