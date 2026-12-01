/** Test-only deadline controller. Reloads one owned loopback WHEP resource from private fixture storage. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { zlmDeleteLocation } from "./zlm-staging.mjs";

export async function readViewerDeadline(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 ||
        stat.size === 0 || stat.size > 2048) throw new Error("Invalid fixture record");
    const buf = Buffer.alloc(2049);
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    if (bytesRead !== stat.size) throw new Error("Invalid fixture record");
    const { deadline, resource } = JSON.parse(buf.toString("utf8", 0, bytesRead));
    zlmDeleteLocation("http://127.0.0.1:18889", resource);
    return { deadline, resource };
  } finally { await file.close(); }
}

export async function closeViewerAtDeadline({ deadline, resource },
  { now = Date.now, wait = sleep, remove = fetch, recovery = false } = {}) {
  const origin = "http://127.0.0.1:18889";
  const { url } = zlmDeleteLocation(origin, resource);
  const remaining = deadline - now();
  if (!Number.isSafeInteger(deadline) || deadline <= 0 || (!recovery && remaining <= 0) || remaining > 30000)
    throw new Error("Invalid fixture deadline");
  for (let ms = deadline - now(); ms > 0; ms = deadline - now()) await wait(ms);
  const attemptedAt = now();
  const options = () => ({ method: "DELETE", redirect: "error", signal: AbortSignal.timeout(4000) });
  const close = await remove(url, options());
  if (close.status !== 200) throw new Error("Owned viewer did not close");
  const absent = await remove(url, options());
  if (absent.status !== 404) throw new Error("Owned viewer removal not confirmed");
  return { attemptedAt, removedAt: now(), deleteStatus: close.status, absentStatus: absent.status };
}

if (process.send) {
  process.once("message", async input => {
    try {
      const record = await readViewerDeadline(input.path);
      const startedAt = Date.now();
      if (process.connected) process.send({ armed: true });
      const receipt = await closeViewerAtDeadline(record, { recovery: input.recovery === true });
      if (process.connected) process.send({ ...receipt, startedAt }, () => {
        if (process.connected) process.disconnect();
      });
    } catch {
      process.exitCode = 1; // Do not print the resource or the underlying error.
      if (process.connected) process.disconnect();
    }
  });
}
