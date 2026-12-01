/** Private helper for the opt-in, loopback-only RTSP acceptance. */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gowvpConfig, gowvpImage } from "./gowvp-staging.mjs";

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

export function zlmBuildHash(payload) {
  const hash = payload?.data?.commitHash;
  return payload?.code === 0 && typeof hash === "string" && /^[a-f0-9]{7,40}$/i.test(hash)
    ? hash.toLowerCase() : null;
}

export async function prepareZlm(scratch, secret, controlKey) {
  const config = join(scratch, "zlm.ini");
  const withControl = controlKey !== undefined;
  const controlConfig = join(scratch, "config.toml");
  if (withControl) await writeFile(controlConfig, gowvpConfig({
    controlKey, mediaKey: secret, password: randomBytes(16).toString("hex"),
  // The private scratch directory is 0700. Within the throwaway container the
  // copy must be readable even when the image runs a different uid without DAC override.
  }), { mode: 0o644 });
  const owner = randomBytes(16).toString("hex");
  const name = "msf-zlm-" + owner;
  const containerId = /^[0-9a-f]{64}$/;
  let ownedId;
  await writeFile(config, `[api]
apiDebug=0
secret=${secret}
[general]
enableVhost=0
listen_ip=0.0.0.0
streamNoneReaderDelayMS=120000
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
  // The combined image hot-writes callback settings inside its disposable
  // container; host access still requires traversing the private scratch dir.
  `, { mode: withControl ? 0o666 : 0o444 });
  if (withControl) {
    const { chmod } = await import("node:fs/promises");
    await chmod(config, 0o666);
  }
  function docker(...args) {
    return execFileSync("docker", [dockerSocket, ...args], { encoding: "utf8", timeout: 4500,
      stdio: ["ignore", "pipe", "ignore"] }).trim();
  }
  function recoverOwnedId() {
    const listed = docker("ps", "-aq", "--no-trunc", "--filter", "name=^/" + name + "$",
      "--filter", "label=msf.staging-owner=" + owner);
    if (listed && !containerId.test(listed)) throw new Error("Invalid owned container ID");
    return listed;
  }
  return {
    create() {
      const launch = withControl ? ["-p", "127.0.0.1:18888:15123/tcp",
        "--entrypoint", "/opt/media/bin/gowvp", gowvpImage, "-conf", "/opt/media/bin/configs"] :
        ["--mount", "type=bind,src=" + config + ",dst=/run/msf-stage.ini,readonly",
          "--entrypoint", "/opt/media/bin/MediaServer", zlmImage, "-c", "/run/msf-stage.ini"];
      const value = docker("create", "--name", name, "--label", "msf.staging-owner=" + owner,
        "--pull=never", "--platform=linux/amd64", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--memory=512m", "--pids-limit=96", "-p", "127.0.0.1:18889:18889/tcp",
        "-p", "127.0.0.1:18854:18854/tcp", "-p", "127.0.0.1:18890:18890/udp",
        ...launch);
      if (!containerId.test(value)) throw new Error("Invalid owned container ID");
      ownedId = value;
      if (withControl) {
        docker("cp", controlConfig, ownedId + ":/opt/media/bin/configs/config.toml");
        docker("cp", config, ownedId + ":/opt/media/bin/configs/zlm.ini");
      }
      return [dockerSocket, "start", "--attach", ownedId];
    },
    ready() {
      try { return docker("inspect", "--format", "{{.State.Running}}", ownedId) === "true"; } catch { return false; }
    },
    async diagnostics() {
      try {
        const owned = ownedId || recoverOwnedId();
        if (!owned) return { owned: false };
        // Docker returns stdout and stderr separately; keep both private and only emit classifications.
        const captured = spawnSync("docker", [dockerSocket, "logs", "--tail", "120", owned],
          { encoding: "utf8", timeout: 4500, maxBuffer: 256 * 1024 });
        const log = (captured.stdout ?? "") + (captured.stderr ?? "");
        const exit = docker("inspect", "--format", "{{.State.ExitCode}}", owned);
        return { owned: true, running: docker("inspect", "--format", "{{.State.Running}}", owned) === "true",
          containerExit: /^[0-9]{1,3}$/.test(exit) ? Number(exit) : null,
          reportsHttp: /TCP (?:server )?listening on.*18889/i.test(log),
          reportsRtsp: /TCP (?:server )?listening on.*18854/i.test(log),
          reportsPermission: /permission denied|read.only file system/i.test(log),
          reportsBindFailure: /address in use|failed to bind/i.test(log),
          reportsInvalidConfig: /toml|SetupConfig|invalid (?:config|parameter)|unmarshal/i.test(log),
          reportsDatabaseFailure: /database.*(?:failed|error)|sqlite.*(?:error|failed)|unable to open database/i.test(log),
          reportsGoPanic: /\bpanic:/i.test(log),
          reportsDependencyFailure: /shared librar|GLIBC_|not found.*\.so/i.test(log),
          reportsMediaChildExit: /MediaServer.*(?:exit|退出)|zlm.*运行失败/i.test(log),
          reportsControlStart: /服务启动成功|starting http|listening.*15123/i.test(log),
          reportsHttpConfig: /\bHTTPPort\b|http.*timeout/i.test(log),
          deniesControlConfigRead: /config\.toml[^\r\n]*permission denied/i.test(log),
          deniesMediaConfigRead: /zlm\.ini[^\r\n]*permission denied/i.test(log),
          deniesLogAccess: /logs?[^\r\n]*permission denied/i.test(log),
          deniesDatabaseAccess: /staging\.db[^\r\n]*permission denied/i.test(log),
          reportsDurationParseFailure: /unknown unit|invalid duration|time: missing unit/i.test(log) };
      } catch { return { transportDiagnosticsAvailable: false }; }
    },
    cleanup() {
      const owned = ownedId || recoverOwnedId();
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
