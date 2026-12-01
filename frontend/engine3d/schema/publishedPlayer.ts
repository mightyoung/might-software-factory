import { MAX_STUDIO_BYTES, parseStudioSnapshot } from "./studioSnapshot.ts";

const signedMax = "9223372036854775807";
export const validVersion = (value: string) => /^[1-9][0-9]{0,18}$/.test(value) &&
  (value.length < signedMax.length || value <= signedMax);

const failureMessages: Readonly<Record<number, string>> = {
  401: "请先在同一站点登录后再读取发布版。",
  403: "没有此屏幕的放映权限。",
  404: "没有找到发布版，或本站未开启联机放映。",
};

export async function loadPublishedPlayer(screen: string, pin: string, signal: AbortSignal) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(screen)) throw new Error("请输入有效的屏幕标识。");
  if (pin && !validVersion(pin)) throw new Error("发布版本必须是 1 到 9223372036854775807 的整数。");
  const path = "/api/v1/studio-player/screens/" + screen + "/snapshot" + (pin ? "?version=" + pin : "");
  let response: Response;
  try {
    response = await fetch(path, { signal, cache: "no-store", credentials: "same-origin", mode: "same-origin",
      redirect: "error", headers: { Accept: "application/json" } });
  } catch { throw new Error("无法连接本站的发布版接口。"); }

  const reader = response.body?.getReader();
  try {
    if (response.status !== 200) throw new Error(failureMessages[response.status] ?? "发布版读取暂不可用。");
    const version = response.headers.get("X-Studio-Publication-Version");
    if (!version || !validVersion(version)) throw new Error("响应缺少有效的发布版本。");
    if (pin && pin !== version) throw new Error("返回的发布版本不匹配。");
    const etag = response.headers.get("ETag");
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("Content-Type") ?? "") ||
        !etag || !/^"[0-9a-f]{64}"$/.test(etag) || !reader) throw new Error("发布版响应格式无效。");
    const bytes = new Uint8Array(MAX_STUDIO_BYTES);
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length + length > bytes.length) throw new Error("发布版超过大小限制。");
      bytes.set(value, length);
      length += value.length;
    }
    const payload = bytes.subarray(0, length);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
    signal.throwIfAborted();
    const hex = Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
    if (etag !== '"' + hex + '"') throw new Error("发布版摘要与内容不一致。");
    let snapshot: ReturnType<typeof parseStudioSnapshot>;
    try { snapshot = parseStudioSnapshot(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
    catch { throw new Error("发布版内容无法读取。"); }
    if (snapshot.scene.screenId !== screen) throw new Error("发布版与当前屏幕不一致。");
    return { snapshot, version };
  } finally {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
