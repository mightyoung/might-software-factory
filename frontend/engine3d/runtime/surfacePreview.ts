import { validSceneVideoPlane, type SceneVideoPlacement } from "../core/SceneVideoPlane.ts";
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
  const status = form.querySelector<HTMLElement>("#surface-status")!;
  let scene = initial;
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
  }
  mode.addEventListener("change", updateFields);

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
    let placement: SceneVideoPlacement | undefined;
    if (placementMode === "floor" || placementMode === "upright") {
      const [x, y, z, width, height, yaw] = inputs.map(field => field.valueAsNumber);
      placement = { mode: placementMode, x, y: placementMode === "floor" ? 0 : y, z, width, height, yaw };
      if (!validSceneVideoPlane(placement)) {
        status.textContent = "请检查场景位置和尺寸，竖放视频的底边不能低于地面。";
        return;
      }
    } else if (!target || !targetFace) return;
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
  return { setScene, dispose };
}
