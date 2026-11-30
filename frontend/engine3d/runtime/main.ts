import { mountMeshoptExperiment } from "./meshoptExperiment.ts";
import { createResizeHistory } from "../core/resizeHistory.ts";
import { mountAssetVerification } from "./assetVerification.ts";
import { mountPublication } from "./publication.ts";
import { mountTourEditor } from "./tourEditor.ts";
import { createPlayerSnapshot } from "../schema/playerSnapshot.ts";
import { mountSurfacePreview } from "./surfacePreview.ts";
import { mountSyntheticVideo } from "./video.ts";
import { MAX_STUDIO_BYTES, parseStudioSnapshot, serializeStudioSnapshot, hudKeys, type HudKey, type VideoSurface } from "../schema/studioSnapshot.ts";
import { mountPrefabPlacement, mountPrefabRelocation, mountPrefabRemoval } from "./prefabPlacement.ts";
import { placePrefab, relocatePrefab, removePrefab, type PrefabPlacement } from "../core/prefabPlacement.ts";
import { mountFloorplanEditor } from "./floorplanEditor.ts";
import { mountResizeGizmo } from "./resizeGizmo.ts";
import { resizeEquipment, resizeFaces, type ResizeFace } from "../core/equipmentResize.ts";
import { inspectPreviewUnits, type SourceUnit } from "../core/modelUnits.ts";
import { LocalAssetBank } from "../core/LocalAssetBank.ts";
import { MAX_GLB_BYTES, openStaticGlb, type StaticGlb, type StaticGlbNode } from "../core/glbIntake.ts";
import { mountEngine, type RenderStatus } from "../core/EngineKernel.ts";
import { SceneDocumentSchema, type ParametricEquipment, type SceneDocument } from "../schema/scene.ts";

let videoSurfaces: readonly VideoSurface[] | undefined;
let sample = SceneDocumentSchema.parse({
  schemaVersion: 1, screenId: "sample-workshop",
  devices: [
    { id: "pump-01", label: "循环泵 01", primitive: "cylinder", position: [-4, 0, 1], size: [2.4, 2.1, 2.4], state: "normal" },
    { id: "press-02", label: "成型机 02", primitive: "box", position: [1, 0, -2], size: [3, 3, 2], state: "warning" },
    { id: "fan-03", label: "排风装置 03", primitive: "box", position: [5, 0, 1], size: [2, 2, 2.6], state: "alarm" },
    { id: "conveyor-04", label: "传送带 04", position: [-3, 0, 6], state: "normal",
      equipment: { kind: "CONVEYOR", dimensions: { length: 4, width: 1, height: 0.9 } } },
    { id: "corridor-05", label: "廊道 05", position: [0, 0, -7], state: "normal",
      equipment: { kind: "CORRIDOR", dimensions: { length: 8, width: 1.8, height: 1.2 } } },
    { id: "robot-06", label: "机械臂 06", position: [5, 0, -4], state: "warning",
      equipment: { kind: "ROBOT_ARM", dimensions: { length: 2, width: 1.8, height: 2.2 } } },
    { id: "spiral-07", label: "螺旋传送机 07", position: [7, 0, 5], state: "normal",
      equipment: { kind: "SPIRAL_CONVEYOR", dimensions: { length: 3, width: 3, height: 3.3 } } },
  ],
});

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const selection = document.querySelector<HTMLParagraphElement>("#selection")!;
const overview = document.querySelector<HTMLButtonElement>("#overview")!;
const devices = document.querySelector<HTMLUListElement>("#devices")!;
const labels = { normal: "正常", warning: "预警", alarm: "告警" };
const messages: Record<RenderStatus, string> = {
  ready: "三维视口已就绪。",
  lost: "三维视口暂时中断。你仍可使用二维设备列表。",
  unavailable: "此设备无法使用 WebGL 2。请使用二维设备列表。",
};
let updateGizmo = () => {};
let renderStatus: RenderStatus = "unavailable";
let onThumbnailStatus = () => {};
let cancelGizmo = () => {};
const engine = mountEngine(canvas, sample, (state) => {
  renderStatus = state;
  status.textContent = messages[state];
  onThumbnailStatus();
  overview.disabled = state !== "ready";
  // Do not remove a temporarily lost canvas while the browser is restoring it.
  canvas.hidden = state === "unavailable";
  if (state !== "ready") updateGizmo();
}, () => updateGizmo(), { allowVisualReference: true });

const surfacePreview = mountSurfacePreview(document.querySelector<HTMLFormElement>("#surface-preview")!, engine, sample);

const buttons = new Map<string, HTMLButtonElement>();
const placedPrefabs = new Map<string, PrefabPlacement>();
let nextPrefabId = 1;
let selected: string | undefined;
let readVersion = 0;
const modelInput = document.querySelector<HTMLInputElement>("#local-model")!;
const modelResult = document.querySelector<HTMLParagraphElement>("#model-result")!;
const modelError = document.querySelector<HTMLParagraphElement>("#model-error")!;
const wallStatus = document.querySelector<HTMLParagraphElement>("#wall-preview-status")!;
let wallCount = 0;
function displayWallStatus() {
  wallStatus.hidden = !engine || !wallCount || Boolean(inspection);
  wallStatus.textContent = wallCount ? `三维墙体 ${wallCount} 条，高 3 米，厚 0.2 米。` : "";
}
const modelClose = document.querySelector<HTMLButtonElement>("#close-model")!;
const modelUnit = document.querySelector<HTMLSelectElement>("#model-unit")!;
const unitWarning = document.querySelector<HTMLParagraphElement>("#unit-warning")!;
const resizeTool = document.querySelector<HTMLFieldSetElement>("#resize-tool")!;
const resizeResult = document.querySelector<HTMLParagraphElement>("#resize-result")!;
const resizeFace = document.querySelector<HTMLSelectElement>("#resize-face")!;
let inspection: { name: string; metrics: StaticGlb["metrics"]; rendered: boolean; source: ArrayBuffer | null } | null = null;
const bank = new LocalAssetBank();
const bankList = document.querySelector<HTMLUListElement>("#model-bank")!;
const bankInfo = document.querySelector<HTMLParagraphElement>("#model-bank-info")!;
const saveModel = document.querySelector<HTMLButtonElement>("#save-model")!;
const exportAssets = document.querySelector<HTMLButtonElement>("#export-asset-metadata")!;
exportAssets.addEventListener("click", () => {
  const manifest = bank.manifest();
  if (manifest.assets.length) downloadSnapshot(JSON.stringify(manifest, null, 2), "might-local-asset-metadata-v1.json");
});
function renderBank() {
  const assets = bank.list();
  exportAssets.hidden = assets.length === 0;
  bankList.replaceChildren(...assets.map((asset) => {
    const row = document.createElement("li");
    const load = document.createElement("button"), remove = document.createElement("button");
    load.type = remove.type = "button";
    load.textContent = `预览 ${asset.name}`;
    remove.textContent = `移除 ${asset.name}`;
    load.addEventListener("click", () => {
      const bytes = bank.read(asset.id);
      if (bytes) {
        readVersion++;
        meshopt.cancel();
        error();
        showLocalModel(asset.name, bytes, asset.sourceUnit);
      }
    });
    remove.addEventListener("click", () => {
      bank.remove(asset.id);
      renderBank();
      bankInfo.textContent = `已从会话模型库移除 ${asset.name}。`;
      bankInfo.focus();
    });
    const info = document.createElement("p");
    const unit = asset.sourceUnit === "mm" ? "毫米" : "米";
    const sizes = asset.dimensionsMetres.map((value) => Number(value.toFixed(6))).join(" × ");
    info.textContent = `源单位：${unit}；${sizes} 米；${asset.metrics.triangles} 个三角面；SHA-256 ${asset.id.slice(0, 12)}…`;
    row.append(load, " ", remove, info);
    return row;
  }));
}
saveModel.addEventListener("click", async () => {
  const current = inspection;
  if (!current?.source || saveModel.disabled) return;
  saveModel.disabled = true;
  try {
    const existing = new Set(bank.list().map((asset) => asset.id));
    const sourceUnit: SourceUnit = modelUnit.value === "mm" ? "mm" : "m";
    const stored = await bank.register(current.name, current.source, sourceUnit);
    renderBank();
    bankInfo.textContent = existing.has(stored.id) ? `文件内容相同，沿用 ${stored.name} 及首次登记的源单位。`
      : `已留存 ${stored.name}。模型库共 ${bank.list().length} 个。`;
  } catch (cause) {
    bankInfo.textContent = cause instanceof Error ? cause.message : "无法加入会话模型库。";
  } finally {
    saveModel.disabled = false;
  }
});
const hierarchy = document.querySelector<HTMLDetailsElement>("#model-hierarchy")!;
const nodes = document.querySelector("#model-nodes")!;
function showHierarchy(roots: readonly StaticGlbNode[] = []) {
  function row(node: StaticGlbNode): HTMLLIElement {
    const entry = document.createElement("li");
    const mesh = node.mesh;
    entry.textContent = `节点 #${node.index}${node.name ? ` · ${node.name}` : ""}`
      + (mesh ? ` / 网格 #${mesh.index}${mesh.name ? ` · ${mesh.name}` : ""}（${mesh.vertices} 顶点，${mesh.triangles} 面）` : "");
    if (node.children.length) {
      const children = document.createElement("ul");
      children.append(...node.children.map(row));
      entry.append(children);
    }
    return entry;
  }
  nodes.replaceChildren(...roots.map(row));
  hierarchy.hidden = !roots.length;
  hierarchy.open = false;
}
const thumbnailCanvas = document.querySelector<HTMLCanvasElement>("#model-thumbnail")!;
const thumbnailButton = document.querySelector<HTMLButtonElement>("#model-thumbnail-button")!;
const thumbnailMessage = document.getElementById("model-thumbnail-status")!;
function resetThumbnail() {
  engine?.cancelPreviewThumbnail();
  thumbnailCanvas.hidden = true;
  thumbnailCanvas.getContext("2d")?.clearRect(0, 0, thumbnailCanvas.width, thumbnailCanvas.height);
  thumbnailButton.hidden = !inspection?.rendered;
  thumbnailButton.disabled = renderStatus !== "ready";
  thumbnailMessage.textContent = inspection?.rendered && renderStatus === "lost"
    ? "三维视口中断，恢复后可重新生成缩略图。" : "";
}
onThumbnailStatus = resetThumbnail;
thumbnailButton.addEventListener("click", () => {
  const selected = inspection;
  if (!selected?.rendered || thumbnailButton.disabled) return;
  resetThumbnail();
  thumbnailButton.disabled = true;
  thumbnailMessage.textContent = "正在生成缩略图…";
  const finish = (captured: boolean) => {
    if (inspection !== selected) return;
    thumbnailButton.disabled = renderStatus !== "ready";
    thumbnailCanvas.hidden = !captured;
    thumbnailMessage.textContent = captured ? "已生成 128 × 96 像素的临时缩略图。" : "当前无法生成缩略图。";
  };
  if (!engine?.requestPreviewThumbnail(thumbnailCanvas, finish)) finish(false);
});
const meshopt = mountMeshoptExperiment((name, bytes) => showLocalModel(name, bytes, "m", true),
  () => { readVersion++; }, () => closeModel());
function showLocalModel(name: string, source: ArrayBuffer, sourceUnit: SourceUnit = "m", experimental = false) {
  const model = openStaticGlb(source);
  const rendered = engine?.showModel(model);
  if (!rendered) model.dispose();
  if (!experimental) meshopt.reset();
  modelUnit.value = sourceUnit;
  modelUnit.disabled = experimental;
  inspection = { name, metrics: model.metrics, rendered: Boolean(rendered), source: experimental ? null : source };
  resetThumbnail();
  showHierarchy(model.hierarchy);
  displayInspection();
  displayWallStatus();
  modelClose.hidden = false;
  saveModel.hidden = experimental;
}
function displayInspection() {
  const unit: SourceUnit = modelUnit.value === "mm" ? "mm" : "m";
  if (!inspection) { modelResult.textContent = ""; unitWarning.hidden = true; return; }
  const { name, metrics: { vertices, triangles, dimensions }, rendered } = inspection;
  const report = inspectPreviewUnits(dimensions, unit);
  const sizes = report.meters.map((v) => Number(v.toFixed(6))).join(" × ");
  modelResult.textContent = `${name}：${triangles} 个三角面，${vertices} 个顶点，${sizes} 米。${rendered ? "" : "当前只能查看模型数据。"}`;
  unitWarning.textContent = report.checkUnits ? "最大边超过 500 米。请核对源单位，系统不会自动换算。" : "";
  unitWarning.hidden = !report.checkUnits;
}
modelUnit.addEventListener("change", () => { resetThumbnail(); displayInspection(); });
type Device = SceneDocument["devices"][number];
const isPresetConveyor = (device: Device): device is Extract<Device, { equipment: ParametricEquipment }> =>
  device.id === "conveyor-04" && "equipment" in device && device.equipment.kind === "CONVEYOR";
const selectedParametric = () => sample.devices.find((item) =>
  item.id === selected && "equipment" in item && !placedPrefabs.has(item.id));
const canResizeFace = (kind: ParametricEquipment["kind"], face: ResizeFace) =>
  face === "+Y" || (resizeFaces.includes(face) && (kind === "CONVEYOR" || kind === "CORRIDOR"));
function displayResize() {
  const item = selectedParametric();
  resizeTool.hidden = !item;
  if (!item || !("equipment" in item)) return;
  for (const option of resizeFace.options) {
    option.disabled = !canResizeFace(item.equipment.kind, option.value as ResizeFace);
  }
  if (!canResizeFace(item.equipment.kind, resizeFace.value as ResizeFace)) resizeFace.value = "+Y";
  const { length, width, height } = item.equipment.dimensions;
  resizeResult.textContent = `长 ${length} · 宽 ${width} · 高 ${height} 米。`;
}
const resizeHistory = createResizeHistory();
const undoResize = document.querySelector<HTMLButtonElement>("#resize-undo")!;
const redoResize = document.querySelector<HTMLButtonElement>("#resize-redo")!;
const historyStatus = document.getElementById("resize-history-status")!;
function syncResizeHistory(message = "") {
  undoResize.disabled = !resizeHistory.canUndo();
  redoResize.disabled = !resizeHistory.canRedo();
  historyStatus.textContent = message;
}
function commitScene(next: typeof sample) {
  cancelGizmo();
  if (engine && !engine.replaceScene(next)) return false;
  sample = next;
  surfacePreview.setScene(sample);
  return true;
}
function recordResize(next: typeof sample, id: string) {
  const prior = sample;
  if (!commitScene(next)) return false;
  resizeHistory.record(prior, next, id);
  syncResizeHistory();
  return true;
}
function applyResizeHistory(direction: "undo" | "redo") {
  const result = resizeHistory.step(direction, sample, commitScene);
  if (!result) { syncResizeHistory("无法应用该尺寸历史。"); return; }
  selectDevice(sample.devices.find((device) => device.id === result.id));
  displayConveyorPreset();
  syncResizeHistory(direction === "undo" ? "已撤销尺寸调整。" : "已重做尺寸调整。");
  const [current, opposite] = direction === "undo" ? [undoResize, redoResize] : [redoResize, undoResize];
  if (current.disabled) opposite.focus();
}
undoResize.addEventListener("click", () => applyResizeHistory("undo"));
redoResize.addEventListener("click", () => applyResizeHistory("redo"));

function adjustSelected(delta: number, face = resizeFace.value as ResizeFace) {
  const item = selectedParametric();
  if (!item || !("equipment" in item)) return;
  if (!canResizeFace(item.equipment.kind, face)) { displayResize(); return; }
  const change = resizeEquipment(item.equipment, face, delta);
  const [dx, dy, dz] = change.positionDelta;
  const [x, y, z] = item.position;
  const updated = SceneDocumentSchema.safeParse({
    ...sample, devices: sample.devices.map((device) => device.id === item.id
      ? { ...item, position: [x + dx, y + dy, z + dz],
        equipment: { ...item.equipment, dimensions: change.dimensions } } : device),
  });
  if (!updated.success) { resizeResult.textContent = "尺寸调整会超出场景范围。"; return; }
  if (!recordResize(updated.data, item.id)) { resizeResult.textContent = "无法更新当前三维场景。"; return; }
  closeModel();
  engine?.focus(item.id);
  if (isPresetConveyor(item)) displayConveyorPreset();
  displayResize();
}
document.querySelector("#resize-in")!.addEventListener("click", () => adjustSelected(-0.5));
document.querySelector("#resize-out")!.addEventListener("click", () => adjustSelected(+0.5));
function error(message = "") {
  modelError.textContent = message;
  modelError.hidden = !message;
}
function closeModel() {
  readVersion++;
  meshopt.reset();
  modelUnit.disabled = false;
  engine?.hideModel(selected);
  inspection = null;
  resetThumbnail();
  showHierarchy();
  displayInspection();
  displayWallStatus();
  modelClose.hidden = true;
  saveModel.hidden = true;
  error();
}
modelClose.addEventListener("click", () => { closeModel(); modelInput.focus(); });
modelInput.addEventListener("change", async () => {
  const file = modelInput.files?.[0];
  modelInput.value = "";
  if (!file) return;
  const mine = ++readVersion;
  meshopt.cancel();
  error();
  if (!file.name.toLowerCase().endsWith(".glb") || file.size > MAX_GLB_BYTES) {
    error("请选择不超过 8 MiB 的 .glb 文件。");
    return;
  }
  try {
    const bytes = await file.arrayBuffer();
    if (mine !== readVersion) return;
    showLocalModel(file.name, bytes);
  } catch (cause) {
    if (mine === readVersion) error(cause instanceof Error && cause.message.startsWith("GLB：")
      ? cause.message : "无法读取该本地文件。");
  }
});
const showPrefabRelocation = mountPrefabRelocation((metres) => {
  const pin = selected ? placedPrefabs.get(selected) : undefined;
  if (!pin) throw new Error("请选择本页放置的组件实例。");
  const moved = relocatePrefab(sample, pin, metres);
  cancelGizmo();
  if (engine && !engine.replaceScene(moved.scene)) throw new Error("无法更新当前三维场景。");
  sample = moved.scene;
  surfacePreview.setScene(sample);
  placedPrefabs.set(pin.deviceId, moved.placement);
  showPrefabRemoval(moved.placement);
  return moved.placement;
});
const showPrefabRemoval = mountPrefabRemoval((pin) => {
  if (selected !== pin.deviceId || placedPrefabs.get(pin.deviceId) !== pin) throw new Error("所选组件实例已变化。");
  const tour = tourEditor.snapshot();
  const next = removePrefab(sample, pin, tour);
  // Scene replacement disposes the old scene resources only on success.
  cancelGizmo();
  if (engine && !engine.replaceScene(next)) throw new Error("无法更新当前三维场景。");
  sample = next;
  surfacePreview.setScene(sample);
  placedPrefabs.delete(pin.deviceId);
  buttons.get(pin.deviceId)?.closest("li")?.remove();
  buttons.delete(pin.deviceId);
  tourEditor.setScene(sample, tour);
  updateDeviceSelection();
  engine?.focus();
  displayResize();
  (buttons.values().next().value ?? overview).focus();
});
function updateDeviceSelection(device?: typeof sample.devices[number]) {
  const pin = device ? placedPrefabs.get(device.id) : undefined;
  const dimensions = device && "equipment" in device ? device.equipment.dimensions : undefined;
  selection.textContent = device ? `已选：${device.label} · ${labels[device.state]}`
    + (pin && dimensions ? ` · ${pin.prefabId} · v${pin.version} · 长 ${dimensions.length} 米` : "") : "未选中设备。";
  for (const [id, button] of buttons) button.setAttribute("aria-pressed", String(id === device?.id));
  selected = device?.id;
  showPrefabRelocation(pin);
  showPrefabRemoval(pin);
}
function selectDevice(device?: typeof sample.devices[number]) {
  updateDeviceSelection(device);
  closeModel();
  displayResize();
}
function registerDeviceButton(device: typeof sample.devices[number], pin?: PrefabPlacement) {
  const row = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = `${device.label} · ${labels[device.state]}` + (pin ? ` · ${pin.prefabId} · v${pin.version}` : "");
  button.setAttribute("aria-pressed", "false");
  button.addEventListener("click", () => selectDevice(sample.devices.find(({ id }) => id === device.id)));
  buttons.set(device.id, button);
  row.append(button);
  devices.append(row);
}
function renderDevices() {
  buttons.clear();
  devices.replaceChildren();
  for (const device of sample.devices) registerDeviceButton(device, placedPrefabs.get(device.id));
}
renderDevices();
mountPrefabPlacement((template, metres) => {
  while (sample.devices.some(({ id }) => id === `prefab-instance-${nextPrefabId}`)) nextPrefabId++;
  const result = placePrefab(sample, template, `prefab-instance-${nextPrefabId}`, metres);
  cancelGizmo();
  if (engine && !engine.replaceScene(result.scene)) throw new Error("无法更新当前三维场景。");
  nextPrefabId++;
  sample = result.scene;
  surfacePreview.setScene(sample);
  tourEditor.setScene(sample);
  placedPrefabs.set(result.device.id, result.placement);
  registerDeviceButton(result.device, result.placement);
  selectDevice(result.device);
  return result.placement;
});
overview.addEventListener("click", () => selectDevice());
const conveyorTool = document.querySelector<HTMLFieldSetElement>("#conveyor-tool")!;
const lengthSelect = document.querySelector<HTMLSelectElement>("#conveyor-length")!;
const rebuild = document.querySelector<HTMLParagraphElement>("#conveyor-rebuild")!;
const customLength = new Option();
customLength.disabled = true;
function displayConveyorPreset() {
  const conveyor = sample.devices.find(isPresetConveyor);
  conveyorTool.hidden = !conveyor;
  if (!conveyor) return;
  const { length } = conveyor.equipment.dimensions;
  if (length === 4 || length === 8) {
    customLength.remove();
  } else {
    customLength.value = String(length);
    customLength.text = `${length}（自定义）`;
    lengthSelect.prepend(customLength);
  }
  lengthSelect.value = String(length);
  rebuild.textContent = `当前长度：${length} 米。`;
}
displayConveyorPreset();
lengthSelect.addEventListener("change", () => {
  const conveyor = sample.devices.find(isPresetConveyor);
  const length = Number(lengthSelect.value);
  if (!conveyor || (length !== 4 && length !== 8) || length === conveyor.equipment.dimensions.length) return;
  const next = SceneDocumentSchema.parse({
    ...sample,
    devices: sample.devices.map((device) => device === conveyor
      ? { ...conveyor, equipment: { ...conveyor.equipment, dimensions: { ...conveyor.equipment.dimensions, length } } }
      : device),
  });
  if (!recordResize(next, conveyor.id)) { displayConveyorPreset(); syncResizeHistory("无法更新当前三维场景。"); return; }
  displayConveyorPreset();
  displayResize();
});
const gizmo = mountResizeGizmo(document.querySelector("#resize-gizmo")!, canvas, () => {
  const item = selectedParametric();
  if (!item || !("equipment" in item)) return [];
  const { kind, dimensions } = item.equipment;
  return engine?.projectedHandles(item.id, dimensions).filter(({ face }) => canResizeFace(kind, face)) ?? [];
}, (delta, face, id) => { if (selected === id) adjustSelected(delta, face); });
updateGizmo = gizmo.update;
cancelGizmo = gizmo.cancel;
window.addEventListener("pagehide", (event) => {
  readVersion++;
  if (inspection?.source === null) closeModel();
  else meshopt.cancel();
  if (!event.persisted) { surfacePreview.dispose(); engine?.dispose(); }
});

const planEditor = mountFloorplanEditor((snapshot) => {
  wallCount = engine?.replaceFloorplan(snapshot) ? snapshot.walls.length : 0;
  displayWallStatus();
});

const hudChecks = Array.from(document.querySelectorAll<HTMLInputElement>("#hud-editor input"));
const selectedHud = () => {
  const keys = hudChecks.filter((input) => input.checked).map((input) => input.value as HudKey);
  return keys.length === hudKeys.length ? undefined : keys;
};
function restoreHud(keys: readonly HudKey[]) {
  for (const input of hudChecks) input.checked = keys.includes(input.value as HudKey);
}
const tourEditor = mountTourEditor();
tourEditor.setScene(sample);
const importDraft = document.querySelector<HTMLInputElement>("#snapshot-import")!;
const draftStatus = document.querySelector<HTMLParagraphElement>("#snapshot-status")!;
const draftError = document.querySelector<HTMLParagraphElement>("#snapshot-error")!;
function snapshotError(message = "") {
  draftError.textContent = message;
  draftError.hidden = !message;
}
function downloadSnapshot(raw: string, filename: string) {
  const url = URL.createObjectURL(new Blob([raw], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
document.querySelector("#player-export")!.addEventListener("click", async () => {
  try {
    downloadSnapshot(await createPlayerSnapshot(serializeStudioSnapshot(sample, planEditor.snapshot(), tourEditor.snapshot(), selectedHud(), videoSurfaces)), "might-player-v1.json");
    snapshotError();
    draftStatus.textContent = "离线放映文件已交给浏览器下载。";
  } catch (cause) { snapshotError(cause instanceof Error ? cause.message : "放映文件生成失败。"); }
});
document.querySelector("#snapshot-export")!.addEventListener("click", () => {
  try {
    downloadSnapshot(serializeStudioSnapshot(sample, planEditor.snapshot(), tourEditor.snapshot(), selectedHud(), videoSurfaces), "might-scene-draft.json");
    snapshotError();
    draftStatus.textContent = "场景草稿已交给浏览器下载。";
  } catch (cause) {
    snapshotError(cause instanceof Error ? cause.message : "场景草稿导出失败。");
  }
});
let snapshotRevision = 0;
importDraft.addEventListener("change", async () => {
  const file = importDraft.files?.[0];
  importDraft.value = "";
  if (!file) return;
  const mine = ++snapshotRevision;
  try {
    if (!file.name.toLowerCase().endsWith(".json") || file.size > MAX_STUDIO_BYTES)
      throw new Error("请选择不超过 256 KiB 的 JSON 场景草稿。");
    const raw = await file.text();
    if (mine !== snapshotRevision) return;
    const next = parseStudioSnapshot(raw);
    // Validate all shapes before mutating either visible editor.
    if (!commitScene(next.scene)) throw new Error("无法更新当前三维场景。");
    surfacePreview.setScene(sample, true);
    videoSurfaces = next.videoSurfaces;
    resizeHistory.clear();
    syncResizeHistory();
    visualReference.resetScene();
    // Scene files contain device values, not session-local prefab pins.
    placedPrefabs.clear();
    nextPrefabId = 1;
    renderDevices();
    selectDevice();
    planEditor.restore(next.floorplan);
    tourEditor.setScene(sample, next.cameraTour ?? []);
    restoreHud(next.hudWidgets ?? hudKeys);
    displayConveyorPreset();
    snapshotError();
    draftStatus.textContent = `已读取 ${sample.screenId}，共 ${sample.devices.length} 个设备。`;
  } catch (cause) {
    if (mine === snapshotRevision) snapshotError(cause instanceof Error ? cause.message : "场景草稿读取失败。");
  }
});

mountSyntheticVideo();

mountPublication(() => ({ screenId: sample.screenId,
  raw: () => serializeStudioSnapshot(sample, planEditor.snapshot(), tourEditor.snapshot(), selectedHud(), videoSurfaces) }), downloadSnapshot);


const visualReference = mountAssetVerification((asset, bytes, point) => {
  const candidate = openStaticGlb(bytes);
  let owned = false;
  try {
    owned = engine?.placeVisualReference(candidate, asset.sourceUnit, point) ?? false;
    if (owned) resetThumbnail();
    if (!owned) throw new Error("三维视口不可用，无法放置参考。");
    closeModel();
  } finally { if (!owned) candidate.dispose(); }
}, () => { engine?.removeVisualReference(); resetThumbnail(); });
