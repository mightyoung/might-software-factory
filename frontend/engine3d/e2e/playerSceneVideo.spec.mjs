import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { magentaVideo } from "./fixtures/magentaVideo.mjs";

function playerFile(mode, screenId) {
  const sceneVideoPlacement = mode ? {
    mode, x: -2, y: mode === "floor" ? 0 : 2, z: 1, width: 6, height: 3, yaw: 15,
  } : undefined;
  const draft = JSON.stringify({ snapshotVersion: 1, scene: { schemaVersion: 1, screenId, devices: [] },
    floorplan: { walls: [], zones: [] }, sceneVideoPlacement });
  return { name: "play.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({
    format: "might-player-v1", draft, digest: createHash("sha256").update(draft).digest("hex"),
  })) };
}

test("Player renders only explicitly selected local media at the saved world location", async ({ page }) => {
  let loaded = false;
  const requests = [];
  page.on("request", request => { if (loaded && request.url().startsWith("http")) requests.push(request.url()); });
  await page.addInitScript(() => {
    window.revokedMedia = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = function (value) {
      window.revokedMedia.push(value);
      revoke.call(URL, value);
    };
  });
  await page.goto("/player.html");
  loaded = true;
  const media = page.getByLabel("选择本地视频");
  const open = page.getByLabel("载入放映文件");
  const status = page.locator("#play-world-video-status");
  const videos = page.locator("video");
  await expect(media).toBeHidden();
  const showsVideo = async () => {
    const png = await page.locator("#play-canvas").screenshot();
    return page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [image.width, image.height];
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i] > 210 && pixels[i + 1] < 45 && pixels[i + 2] > 210) return true;
      return false;
    }, png.toString("base64"));
  };
  const videoFile = { name: "local.webm", mimeType: "video/webm", buffer: magentaVideo };
  await open.setInputFiles(playerFile("floor", "same-screen"));
  await expect(media).toBeVisible();
  await expect(videos).toHaveCount(0);
  await media.setInputFiles(videoFile);
  await expect(status).toContainText("地面覆盖视频正在播放");
  await expect.poll(showsVideo).toBe(true);
  await media.setInputFiles({ name: "bad.webm", mimeType: "video/webm", buffer: Buffer.from("not a video") });
  await expect(status).toContainText("原视频继续播放");
  await expect(videos).toHaveCount(1);
  await expect.poll(showsVideo).toBe(true);

  await open.setInputFiles(playerFile("upright", "same-screen"));
  await expect(status).toContainText("选择本地视频");
  await expect(videos).toHaveCount(0);
  await expect.poll(showsVideo).toBe(false);
  expect(await page.evaluate(() => window.revokedMedia.length)).toBe(2);
  await media.setInputFiles(videoFile);
  await expect(status).toContainText("场景竖放视频正在播放");
  await expect.poll(showsVideo).toBe(true);
  await page.getByRole("button", { name: "停止本地视频" }).click();
  await expect(videos).toHaveCount(0);
  await expect.poll(showsVideo).toBe(false);
  expect(await page.evaluate(() => window.revokedMedia.length)).toBe(3);
  await media.setInputFiles(videoFile);
  await expect(status).toContainText("场景竖放视频正在播放");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(videos).toHaveCount(0);
  expect(await page.evaluate(() => window.revokedMedia.length)).toBe(4);
  await open.setInputFiles(playerFile(undefined, "legacy-player"));
  await expect(page.locator("#play-status")).toContainText("legacy-player");
  await expect(media).toBeHidden();
  expect(requests).toEqual([]);
});
