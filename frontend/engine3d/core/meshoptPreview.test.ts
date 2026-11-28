import assert from "node:assert/strict";
import { test } from "node:test";
import { openStaticGlb } from "./glbIntake.ts";
import { openMeshoptPreview } from "./meshoptPreview.ts";

import { coords, meshoptFixture } from "./meshoptFixture.ts";

test("decodes real synthetic meshoptimizer bytes without changing the default refusal", async () => {
  const data = await meshoptFixture();
  assert.throws(() => openStaticGlb(data), /GLB/);
  const preview = await openMeshoptPreview(data);
  try {
    assert.deepEqual(preview.metrics, { vertices: 6, triangles: 2, dimensions: [1, 2, 3] });
    assert.deepEqual(Array.from(preview.geometry.getAttribute("position").array), coords);
  } finally { preview.dispose(); }
});
