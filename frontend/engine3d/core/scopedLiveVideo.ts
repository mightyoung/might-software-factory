import { validVersion } from "../schema/publishedPlayer.ts";
import { validSceneVideoPlane, type SceneVideoPlacement } from "../schema/sceneVideoPlacement.ts";

type Publication = Readonly<{ screenId: string; version: string }>;
type Session = {
  scope: Publication;
  stream: MediaStream;
  // Already aborted when a session ends before its handle is returned.
  terminal: AbortSignal;
  /** Start releasing this session only; no shared/global teardown. */
  close(): void;
};
type Transport = { open(scope: Publication, signal: AbortSignal): Promise<Session> };
type Target = {
  scope: Publication;
  placement: SceneVideoPlacement;
  surface: {
    setSceneVideoPlane(placement: SceneVideoPlacement, video: HTMLVideoElement): boolean;
    clearVideoSurface(): void;
  };
};
type Status = "connecting" | "playing" | "unavailable" | "ended" | "revoked" | "stopped";
type Attempt = {
  controller: AbortController;
  target: Target;
  session?: Session;
  video?: HTMLVideoElement;
  attached: boolean;
};

/**
 * Only for a validated, already loaded publication and its saved placement.
 * The caller exclusively owns the surface and must stop before showing a local
 * video, leaving the publication, or disposing the engine. No retry or I/O here.
 */
export function createScopedLiveVideo(
  transport: Transport,
  createVideo: () => HTMLVideoElement,
  report: (status: Status) => void,
) {
  let current: Attempt | undefined;

  const close = (session: Session) => { try { session.close(); } catch { /* local cleanup must still finish */ } };
  function stop(status?: Status) {
    const previous = current;
    if (!previous) return;
    current = undefined;
    previous.controller.abort();
    if (previous.attached) previous.target.surface.clearVideoSurface();
    if (previous.video) {
      previous.video.pause();
      previous.video.srcObject = null;
    }
    if (previous.session) close(previous.session);
    if (status) report(status);
  }

  async function start(attempt: Attempt) {
    const { target, controller } = attempt;
    const { scope } = target;
    const { signal } = controller;
    const finish = (status: Status) => { if (current === attempt) stop(status); };
    try {
      const session = await transport.open(scope, signal);
      if (current !== attempt) { close(session); return; }
      attempt.session = session;
      if (session.scope.screenId !== scope.screenId || session.scope.version !== scope.version) {
        finish("unavailable");
        return;
      }
      const terminal = () => finish(session.terminal.reason === "revoked" ? "revoked" : "ended");
      if (session.terminal.aborted) { terminal(); return; }
      session.terminal.addEventListener("abort", terminal, { once: true, signal });
      const [track] = session.stream.getVideoTracks();
      if (!track || track.readyState !== "live") { finish("ended"); return; }
      track.addEventListener("ended", () => finish("ended"), { once: true, signal });

      const video = createVideo();
      attempt.video = video;
      video.muted = video.playsInline = true;
      video.addEventListener("error", () => finish("unavailable"), { once: true, signal });
      video.srcObject = session.stream;
      await video.play();
      if (current !== attempt) return;
      if (!target.surface.setSceneVideoPlane(target.placement, video)) {
        finish("unavailable");
        return;
      }
      attempt.attached = true;
      report("playing");
    } catch { finish("unavailable"); }
  }

  return {
    replace(target?: Target) {
      stop();
      if (!target) return;
      const { scope, placement, surface } = target;
      if (typeof scope.screenId !== "string" || typeof scope.version !== "string" ||
          !/^[a-z][a-z0-9_-]{0,63}$/.test(scope.screenId) || !validVersion(scope.version) ||
          !validSceneVideoPlane(placement)) {
        report("unavailable");
        return;
      }
      const attempt = {
        target: { scope: Object.freeze({ screenId: scope.screenId, version: scope.version }), placement: { ...placement }, surface },
        controller: new AbortController(), attached: false,
      };
      current = attempt;
      report("connecting");
      if (current === attempt) void start(attempt);
    },
    stop: () => stop("stopped"),
  };
}
