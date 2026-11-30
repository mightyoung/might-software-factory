import { BoxGeometry, Mesh, MeshBasicMaterial, type Material, type Object3D, type Texture } from "three";

// BoxGeometry groups, in local coordinates. No additional plane is created.
const faces = ["+X", "-X", "+Y", "-Y", "+Z", "-Z"] as const;
export type BoxVideoFace = typeof faces[number];

export function createBoxVideoSurface(texture: Texture, face: BoxVideoFace) {
  const index = faces.indexOf(face);
  const videoMaterial = new MeshBasicMaterial({ map: texture, toneMapped: false });
  let painted: { mesh: Mesh; original: Material; materials: Material[] } | undefined;
  function clear() {
    if (painted && painted.mesh.material === painted.materials) painted.mesh.material = painted.original;
    painted = undefined;
  }
  return {
    paint(mesh: Object3D | undefined, videoWidth: number, videoHeight: number) {
      if (!(mesh instanceof Mesh) || !(mesh.geometry instanceof BoxGeometry) || index < 0 ||
          !Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) || videoWidth <= 0 || videoHeight <= 0) {
        clear();
        return false;
      }
      const width = index < 2 ? mesh.scale.z : mesh.scale.x;
      const height = index < 2 || index >= 4 ? mesh.scale.y : mesh.scale.z;
      if (width <= 0 || height <= 0) { clear(); return false; }
      if (painted?.mesh !== mesh || painted.materials !== mesh.material) {
        clear();
        if (Array.isArray(mesh.material)) return false;
        const original: Material = mesh.material;
        const materials: Material[] = Array(6).fill(original);
        materials[index] = videoMaterial;
        painted = { mesh, original, materials };
        mesh.material = materials;
      }
      // Center crop to cover the face without changing the picture aspect ratio.
      const ratio = (width / height) / (videoWidth / videoHeight);
      const x = Math.min(1, ratio), y = Math.min(1, 1 / ratio);
      texture.repeat.set(x, y);
      texture.offset.set((1 - x) / 2, (1 - y) / 2);
      return true;
    },
    clear,
    dispose() { clear(); videoMaterial.dispose(); },
  };
}
