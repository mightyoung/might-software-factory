import assert from "node:assert/strict";
import { test } from "node:test";
import { exporterGlb, multiMeshGlb, syntheticGlb } from "./glbFixture.ts";
import { openStaticGlb, type StaticGlb } from "./glbIntake.ts";
import { PreviewSlot } from "./PreviewSlot.ts";

test("reads real indexed GLB triangles and actual bounds, not claimed metadata", () => {
  const model = openStaticGlb(syntheticGlb((doc) => { doc.accessors[0].max = [9, 9, 9]; }));
  assert.deepEqual(model.metrics, { vertices: 4, triangles: 4, dimensions: [2, 2, 2] });
  assert.equal(model.geometry.getIndex()!.count, 12);
  model.dispose();
});

test("rejects malformed, out-of-scope or out-of-budget GLB before display", () => {
  for (const input of [
    new ArrayBuffer(8 * 1024 * 1024 + 1),
    syntheticGlb().slice(0, -4),
    syntheticGlb((doc) => { doc.buffers[0].uri = "https://example.com/mesh.bin"; }),
    syntheticGlb((doc) => { doc.extensionsUsed = ["KHR_draco_mesh_compression"]; }),
    syntheticGlb((doc) => { doc.nodes[0].children = [0]; }),
    syntheticGlb((doc) => { doc.accessors[0].count = 100_001; }),
    syntheticGlb((doc) => { doc.bufferViews[0].byteLength = 900; }),
    syntheticGlb((_doc, bin) => { bin.setFloat32(0, Infinity, true); }),
    syntheticGlb((_doc, bin) => { bin.setUint16(48, 4, true); }),
  ]) assert.throws(() => openStaticGlb(input), /GLB/);
});

test("50 replacements and repeated clear dispose each owned geometry exactly once", () => {
  const slot = new PreviewSlot();
  let disposals = 0;
  const load = (i: number): StaticGlb => {
    const model = openStaticGlb(i % 2 === 0 ? syntheticGlb() : multiMeshGlb());
    model.geometry.addEventListener("dispose", () => disposals++);
    return model;
  };
  for (let i = 0; i < 50; i++) slot.replace(load(i));
  assert.equal(disposals, 49);
  slot.clear();
  slot.clear();
  assert.equal(disposals, 50);
  assert.equal(slot.current, null);
});

test("reads interleaved exporter normals, flat material and baked ancestor transforms", () => {
  const model = openStaticGlb(exporterGlb());
  assert.deepEqual(model.metrics, { vertices: 4, triangles: 2, dimensions: [3, 2, 1] });
  assert.deepEqual(Array.from(model.geometry.getAttribute("normal").array.slice(0, 3)), [0, 1, 0]);
  model.dispose();
});

test("rejects invalid exporter graph, overlapping attributes, bad normals, textures and extensions", () => {
  for (const input of [
    exporterGlb((doc) => { doc.nodes[1].children = [0]; }),
    exporterGlb((doc) => { doc.nodes.push({}); }),
    exporterGlb((doc) => { doc.nodes[0].children = [1, 1]; }),
    exporterGlb((doc) => { doc.nodes[1].scale = [0, 1, 1]; }),
    exporterGlb((doc) => { doc.nodes[1].translation = [10001, 0, 0]; }),
    exporterGlb((doc) => { doc.bufferViews[0].byteStride = 8; }),
    exporterGlb((doc) => { delete doc.bufferViews[0].byteStride; }),
    exporterGlb((doc) => { doc.bufferViews[1].byteOffset = 92; }),
    exporterGlb((doc) => { doc.nodes[1].matrix = [-1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]; }),
    exporterGlb((doc) => { doc.accessors[1].byteOffset = 8; }),
    exporterGlb((doc) => { doc.bufferViews[1].byteStride = 4; }),
    exporterGlb((_doc, bin) => { bin.setFloat32(16, 0, true); }),
    exporterGlb((doc) => { doc.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 }; }),
    exporterGlb((doc) => { doc.materials[0].extensions = { KHR_materials_unlit: {} }; }),
  ]) assert.throws(() => openStaticGlb(input), /GLB/);
});

test("transforms imported normals with inverse transpose under nonuniform scale", () => {
  const model = openStaticGlb(exporterGlb((doc, bin) => {
    delete doc.nodes[0].rotation;
    doc.nodes[0].matrix = [2,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
    [0, 1, 2, 3].forEach((i) => {
      bin.setFloat32(i * 24 + 12, Math.SQRT1_2, true);
      bin.setFloat32(i * 24 + 16, Math.SQRT1_2, true);
    });
  }));
  const n = model.geometry.getAttribute("normal");
  assert.ok(Math.abs(n.getX(0) - 1 / Math.sqrt(5)) < 1e-6);
  assert.ok(Math.abs(n.getY(0) - 2 / Math.sqrt(5)) < 1e-6);
  model.dispose();
});

test("flattens small branching and multi-root scenes, rebasing mixed indices and generating missing normals", () => {
  for (const separateRoots of [false, true]) {
    const model = openStaticGlb(multiMeshGlb(separateRoots));
    assert.deepEqual(model.metrics, { vertices: 6, triangles: 2, dimensions: [5, 2, 3] });
    assert.deepEqual(Array.from(model.geometry.getIndex()!.array), [0, 1, 2, 3, 4, 5]);
    const normals = model.geometry.getAttribute("normal");
    assert.equal(normals.getX(0), 1);
    assert.equal(normals.getZ(0), 0);
    assert.equal(normals.getY(3), -1);
    model.dispose();
  }
});

test("rejects invalid branching and applies vertex/index limits to the whole model", () => {
  for (const input of [
    multiMeshGlb(false, {}, (doc) => { doc.nodes[1].children = [2]; }),
    multiMeshGlb(false, {}, (doc) => { doc.nodes[2].children = [0]; }),
    multiMeshGlb(false, {}, (doc) => { doc.nodes[2].mesh = 0; }),
    multiMeshGlb(false, {}, (doc) => { doc.scenes[0].nodes = [0, 1]; }),
  ]) assert.throws(() => openStaticGlb(input), /GLB/);
  assert.throws(() => openStaticGlb(multiMeshGlb(false, {}, undefined, [60_000, 60_000])), /总顶点/);
  assert.throws(() => openStaticGlb(multiMeshGlb(false, {}, undefined, [3, 3], [300_000, 300_000])), /总三角/);
});

test("projects a frozen source hierarchy with benign names and per-mesh counts", () => {
  const model = openStaticGlb(multiMeshGlb(false, { root: "  工作组 ", secondMesh: "设备部件" }));
  assert.deepEqual(model.hierarchy, [{ index: 0, name: "工作组", children: [
    { index: 1, mesh: { index: 0, vertices: 3, triangles: 1 }, children: [] },
    { index: 2, mesh: { index: 1, name: "设备部件", vertices: 3, triangles: 1 }, children: [] },
  ] }]);
  const [root] = model.hierarchy;
  assert.ok(Object.isFrozen(model.hierarchy) && Object.isFrozen(root) && Object.isFrozen(root.children));
  assert.ok(Object.isFrozen(root.children[1].mesh));
  model.dispose();
  assert.equal(root.children.length, 2);
  const separate = openStaticGlb(multiMeshGlb(true));
  assert.deepEqual(separate.hierarchy.map(({ index }) => index), [0, 1]);
  separate.dispose();
});
