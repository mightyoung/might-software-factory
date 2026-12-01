/** Opt-in loopback acceptance; no live cameras, deploy changes, or network downloads. */
import assert from "node:assert/strict";
import { fork, spawn, spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as tcpServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { createServer } from "vite";
import { prepareZlm, zlmBuildHash, zlmDeleteLocation, zlmImage } from "./zlm-staging.mjs";
import { channelId, controlOrigin, controlResponse, gowvpImage, selectedChannel, sourcePath } from "./gowvp-staging.mjs";

const [binArg, clipArg, evidenceDir] = process.argv.slice(2);
const useGoWvp = binArg === "--gowvp";
const useZlm = binArg === "--zlm" || useGoWvp;
if (process.argv.length < 4 || process.argv.length > 5 || (!useZlm && !isAbsolute(binArg)) || !isAbsolute(clipArg) ||
    (evidenceDir !== undefined && !isAbsolute(evidenceDir))) {
  console.error("usage: node tools/rtsp-staging.mjs /absolute/mediamtx|--zlm|--gowvp /absolute/test-video.mp4 [/absolute/new-evidence-dir]");
  process.exit(2);
}
const bridgeOrigin = process.env.MSF_STUDIO_STAGE_ORIGIN;
const bridgeKey = process.env.MSF_STUDIO_STAGE_KEY;
// Keep the capability in this process; spawned gateway and Chromium processes do not need it.
delete process.env.MSF_STUDIO_STAGE_ORIGIN;
delete process.env.MSF_STUDIO_STAGE_KEY;
const bridge = bridgeOrigin !== undefined || bridgeKey !== undefined;
if (bridge && (!useGoWvp || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(bridgeOrigin ?? "") ||
    Number(bridgeOrigin.split(":").at(-1)) > 65535 || !/^[a-f0-9]{64}$/.test(bridgeKey ?? ""))) {
  console.error("Invalid Studio loopback bridge configuration");
  process.exit(2);
}
const deadlineMode = process.env.MSF_STAGE_VIEWER_DEADLINE;
const deadlineProbe = deadlineMode !== undefined;
if (deadlineProbe && (!useGoWvp || bridge || !["restart-before", "restart-after"].includes(deadlineMode))) {
  console.error("The deadline fixture requires standalone loopback GoWVP");
  process.exit(2);
}
const binary = useZlm ? null : await realpath(binArg), clip = await realpath(clipArg);
if (binary) assert.equal(execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 5000 }).trim(), "v1.21.3");
const media = "http://127.0.0.1:18889", api = "http://127.0.0.1:18897";
const fixture = "http://127.0.0.1:18813";
const path = "public-demo", version = "9007199254740993";
let streamApp = "live", streamName = path;
const scratch = await mkdtemp(join(tmpdir(), "msf-rtsp-stage-"));
const publisher = randomBytes(18).toString("hex"), reader = randomBytes(18).toString("hex"), admin = randomBytes(16).toString("hex");
const controlKey = useGoWvp ? randomBytes(16).toString("hex") : undefined;
const basic = (user, pass) => "Basic " + Buffer.from(user + ":" + pass).toString("base64");
const adminHeaders = { Authorization: basic("control", admin) };
const children = [];
const cancelled = new AbortController();
let vite, chrome, zlm, deadlineWorker, startupProbe, controlProbe, viewerProbe, hookProbe, pullProbe, selectedId;
const interrupt = code => {
  if (cancelled.signal.aborted) return;
  process.exitCode = code;
  cancelled.abort();
  void chrome?.close().catch(() => {});
};
const onInt = () => interrupt(130);
const onTerm = () => interrupt(143);
process.on("SIGINT", onInt);
process.on("SIGTERM", onTerm);
function child(exe, args, stage, readyLine) {
  const proc = spawn(exe, args, { stdio: readyLine ? ["ignore", "pipe", "ignore"] : "ignore" });
  const state = { proc, stage, running: true, ready: !readyLine };
  proc.once("error", () => { state.running = false; });
  proc.once("exit", () => { state.running = false; });
  if (readyLine) {
    let partial = "";
    proc.stdout.setEncoding("utf8").on("data", chunk => {
      if (state.ready) return;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop().slice(-512);
      state.ready = lines.some(line => line.trimEnd().endsWith(readyLine));
    });
  }
  children.push(state);
  return state;
}
const active = () => {
  cancelled.signal.throwIfAborted();
  for (const state of children) assert.ok(state.running, state.stage + " exited early");
};
const request = (url, options = {}) => fetch(url, { redirect: "error",
  signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(7000)]), ...options });
const bridgePost = (path, body, type) => request(bridgeOrigin + path, {
  method: "POST", body, headers: { Authorization: "Bearer " + bridgeKey, ...(type ? { "Content-Type": type } : {}) },
  ...(["/stage/commit", "/stage/replay", "/stage/ack"].includes(path)
    ? { signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(15000)]) } : {}),
});
const brokerStatus = (resource, options = {}) => request(api + "/v3/" + resource, { headers: adminHeaders, ...options });
const sessionPath = id => "webrtc/sessions/get/" + id;
const safeUUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const zlmRequest = (endpoint, params = {}) => request(media + "/index/api/" + endpoint, {
  method: "POST", body: new URLSearchParams({ secret: admin, ...params }),
});
async function controlCall(path, body, authorize = true) {
  const headers = authorize ? { Authorization: "Bearer " + controlKey } : {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await request(controlOrigin + path, { method: body === undefined ? "GET" : "POST", headers,
    body: body === undefined ? undefined : JSON.stringify(body) });
  let payload;
  try { payload = await r.json(); } catch { /* no valid API response */ }
  return controlResponse(r.status, payload);
}
async function zlmIngest(app, stream) {
  const r = await zlmRequest("getMediaList", { schema: "rtsp", app, stream });
  if (!r.ok) return false;
  const body = await r.json();
  return body.code === 0 && Array.isArray(body.data) &&
    body.data.some(row => row.schema === "rtsp" && row.app === app && row.stream === stream);
}
async function until(check, context, timeout = 14000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    active();
    if (await check()) return Date.now() - start;
    await sleep(150, undefined, { signal: cancelled.signal });
  }
  assert.fail(context + " timed out");
}
const canvas = page => page.locator("#rtsp-scene");
const stats = page => page.evaluate(() => window.rtspFixture.stats());
async function visiblyChanged(page, before) {
  const now = await canvas(page).screenshot({ timeout: 3500 });
  return page.evaluate(async ([first, second]) => {
    const pixels = async image => {
      const img = new Image();
      img.src = "data:image/png;base64," + image;
      await img.decode();
      const cv = document.createElement("canvas");
      cv.width = img.width;
      cv.height = img.height;
      const ctx = cv.getContext("2d");
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, cv.width, cv.height).data;
    };
    const [a,b] = await Promise.all([pixels(first), pixels(second)]);
    let changed = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]) > 65) changed++;
    }
    return changed;
  }, [before.toString("base64"), now.toString("base64")]);
}
async function requirePortsAvailable() {
  for (const port of [18813, 18854, 18889, 18897, ...(useGoWvp ? [18888] : [])]) {
    const server = tcpServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(resolve));
    });
  }
  const udp = createSocket("udp4");
  await new Promise((resolve, reject) => {
    udp.once("error", error => { try { udp.close(); } catch { /* bind did not open a socket */ } reject(error); });
    udp.bind({ address: "127.0.0.1", port: 18890, exclusive: true }, () => udp.close(resolve));
  });
}
let stage = "port isolation";
try {
  await requirePortsAvailable();
  active();
  stage = "owned gateway startup";
  if (useZlm) {
    zlm = await prepareZlm(scratch, admin, controlKey);
    stage = "owned ZLMediaKit container creation";
    const args = zlm.create();
    active();
    stage = "owned gateway startup";
    child("docker", args, "loopback ZLMediaKit container");
    await until(() => zlm.ready(), "owned ZLMediaKit port bind");
  } else {
    const configuration = join(scratch, "gateway.yml");
    await writeFile(configuration, `logLevel: info
rtsp: true
rtspTransports: [tcp]
rtspAddress: 127.0.0.1:18854
rtmp: false
hls: false
webrtc: true
webrtcAddress: 127.0.0.1:18889
webrtcLocalUDPAddress: 127.0.0.1:18890
webrtcIPsFromInterfaces: false
webrtcAdditionalHosts: [127.0.0.1]
srt: false
moq: false
api: true
apiAddress: 127.0.0.1:18897
authInternalUsers:
  - user: testpub
    pass: ${publisher}
    ips: [127.0.0.1]
    permissions: [{action: publish, path: public-demo}]
  - user: testreader
    pass: ${reader}
    ips: [127.0.0.1]
    permissions: [{action: read, path: public-demo}]
  - user: control
    pass: ${admin}
    ips: [127.0.0.1]
    permissions: [{action: api}]
paths:
  public-demo:
    source: publisher
`, { mode: 0o600 });
    const gateway = child(binary, [configuration], "loopback gateway",
      "[API] started with listener on 127.0.0.1:18897 (TCP/HTTP)");
    // Only after this child confirms its own bind may a credential reach the local socket.
    await until(() => gateway.ready, "owned API bind");
  }
  await until(async () => {
    try {
      if (!useZlm) return (await brokerStatus("paths/list")).ok;
      const response = await zlmRequest("getMediaList");
      startupProbe = { http: response.status };
      const body = await response.json();
      if (Number.isInteger(body.code)) startupProbe.api = body.code;
      return response.ok && body.code === 0;
    } catch (failure) {
      startupProbe ??= { transport: failure?.name === "TypeError" ? "disconnected" : "unavailable" };
      return false;
    }
  }, "gateway startup");
  let health, controlProof, mediaBuild = null;
  if (deadlineProbe) {
    try {
      const response = await zlmRequest("version");
      if (response.ok) mediaBuild = zlmBuildHash(await response.json());
    } catch { /* builds without the version API remain unverified */ }
  }
  if (useGoWvp) {
    stage = "GoWVP control plane";
    await until(async () => {
      try {
        const h = await controlCall("/health", undefined, false);
        health = h.data;
        const v = await controlCall("/media_servers");
        const items = Array.isArray(v.data?.items) ? v.data.items : [];
        controlProbe = { healthStatus: h.status, healthData: !!health, mediaStatus: v.status,
          mediaReason: v.reason, mediaCount: items.length,
          localListed: items.some(x => x.id === "local"), localOnline: items.some(x => x.id === "local" && x.status === true) };
        return controlProbe.healthData && controlProbe.localOnline;
      } catch (failure) {
        controlProbe = { transport: failure?.name === "TypeError" ? "disconnected" : "unavailable" };
        return false;
      }
    }, "GoWVP sees attached media server", 36000);
    stage = "GoWVP callback configuration";
    await until(async () => {
      const response = await zlmRequest("getServerConfig");
      const out = await response.json();
      const row = out.code === 0 ? out.data?.[0] : undefined;
      const route = row?.["hook.on_stream_not_found"];
      let internalRoute = false;
      try {
        const url = new URL(route);
        internalRoute = url.origin === "http://127.0.0.1:15123" &&
          url.pathname === "/webhook/on_stream_not_found" && !url.username && !url.password;
      } catch { /* setting is missing or invalid */ }
      hookProbe = { enabled: String(row?.["hook.enable"]) === "1", internalRoute };
      return hookProbe.enabled && hookProbe.internalRoute;
    }, "GoWVP's internal pull callback appears on ZLMediaKit");
  }
  // GoWVP configures its bundled ZLM at startup. Begin publishing after its
  // control plane has reported the owned media server, not during that handoff.
  stage = "RTSP ingest";
  child("ffmpeg", ["-nostdin", "-loglevel", "error", "-re", "-stream_loop", "-1", "-protocol_whitelist", "file", "-f", "mov", "-i", clip,
    "-map", "0:v:0", "-c:v", "copy", "-f", "rtsp", "-rtsp_transport", "tcp",
    useGoWvp ? "rtsp://127.0.0.1:18854/" + sourcePath :
      useZlm ? "rtsp://127.0.0.1:18854/live/" + path : "rtsp://testpub:" + publisher + "@127.0.0.1:18854/" + path], "RTSP publisher");
  if (useGoWvp) {
    await until(() => zlmIngest("source", path), "raw RTSP ingest");
    stage = "GoWVP channel binding";
    const created = (await controlCall("/channels", {
      type: "RTSP", name: "MSF public staging", device_name: "MSF staging test fixture",
      config: { source_url: "rtsp://127.0.0.1:18854/" + sourcePath,
        transport: 0, enabled: true, timeout_s: 5, enabled_audio: false },
    })).data;
    assert.ok(channelId.test(created?.id ?? ""), "GoWVP did not create the synthetic channel");
    const played = (await controlCall("/channels/" + created.id + "/play", {})).data;
    const selected = selectedChannel(created, played);
    selectedId = selected.id;
    streamApp = selected.app;
    streamName = selected.stream;
    controlProof = { selected, health };
    stage = "GoWVP pull channel";
    // A real RTSP probe of the selected channel triggers GoWVP's on-demand pull
    // before starting the two independently measured WebRTC viewers.
    if (!await zlmIngest(streamApp, streamName)) {
      const probe = spawnSync("ffprobe", ["-v", "error", "-rtsp_transport", "tcp", "-timeout", "7000000",
        "rtsp://127.0.0.1:18854/" + streamApp + "/" + streamName],
      { encoding: "utf8", timeout: 12000, maxBuffer: 65536 });
      pullProbe = { exit: probe.status, timedOut: probe.error?.code === "ETIMEDOUT",
        notFound: /404|not found/i.test(probe.stderr ?? ""),
        unauthorized: /401|403|unauthorized/i.test(probe.stderr ?? ""),
        disconnected: /connection refused|broken pipe|reset by peer/i.test(probe.stderr ?? "") };
    }
    await until(() => zlmIngest(streamApp, streamName), "GoWVP pull is registered");
  }
  const ingest = async () => {
    if (useGoWvp) return (await zlmIngest("source", path)) && (await zlmIngest(streamApp, streamName));
    if (useZlm) return zlmIngest(streamApp, streamName);
    const r = await brokerStatus("paths/get/" + path);
    return r.ok && (await r.json()).ready;
  };
  if (!useGoWvp) await until(ingest, "RTSP ingest");
  const whep = media + (useZlm ? "/index/api/whep?" + new URLSearchParams({ app: streamApp, stream: streamName }) :
    "/" + path + "/whep");
  if (bridge) {
    stage = "Studio bridge configuration";
    assert.equal((await bridgePost("/stage/config", streamApp + "/" + streamName, "text/plain")).status, 204,
      "Studio bridge refused the owned stream");
  }
  stage = "live browsers";
  const root = fileURLToPath(new URL("../", import.meta.url));
  vite = await createServer({ configFile: false, root, cacheDir: join(scratch, "vite"),
    server: { host: "127.0.0.1", port: 18813, strictPort: true, hmr: false } });
  await vite.listen();
  stage = "Chrome launch";
  chrome = await chromium.launch({ channel: "chrome", timeout: 25000, args: ["--use-gl=angle", "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"] });
  active();
  async function saveViewerRecord(recordPath, deadline, resource) {
    const record = await open(recordPath, "wx", 0o600);
    try {
      await record.writeFile(JSON.stringify({ deadline, resource }));
      await record.sync();
    } finally { await record.close(); }
  }
  function startController(recordPath, recovery) {
    const spawnedAt = Date.now();
    const worker = fork(fileURLToPath(new URL("./zlm-staging-deadline.mjs", import.meta.url)), [],
      { stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [], env: {} });
    deadlineWorker = worker;
    const done = once(worker, "exit").catch(() => [null, "error"]);
    let markArmed, receipt;
    const armed = new Promise(resolve => { markArmed = resolve; });
    worker.on("message", result => {
      if (result?.armed === true) markArmed(true);
      else receipt = result;
    });
    worker.send({ path: recordPath, recovery }, error => {
      if (error) worker.kill();
    });
    return { worker, spawnedAt, done, armed, receipt: () => receipt };
  }
  async function controllerReceipt(controller, timeout) {
    const [exit] = await Promise.race([controller.done, sleep(timeout, [null], { signal: cancelled.signal, ref: false })]);
    assert.equal(exit, 0, "deadline controller did not complete");
    return controller.receipt();
  }
  async function viewer(mode, member, captureBeforeReply) {
    const page = await chrome.newPage({ viewport: { width: 685, height: 480 } });
    const viewer = { page, allowed: true, id: null, deleteUrl: null, opening: false, whepStatus: null, downstreamReset: false };
    await page.route("**/*", async route => {
      const u = new URL(route.request().url());
      if (u.origin !== fixture) { await route.abort(); return; }
      if (u.pathname !== "/__stage_offer") { await route.continue(); return; }
      if (route.request().method() !== "POST" || u.searchParams.size !== 1 || u.searchParams.get("version") !== version) {
        await route.fulfill({ status: 400 }); return;
      }
      if (!bridge && !viewer.allowed) { await route.fulfill({ status: 403 }); return; }
      const body = route.request().postData();
      if (!body || body.length > 65536 || (!bridge && viewer.id) || viewer.opening) { await route.fulfill({ status: 400 }); return; }
      viewer.opening = true;
      try {
        if (bridge) {
          const response = await bridgePost("/stage/" + member + "/offer", body, "application/sdp");
          viewer.whepStatus = response.status;
          if (response.status !== 201) {
            await route.fulfill({ status: response.status === 403 ? 403 : 502 }); return;
          }
          await route.fulfill({ status: 201, contentType: "application/sdp", body: await response.text() });
          return;
        }
        const headers = { "Content-Type": "application/sdp" };
        if (!useZlm) headers.Authorization = basic("testreader", reader);
        const response = await request(whep, { method: "POST", body, headers });
        viewer.whepStatus = response.status;
        if (response.status !== 201) { await route.fulfill({ status: 502 }); return; }
        if (useZlm) {
          const resource = zlmDeleteLocation(media, response.headers.get("Location"));
          if (captureBeforeReply) {
            // The gateway-side relay has the 201 handle. The downstream app receives neither it nor SDP.
            await captureBeforeReply(resource);
            viewer.allowed = false;
            await response.body?.cancel();
            await route.abort("connectionreset");
            viewer.downstreamReset = true;
            return;
          }
          viewer.id = resource.id;
          viewer.deleteUrl = resource.url;
        } else {
          const id = response.headers.get("ID") ?? "";
          if (!safeUUID.test(id)) { await route.fulfill({ status: 502 }); return; }
          viewer.id = id;
        }
        await route.fulfill({ status: 201, contentType: "application/sdp", body: await response.text() });
      } catch { await route.fulfill({ status: 502 }); }
      finally { viewer.opening = false; }
    });
    await page.goto(fixture + "/e2e/fixtures/staged-rtsp.html", { waitUntil: "domcontentloaded", timeout: 10000 });
    await page.waitForFunction(() => document.querySelector("canvas")?.dataset.engine === "ready" && !!window.rtspFixture,
      undefined, { timeout: 10000 });
    const before = await canvas(page).screenshot({ timeout: 4000 });
    await page.evaluate(([v, mode]) => window.rtspFixture.open(v, mode), [version, mode]);
    return { viewer, before };
  }
  stage = "floor viewer";
  const av = await viewer("floor", "a");
  stage = "upright viewer";
  const bv = await viewer("upright", "b");
  const a = av.viewer, b = bv.viewer;
  stage = "dual decode";
  const bothMs = await until(async () => {
    const [x, y] = await Promise.all([stats(a.page), stats(b.page)]);
    viewerProbe = [a, b].map((v, index) => ({
      whepStatus: v.whepStatus, ...(!bridge ? { returnedDistinctResource: !!v.id } : {}),
      frames: (index ? y : x).frames, udp: (index ? y : x).ice === "udp",
      playing: (index ? y : x).state === "playing",
    }));
    return (bridge ? a.whepStatus === 201 && b.whepStatus === 201 : a.id && b.id && a.id !== b.id) && [x, y].every(z => z.frames > 10 && z.ice === "udp" && z.state === "playing");
  }, "two independently decoded live streams");
  // Chrome can suspend drawing in a background tab even while its WebRTC receiver decodes.
  // Bring each receiver to the foreground and wait for real pixels rather than sampling one early frame.
  async function provePlane(view, mode) {
    stage = mode + " visual evidence";
    await view.viewer.page.bringToFront();
    let changed = 0;
    await until(async () => {
      changed = await visiblyChanged(view.viewer.page, view.before);
      return changed >= 800;
    }, mode + " canvas pixel change");
    const image = evidenceDir ? await canvas(view.viewer.page).screenshot({ timeout: 4000 }) : null;
    return { changed, image };
  }
  const floor = await provePlane(av, "floor"), upright = await provePlane(bv, "upright");
  const pairedScreens = evidenceDir ? [floor.image, upright.image] : null;
  async function measureBoth(label) {
    const [x0, y0] = await Promise.all([stats(a.page), stats(b.page)]);
    await sleep(2200, undefined, { signal: cancelled.signal });
    const [x1, y1] = await Promise.all([stats(a.page), stats(b.page)]);
    assert.ok([x0, y0, x1, y1].every(v => v.sampled), label + " counters unavailable");
    const deltas = { a: x1.frames - x0.frames, b: y1.frames - y0.frames };
    assert.ok(deltas.a >= 10 && deltas.b >= 10, label + " interrupted playback");
    assert.ok(await ingest(), label + " interrupted shared RTSP ingest");
    return deltas;
  }
  let allocationReceiptLoss;
  if (deadlineMode === "restart-after") {
    stage = "lost downstream allocation response";
    const abandoned = join(scratch, "abandoned-viewer.json");
    let capturedAt = null;
    const failed = (await viewer("floor", "c", async resource => {
      assert.ok(resource.id !== a.id && resource.id !== b.id, "abandoned allocation is not isolated");
      capturedAt = Date.now();
      await saveViewerRecord(abandoned, capturedAt, resource.url);
    })).viewer;
    await until(async () => failed.downstreamReset && (await stats(failed.page)).state === "unavailable",
      "client rejection after losing the allocation response");
    assert.equal(failed.whepStatus, 201, "gateway did not allocate the abandoned viewer");
    assert.ok(capturedAt !== null && failed.id === null && failed.deleteUrl === null,
      "the cleanup resource must stay with the gateway-side fixture");
    const blocked = await stats(failed.page);
    assert.ok(blocked.closed && blocked.frames === 0, "client used an allocation without receiving an answer");
    const replacement = startController(abandoned, true);
    const closed = await controllerReceipt(replacement, 9000);
    assert.ok(closed?.deleteStatus === 200 && closed.absentStatus === 404 && closed.attemptedAt >= replacement.spawnedAt,
      "abandoned allocation was not removed");
    const unaffected = await measureBoth("abandoned allocation cleanup");
    allocationReceiptLoss = { upstreamStatus: 201, downstream: "connection-reset", abandonedFrames: blocked.frames,
      deleteStatus: closed.deleteStatus, absentStatus: closed.absentStatus,
      recoveryMs: closed.removedAt - replacement.spawnedAt, unaffected };
  }
  let rollbackDeltas, pendingDeltas;
  if (bridge) {
    stage = "Studio rollback";
    assert.equal((await bridgePost("/stage/rollback")).status, 204, "Studio rollback failed");
    rollbackDeltas = await measureBoth("rollback");
    stage = "Studio commit and pending replay";
    assert.equal((await bridgePost("/stage/commit")).status, 204, "Studio commit did not confirm pending replay");
    pendingDeltas = await measureBoth("pending replay");
  }
  stage = bridge ? "Studio replacement process replay" : deadlineProbe ? "isolated viewer deadline" : "isolated revocation";
  const clock = Date.now();
  let revokeStatus, expiry;
  if (bridge) {
    revokeStatus = (await bridgePost("/stage/replay")).status;
    assert.equal(revokeStatus, 204, "Studio replacement replay did not confirm A gateway removal");
  } else if (deadlineProbe) {
    const deadline = Date.now() + 10000;
    const recordPath = join(scratch, "viewer-deadline.json");
    await saveViewerRecord(recordPath, deadline, a.deleteUrl);
    const first = startController(recordPath, false);
    assert.ok(await Promise.race([first.armed, first.done.then(() => false),
      sleep(3000, false, { signal: cancelled.signal, ref: false })]), "first deadline controller did not arm");
    first.worker.kill("SIGKILL");
    const [, firstSignal] = await first.done;
    assert.equal(firstSignal, "SIGKILL", "original deadline controller was not stopped");
    assert.ok(Date.now() < deadline && !first.receipt(), "original controller did not stop before deadline");
    const overdue = deadlineMode === "restart-after";
    if (overdue) await sleep(Math.max(0, deadline - Date.now() + 50), undefined, { signal: cancelled.signal });
    const before = await measureBoth(overdue ? "after deadline with no controller" : "before deadline with no controller");
    const second = startController(recordPath, true);
    assert.notEqual(second.worker.pid, first.worker.pid, "controller process was not replaced");
    const receipt = await controllerReceipt(second, 19000);
    assert.ok(receipt && receipt.startedAt >= second.spawnedAt && (overdue
      ? second.spawnedAt > deadline && receipt.startedAt > deadline
      : second.spawnedAt < deadline && receipt.startedAt < deadline),
      "replacement did not load the original record in the intended deadline window");
    const notBefore = Math.max(deadline, receipt.startedAt);
    assert.ok(receipt.attemptedAt >= notBefore && receipt.removedAt >= receipt.attemptedAt &&
      receipt.removedAt <= notBefore + 4000 && receipt.deleteStatus === 200 && receipt.absentStatus === 404,
      "unconfirmed or late deadline removal");
    a.allowed = false;
    revokeStatus = receipt.deleteStatus;
    expiry = { mode: deadlineMode, before, originalStopped: true,
      replacementOffsetMs: second.spawnedAt - deadline, attemptedOffsetMs: receipt.attemptedAt - deadline,
      removedOffsetMs: receipt.removedAt - deadline, replacementToConfirmedMs: receipt.removedAt - second.spawnedAt,
      absentStatus: receipt.absentStatus, mediaBuild };
  } else {
    a.allowed = false;
    const deleteA = () => request(a.deleteUrl, { method: "DELETE" });
    const kick = useZlm ? await deleteA() : await brokerStatus("webrtc/sessions/kick/" + a.id, { method: "POST" });
    revokeStatus = kick.status;
    assert.equal(revokeStatus, 200, "gateway did not close A");
    await until(async () => (useZlm ? await deleteA() : await brokerStatus(sessionPath(a.id))).status === 404,
      "A gateway removal");
  }
  const removedMs = Date.now() - clock;
  const retryA = async () => {
    const status = await a.page.evaluate(v => window.rtspFixture.retry(v), version);
    assert.equal(status, 403);
    return status;
  };
  let denied, ackStatus, postAckA, postAckB;
  if (!bridge) denied = await retryA();
  if (bridge) stage = "Studio playback before durable acknowledgment";
  await sleep(1800, undefined, { signal: cancelled.signal }); // Drain already delivered frames.
  const [a0, b0] = await Promise.all([stats(a.page), stats(b.page)]);
  await sleep(2200, undefined, { signal: cancelled.signal });
  const [a1, b1] = await Promise.all([stats(a.page), stats(b.page)]);
  assert.ok(a0.sampled || (!bridge && !deadlineProbe && a0.closed), "first A counter unavailable");
  assert.ok(a1.sampled || (!bridge && !deadlineProbe && a1.closed), "second A counter unavailable");
  assert.ok(b0.sampled && b1.sampled, "B counters unavailable");
  assert.equal(a1.frames - a0.frames, 0, "revoked browser still decoding");
  assert.ok(b1.frames - b0.frames >= 10, "other viewer stopped decoding");
  if (!useZlm) assert.equal((await brokerStatus(sessionPath(b.id))).status, 200, "other viewer session missing");
  assert.ok(await ingest(), "shared RTSP ingest stopped");
  if (bridge) {
    stage = "Studio replacement process acknowledgment";
    ackStatus = (await bridgePost("/stage/ack")).status;
    assert.equal(ackStatus, 204, "Studio replacement process did not confirm durable acknowledgment");
    denied = await retryA();
    const [beforeA, beforeB] = await Promise.all([stats(a.page), stats(b.page)]);
    await sleep(2200, undefined, { signal: cancelled.signal });
    const [afterA, afterB] = await Promise.all([stats(a.page), stats(b.page)]);
    assert.ok([beforeA, beforeB, afterA, afterB].every(view => view.sampled), "post-ack counters unavailable");
    postAckA = afterA.frames - beforeA.frames;
    postAckB = afterB.frames - beforeB.frames;
    assert.equal(postAckA, 0, "the revoked browser resumed decoding after acknowledgment");
    assert.ok(postAckB >= 10, "durable acknowledgment interrupted the other viewer");
    assert.ok(await ingest(), "durable acknowledgment interrupted shared RTSP ingest");
  }
  const control = {};
  if (controlProof) {
    const infoPath = "/channels/" + controlProof.selected.id + "/media_info";
    const info = (await controlCall(infoPath)).data;
    assert.ok(info && info.app === streamApp && info.stream === streamName, "GoWVP did not see the live assigned channel");
    const anonymous = await controlCall(infoPath, undefined, false);
    assert.ok([401, 403].includes(anonymous.status), "GoWVP did not explicitly reject anonymous channel access");
    control.gowvpChannelConfirmed = true;
    control.anonymousControlStatus = anonymous.status;
    if (typeof controlProof.health.git_hash === "string" && /^[a-f0-9]{7,40}$/i.test(controlProof.health.git_hash))
      control.gowvpBuild = controlProof.health.git_hash;
  }
  const report = { gateway: useGoWvp ? gowvpImage : useZlm ? zlmImage : "MediaMTX v1.21.3", ...control,
    ...(expiry ? { isolatedViewerDeadline: expiry } : {}),
    ...(allocationReceiptLoss ? { allocationReceiptLoss } : {}),
    twoViews: ["floor", "upright"], candidateProtocol: "udp",
    bothMs, changedPixels: { floor: floor.changed, upright: upright.changed },
    removedMs, observationMs: Date.now() - clock, revokeStatus, retryStatus: denied,
    ...(bridge ? { backendGrantTransaction: true, replayProcessReplaced: true, ackLossRecovered: true, ackStatus, rollbackDeltas, pendingDeltas, postAckDeltas: { a: postAckA, b: postAckB } } : {}),
    aDelta: a1.frames - a0.frames, aCounterMode: a0.sampled && a1.sampled ? "actual-samples" : "peer-closed",
    bDelta: b1.frames - b0.frames, ingestReady: true };
  if (pairedScreens) {
    stage = "evidence write";
    await mkdir(evidenceDir, { mode: 0o700 });
    for (const [i, name] of ["floor.png", "upright.png"].entries())
      await writeFile(join(evidenceDir, name), pairedScreens[i], { flag: "wx", mode: 0o600 });
    await writeFile(join(evidenceDir, "result.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify(report));
  stage = "complete";
} catch (failure) {
  // No SDP, session IDs, authentication data or absolute file paths in the receipt.
  console.error("RTSP staging failed at " + stage + (failure instanceof assert.AssertionError ? ": " + failure.message : " (" + (failure?.name ?? "unknown") + (failure?.code === "ENOSPC" ? " ENOSPC" : "") + ")"));
  if (zlm && (stage === "owned gateway startup" || stage === "owned ZLMediaKit container creation")) {
    console.error(JSON.stringify({ startupProbe, ...await zlm.diagnostics() }));
  }
  if (useGoWvp && stage === "GoWVP control plane") console.error(JSON.stringify({ controlProbe, ...await zlm.diagnostics() }));
  if (useGoWvp && stage === "GoWVP callback configuration") console.error(JSON.stringify({ hookProbe, ...await zlm.diagnostics() }));
  if (useGoWvp && stage === "GoWVP pull channel") {
    try {
      const rows = (await controlCall("/channels")).data?.items;
      const row = Array.isArray(rows) ? rows.find(x => x.id === selectedId) : null;
      console.error(JSON.stringify({ pullProbe, channelListed: !!row, channelOnline: row?.is_online === true,
        channelHasSource: row?.config?.source_url === "rtsp://127.0.0.1:18854/" + sourcePath,
        channelHasRelay: !!row?.config?.stream_key, upstreamStillOnline: await zlmIngest("source", path) }));
    } catch { console.error(JSON.stringify({ pullProbe, controlDiagnosticUnavailable: true })); }
  }
  if (useGoWvp && stage === "dual decode") console.error(JSON.stringify({ viewerProbe }));
  if (!cancelled.signal.aborted) process.exitCode = 1;
} finally {
  if (deadlineWorker?.exitCode === null && deadlineWorker.signalCode === null) {
    deadlineWorker.kill();
    await Promise.race([once(deadlineWorker, "exit").catch(() => {}), sleep(1500)]);
  }
  await chrome?.close().catch(() => {});
  await vite?.close().catch(() => {});
  for (const { proc } of children.reverse()) {
    if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) continue;
    const exited = new Promise(res => proc.once("exit", res));
    proc.kill("SIGTERM");
    await Promise.race([exited, sleep(2000)]);
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
      await Promise.race([exited, sleep(2000)]);
    }
  }
  try { await zlm?.cleanup(); } catch {
    console.error("RTSP staging could not verify owned ZLMediaKit container cleanup");
    process.exitCode ||= 1;
  }
  await rm(scratch, { recursive: true, force: true });
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
}
