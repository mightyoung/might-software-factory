import { isLocalVideoFile, openLocalVideoFile } from "../core/localVideo.ts";
import type { SceneVideoPlacement } from "../schema/sceneVideoPlacement.ts";

type WorldVideoPort = {
  setSceneVideoPlane(placement: SceneVideoPlacement, video: HTMLVideoElement): boolean;
  clearVideoSurface(): void;
};

export function mountWorldVideo(section: HTMLElement) {
  const input = section.querySelector<HTMLInputElement>("#play-world-video-file")!;
  const stop = section.querySelector<HTMLButtonElement>("#play-world-video-stop")!;
  const status = section.querySelector<HTMLElement>("#play-world-video-status")!;
  let engine: WorldVideoPort | null = null;
  let placement: SceneVideoPlacement | undefined;
  let active: ReturnType<typeof openLocalVideoFile> | undefined;
  let pending: typeof active;
  function cancelPending() {
    const stale = pending;
    pending = undefined;
    stale?.dispose();
  }
  function clear(message: string) {
    cancelPending();
    if (active) {
      engine?.clearVideoSurface();
      active.dispose();
      active = undefined;
    }
    input.value = "";
    stop.disabled = true;
    status.textContent = message;
  }
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.value = "";
    if (!file || !engine || !placement) return;
    cancelPending();
    stop.disabled = !active;
    if (!isLocalVideoFile(file)) {
      status.textContent = "请选择不超过 64 MiB 的 MP4 或 WebM。" + (active ? "原视频继续播放。" : "");
      return;
    }
    const next = openLocalVideoFile(file, section, "play-world-media");
    pending = next;
    stop.disabled = false;
    status.textContent = "正在读取本地视频…";
    try {
      await next.video.play();
      if (pending !== next) return;
      if (!engine.setSceneVideoPlane(placement, next.video)) throw new Error();
      active?.dispose();
      active = next;
      pending = undefined;
      next.video.onerror = () => { if (active === next) clear("视频已中断。"); };
      status.textContent = placement.mode === "floor" ? "地面覆盖视频正在播放。" : "场景竖放视频正在播放。";
    } catch {
      if (pending !== next) return;
      cancelPending();
      stop.disabled = !active;
      status.textContent = active ? "无法播放新文件，原视频继续播放。" : "无法播放该本地视频。";
    }
  });
  stop.addEventListener("click", () => { clear("已停止本地视频。"); input.focus(); });
  return {
    replacePlacement(nextEngine: WorldVideoPort | null, nextPlacement: SceneVideoPlacement | undefined) {
      clear("请选择本地视频。");
      engine = nextEngine;
      placement = nextPlacement;
      section.hidden = !engine || !placement;
      input.disabled = section.hidden;
    },
    stop() {
      if (active || pending) clear("已停止本地视频。");
    },
  };
}
