export const probePort = Number(process.env.INSTANCING_PROBE_PORT ?? 15214);
if (!Number.isInteger(probePort) || probePort < 1 || probePort > 65535) {
  throw new Error("INSTANCING_PROBE_PORT must be an integer from 1 to 65535.");
}
export const probeURL = `http://127.0.0.1:${probePort}/e2e/fixtures/instancing/index.html`;
