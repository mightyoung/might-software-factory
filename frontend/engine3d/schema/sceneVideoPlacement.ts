import { z } from "zod";

export type SceneVideoPlacement = {
  mode: "floor" | "upright";
  x: number; y: number; z: number;
  width: number; height: number;
  yaw: number;
};

export function validSceneVideoPlane({ mode, x, y, z, width, height, yaw }: SceneVideoPlacement) {
  return (mode === "floor" || mode === "upright") &&
    [x, y, z, width, height, yaw].every(Number.isFinite) &&
    Math.abs(x) <= 10 && Math.abs(z) <= 10 &&
    (mode === "floor" ? y === 0 : y >= height / 2 && y <= 10) &&
    width >= 0.2 && width <= 20 && height >= 0.2 && height <= 20 && Math.abs(yaw) <= 180;
}

export const SceneVideoPlacementSchema = z.strictObject({
  mode: z.enum(["floor", "upright"]),
  x: z.number(), y: z.number(), z: z.number(),
  width: z.number(), height: z.number(), yaw: z.number(),
}).refine(validSceneVideoPlane);
