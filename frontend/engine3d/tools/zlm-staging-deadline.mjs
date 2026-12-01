/** Test-only deadline controller. Receives only an owned loopback WHEP resource over IPC. */
import { setTimeout as sleep } from "node:timers/promises";
import { zlmDeleteLocation } from "./zlm-staging.mjs";

export async function closeViewerAtDeadline({ deadline, resource },
  { now = Date.now, wait = sleep, remove = fetch } = {}) {
  const origin = "http://127.0.0.1:18889";
  const { url } = zlmDeleteLocation(origin, resource);
  const remaining = deadline - now();
  if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > 30000)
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
      const receipt = await closeViewerAtDeadline(input);
      if (process.connected) process.send(receipt, () => process.disconnect());
    } catch {
      process.exitCode = 1; // Do not print the resource or the underlying error.
      if (process.connected) process.disconnect();
    }
  });
}
