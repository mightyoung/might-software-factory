import type { BoxVideoFace } from "../core/BoxVideoSurface.ts";
import type { SceneDocument } from "../schema/scene.ts";

const faces = ["+Z", "-Z", "+X", "-X", "+Y", "-Y"] as const satisfies readonly BoxVideoFace[];
const maxBytes = 64 * 1024 * 1024;
type SurfacePort = {
  setVideoSurface(device: string, face: BoxVideoFace, video: HTMLVideoElement): boolean;
  clearVideoSurface(): void;
};
type Preview = { video: HTMLVideoElement; url: string; id: string; face: BoxVideoFace };

export function mountSurfacePreview(form: HTMLFormElement, engine: SurfacePort | null, initial: SceneDocument) {
  const device = form.querySelector<HTMLSelectElement>("#surface-device")!;
  const face = form.querySelector<HTMLSelectElement>("#surface-face")!;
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
  function setScene(next: SceneDocument, reset = false) {
    const screenChanged = scene.screenId !== next.screenId;
    scene = next;
    if (reset || screenChanged || (active && !availableBox(active.id)) || (pending && !availableBox(pending.id))) {
      clear("场景已更新，请重新选择本地视频。");
      file.value = "";
    }
    const old = device.value;
    const boxes = next.devices.filter(item => "primitive" in item && item.primitive === "box");
    device.replaceChildren(...boxes.map(item => new Option(item.label, item.id)));
    if (availableBox(old)) device.value = old;
    apply.disabled = !engine || !boxes.length;
    if (!engine) status.textContent = "三维视口不可用，无法贴面。";
    else if (!boxes.length) status.textContent = "当前场景没有支持贴面的盒体设备。";
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    discardPending();
    stop.disabled = !active;
    const source = file.files?.[0];
    const target = availableBox(device.value);
    const targetFace = faces.find(item => item === face.value);
    if (!engine || !target || !targetFace || !source) return;
    if (!/\.(mp4|webm)$/i.test(source.name) || !source.size || source.size > maxBytes) {
      status.textContent = "请选择不超过 64 MiB 的 MP4 或 WebM 视频。";
      return;
    }
    const video = document.createElement("video");
    const candidate = { video, url: URL.createObjectURL(source), id: target.id, face: targetFace };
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
      if (!engine.setVideoSurface(candidate.id, candidate.face, video)) throw new Error();
      if (active) release(active);
      active = candidate;
      pending = undefined;
      video.onerror = () => { if (active === candidate) clear("视频已中断，已恢复设备材质。"); };
      status.textContent = `播放中：${target.label} · ${targetFace}。`;
    } catch {
      if (pending !== candidate) return;
      discardPending();
      stop.disabled = !active;
      status.textContent = active ? "未能打开新视频，原贴面仍在播放。" : "浏览器无法解码该视频。";
    }
  });
  stop.addEventListener("click", () => clear("已停止，设备恢复原材质。"));
  const dispose = () => { clear("请选择本地视频。"); file.value = ""; };
  setScene(initial);
  return { setScene, dispose };
}
