import { validSceneVideoPlane, type SceneVideoPlacement } from "../schema/sceneVideoPlacement.ts";
import type { BoxVideoFace } from "../core/BoxVideoSurface.ts";
import type { SceneDocument } from "../schema/scene.ts";

const faces = ["+Z", "-Z", "+X", "-X", "+Y", "-Y"] as const satisfies readonly BoxVideoFace[];
const maxBytes = 64 * 1024 * 1024;
type SurfacePort = {
  setVideoSurface(device: string, face: BoxVideoFace, video: HTMLVideoElement): boolean;
  setSceneVideoPlane(placement: SceneVideoPlacement, video: HTMLVideoElement): boolean;
  clearVideoSurface(): void;
};
type Preview = { video: HTMLVideoElement; url: string; id?: string };

export function mountSurfacePreview(form: HTMLFormElement, engine: SurfacePort | null, initial: SceneDocument) {
  const device = form.querySelector<HTMLSelectElement>("#surface-device")!;
  const face = form.querySelector<HTMLSelectElement>("#surface-face")!;
  const mode = form.querySelector<HTMLSelectElement>("#surface-mode")!;
  const inputs = ["x", "y", "z", "width", "height", "yaw"].map(key => form.querySelector<HTMLInputElement>(`#surface-${key}`)!);
  const file = form.querySelector<HTMLInputElement>("#surface-file")!;
  const apply = form.querySelector<HTMLButtonElement>("#surface-apply")!;
  const stop = form.querySelector<HTMLButtonElement>("#surface-stop")!;
  const savePlacement = form.querySelector<HTMLButtonElement>("#surface-save-placement")!;
  const clearPlacement = form.querySelector<HTMLButtonElement>("#surface-clear-placement")!;
  const placementStatus = form.querySelector<HTMLElement>("#surface-placement-status")!;
  const status = form.querySelector<HTMLElement>("#surface-status")!;
  let scene = initial;
  let savedPlacement: SceneVideoPlacement | undefined;
  let active: Preview | undefined;
  let pending: Preview | undefined;

  function release(preview: Preview) {
    preview.video.onerror = null;
    preview.video.pause();
    preview.video.removeAttribute("src");
    preview.video.load();
    preview.video.remove();
    URL.revokeObjectURL(preview.url);
  }
  function discardPending() {
    if (!pending) return;
    const stale = pending;
    pending = undefined;
    release(stale);
  }
  function clear(message: string) {
    discardPending();
    if (active) {
      engine?.clearVideoSurface();
      release(active);
      active = undefined;
    }
    stop.disabled = true;
    status.textContent = message;
  }
  function availableBox(id: string) {
    return scene.devices.find(item => item.id === id && "primitive" in item && item.primitive === "box");
  }
  function updateFields() {
    const onDevice = mode.value === "device";
    for (const field of [device, face, ...inputs]) {
      const enabled = field === device || field === face ? onDevice
        : !onDevice && (field.id !== "surface-y" || mode.value === "upright");
      field.disabled = !enabled;
      const label = field.closest("label");
      if (label) label.hidden = !enabled;
    }
    apply.disabled = !engine || (onDevice && !device.options.length);
    savePlacement.hidden = savePlacement.disabled = onDevice;
    clearPlacement.hidden = clearPlacement.disabled = !savedPlacement;
  }
  mode.addEventListener("change", updateFields);

  function readPlacement(): SceneVideoPlacement | undefined {
    const kind = mode.value;
    if (kind !== "floor" && kind !== "upright") return;
    const [x, y, z, width, height, yaw] = inputs.map(field => field.valueAsNumber);
    const placement: SceneVideoPlacement = { mode: kind, x, y: kind === "floor" ? 0 : y, z, width, height, yaw };
    return validSceneVideoPlane(placement) ? placement : undefined;
  }
  const invalidPlacementMessage = "请检查场景位置和尺寸，竖放视频的底边不能低于地面。";
  function restorePlacement(placement: SceneVideoPlacement | undefined) {
    savedPlacement = placement;
    placementStatus.textContent = placement ? "已恢复视频位置；重新选择本地视频即可预览。" : "";
    if (placement) {
      mode.value = placement.mode;
      for (const [index, key] of (["x", "y", "z", "width", "height", "yaw"] as const).entries())
        inputs[index].value = key === "y" && placement.mode === "floor"
          ? inputs[index].defaultValue : String(placement[key]);
    } else {
      mode.value = device.options.length ? "device" : "floor";
      for (const field of inputs) field.value = field.defaultValue;
    }
    updateFields();
  }
  savePlacement.addEventListener("click", () => {
    const placement = readPlacement();
    if (!placement) { placementStatus.textContent = invalidPlacementMessage; return; }
    savedPlacement = placement;
    placementStatus.textContent = "位置已记入当前草稿；导出后可重新读取。";
    updateFields();
  });
  clearPlacement.addEventListener("click", () => {
    savedPlacement = undefined;
    placementStatus.textContent = "已从当前草稿移除视频位置。";
    updateFields();
    mode.focus();
  });

  function setScene(next: SceneDocument, reset = false) {
    const screenChanged = scene.screenId !== next.screenId;
    scene = next;
    if (reset || screenChanged || (active?.id && !availableBox(active.id)) || (pending?.id && !availableBox(pending.id))) {
      clear("场景已更新，请重新选择本地视频。");
      file.value = "";
    }
    const old = device.value;
    const boxes = next.devices.filter(item => "primitive" in item && item.primitive === "box");
    device.replaceChildren(...boxes.map(item => new Option(item.label, item.id)));
    if (availableBox(old)) device.value = old;
    if (screenChanged || reset) restorePlacement(undefined);
    updateFields();
    if (!engine) status.textContent = "三维视口不可用，无法贴面。";
    else if (!boxes.length && !active && mode.value === "device") {
      mode.value = "floor";
      updateFields();
      status.textContent = "当前场景无可用盒体，可选择地面覆盖或场景竖放。";
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    discardPending();
    stop.disabled = !active;
    const source = file.files?.[0];
    const target = availableBox(device.value);
    const targetFace = faces.find(item => item === face.value);
    const placementMode = mode.value;
    if (!engine || !source) return;
    const placement = readPlacement();
    if (placementMode !== "device" && !placement) {
      status.textContent = invalidPlacementMessage;
      return;
    }
    if (placementMode === "device" && (!target || !targetFace)) return;
    if (!/\.(mp4|webm)$/i.test(source.name) || !source.size || source.size > maxBytes) {
      status.textContent = "请选择不超过 64 MiB 的 MP4 或 WebM 视频。";
      return;
    }
    const video = document.createElement("video");
    const candidate = { video, url: URL.createObjectURL(source), id: placement ? undefined : target?.id };
    pending = candidate;
    video.loop = video.muted = video.playsInline = true;
    video.setAttribute("aria-hidden", "true");
    video.className = "surface-media";
    video.src = candidate.url;
    form.append(video);
    stop.disabled = false;
    status.textContent = "正在读取本地视频…";
    try {
      await video.play();
      if (pending !== candidate) return;
      const installed = placement ? engine.setSceneVideoPlane(placement, video)
        : target && targetFace && engine.setVideoSurface(target.id, targetFace, video);
      if (!installed) throw new Error();
      if (active) release(active);
      active = candidate;
      pending = undefined;
      video.onerror = () => { if (active === candidate) clear("视频已中断，已移除视频画面。"); };
      status.textContent = placement ? `播放中：${placement.mode === "floor" ? "地面覆盖" : "场景竖放"}。`
        : `播放中：${target?.label} · ${targetFace}。`;
    } catch {
      if (pending !== candidate) return;
      discardPending();
      stop.disabled = !active;
      status.textContent = active ? "未能打开新视频，原视频仍在播放。" : "浏览器无法解码该视频。";
    }
  });
  stop.addEventListener("click", () => clear("已停止场景视频。"));
  const dispose = () => { clear("请选择本地视频。"); file.value = ""; };
  setScene(initial);
  return { setScene, dispose, restorePlacement, snapshotPlacement: () => savedPlacement };
}
