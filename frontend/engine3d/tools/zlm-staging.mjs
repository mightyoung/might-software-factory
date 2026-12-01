/** Private helper for the opt-in, loopback-only RTSP acceptance. */
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const zlmImage = "zlmediakit/zlmediakit@sha256:6a1189ea2af2df66af3519bb984a0f7c146dc9cdac2a51ade3d7347aa27cd685";
const secretField = /^[A-Za-z0-9_.:+/=-]{1,128}$/;
const deletePath = "/index/api/delete_webrtc";
const dockerSocket = "--host=unix:///var/run/docker.sock";

export function zlmDeleteLocation(origin, location) {
  if (typeof location !== "string" || !location || location.length > 1024 || /[\u0000-\u0020\u007f]/.test(location)) {
    throw new Error("Invalid viewer resource");
  }
  const parsed = new URL(location, origin);
  const { searchParams: q } = parsed;
  const id = q.get("id"), token = q.get("token");
  if (parsed.origin !== origin || parsed.pathname !== deletePath || parsed.username || parsed.password || parsed.hash ||
      q.size !== 2 || q.getAll("id").length !== 1 || q.getAll("token").length !== 1 || !id || !token ||
      !secretField.test(id) || !secretField.test(token)) throw new Error("Invalid viewer resource");
  const url = new URL(deletePath, origin);
  url.search = new URLSearchParams({ id, token }).toString();
  return { id, url: url.href };
}

export async function prepareZlm(scratch, secret) {
  const config = join(scratch, "zlm.ini");
  const cidfile = join(scratch, "zlm.cid");
  await writeFile(config, `[api]
apiDebug=0
secret=${secret}
[general]
enableVhost=0
listen_ip=0.0.0.0
[hook]
enable=0
[http]
port=18889
sslport=0
[rtsp]
port=18854
sslport=0
[rtc]
port=18890
tcpPort=0
externIP=127.0.0.1
[rtmp]
port=0
sslport=0
[srt]
port=0
[rtp_proxy]
port=0
[shell]
port=0
[protocol]
enable_hls=0
enable_mp4=0
`, { mode: 0o444 });
  const id = async () => {
    try {
      const value = (await readFile(cidfile, "utf8")).trim();
      if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid owned container ID");
      return value;
    } catch (failure) { if (failure.code === "ENOENT") return null; throw failure; }
  };
  function docker(...args) {
    return execFileSync("docker", [dockerSocket, ...args], { encoding: "utf8", timeout: 4500,
      stdio: ["ignore", "pipe", "ignore"] }).trim();
  }
  return {
    args: [dockerSocket, "run", "--rm", "--pull=never", "--platform=linux/amd64", "--cidfile", cidfile,
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=512m", "--pids-limit=96",
      "-p", "127.0.0.1:18889:18889/tcp", "-p", "127.0.0.1:18854:18854/tcp", "-p", "127.0.0.1:18890:18890/udp",
      "--mount", "type=bind,src=" + config + ",dst=/run/msf-stage.ini,readonly",
      "--entrypoint", "/opt/media/bin/MediaServer", zlmImage, "-c", "/run/msf-stage.ini"],
    async ready() {
      const owned = await id();
      if (!owned) return false;
      try { return docker("inspect", "--format", "{{.State.Running}}", owned) === "true"; } catch { return false; }
    },
    async diagnostics() {
      try {
        const owned = await id();
        if (!owned) return { owned: false };
        const log = docker("logs", "--tail", "60", owned);
        return { owned: true, running: docker("inspect", "--format", "{{.State.Running}}", owned) === "true",
          reportsHttp: /TCP (?:server )?listening on.*18889/i.test(log),
          reportsRtsp: /TCP (?:server )?listening on.*18854/i.test(log),
          reportsPermission: /permission denied|read.only file system/i.test(log),
          reportsBindFailure: /address in use|failed to bind/i.test(log) };
      } catch { return { transportDiagnosticsAvailable: false }; }
    },
    async cleanup() {
      const owned = await id();
      if (!owned) return;
      try {
        docker("rm", "-f", owned);
      } catch {
        // --rm also removes a normally exited container. Verify the daemon responds and the owned ID is gone.
        const remaining = docker("ps", "-aq", "--no-trunc", "--filter", "id=" + owned);
        if (remaining) throw new Error("Could not remove the owned ZLM container");
      }
    },
  };
}
