/** Fixed, private GoWVP control-plane calls for the loopback CI fixture. */
export const gowvpImage = "gospace/gowvp@sha256:5426632ce744b7d5f57ea1b5384aa26e31f97e71b35a9346427a176eb3812d3c";

export const channelId = /^[a-zA-Z0-9_-]{1,64}$/;
export const controlOrigin = "http://127.0.0.1:18888";
export const sourcePath = "source/public-demo";

// GoWVP uses goddd/web.Success, which serializes the result at the JSON root.
export function controlResponse(status, payload) {
  const object = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : undefined;
  const reason = typeof object?.reason === "string" && /^[A-Z_]{1,32}$/.test(object.reason) ? object.reason : undefined;
  return { status, data: status === 200 && !object?.reason ? object : undefined, reason };
}

export function selectedChannel(created, played) {
  if (!channelId.test(created?.id ?? "") || created.type !== "RTSP" || created.app !== "pull" ||
      created.stream !== created.id || played?.app !== created.app || played.stream !== created.stream) {
    throw new Error("Unexpected GoWVP channel binding");
  }
  return Object.freeze({ id: created.id, app: created.app, stream: created.stream });
}

export function gowvpConfig({ controlKey, mediaKey, password }) {
  if (![controlKey, mediaKey, password].every(x => typeof x === "string" && /^[a-f0-9]{32}$/.test(x))) {
    throw new Error("Invalid disposable configuration");
  }
  return `[Server]
Username = "staging-admin"
Password = "${password}"
RTMPSecret = "${password}"
[Server.HTTP]
Port = 15123
Timeout = "20s"
APISecret = "${controlKey}"
JwtSecret = "${password}"
[Server.HTTP.PProf]
Enabled = false
[Server.AI]
Disabled = true
[Server.Recording]
Disabled = true
[Server.Webhook]
Targets = []
RecvSecret = "${password}"
[Data.Database]
Dsn = "./configs/staging.db"
MaxIdleConns = 2
MaxOpenConns = 4
ConnMaxLifetime = "1h"
SlowThreshold = "200ms"
[Log]
Dir = "./configs/logs"
Level = "warn"
RotationTime = "1h"
[Sip]
Host = "127.0.0.1"
Port = 15060
ID = "34010000002000000001"
Password = "${password}"
[Media]
IP = "127.0.0.1"
HTTPPort = 18889
Secret = "${mediaKey}"
Type = "zlm"
WebHookIP = "127.0.0.1"
SDPIP = "127.0.0.1"
RTPPortRange = "18890-18900"
PreviewDisabled = true
[ONVIF]
Username = "staging-onvif"
Password = "${password}"
`;
}
