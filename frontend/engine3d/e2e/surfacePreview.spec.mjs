import { expect, test } from "@playwright/test";

import { magentaVideo as generated } from "./fixtures/magentaVideo.mjs";

async function showsVideo(page) {
  const screenshot = await page.locator("#viewport").screenshot();
  return page.evaluate(async encoded => {
    const src = new Image();
    src.src = "data:image/png;base64," + encoded;
    await src.decode();
    const frame = document.createElement("canvas");
    frame.width = src.width; frame.height = src.height;
    const ctx = frame.getContext("2d");
    ctx.drawImage(src, 0, 0);
    const bytes = ctx.getImageData(0, 0, frame.width, frame.height).data;
    for (let i = 0; i < bytes.length; i += 4)
      if (bytes[i] > 210 && bytes[i + 1] < 45 && bytes[i + 2] > 210) return true;
    return false;
  }, screenshot.toString("base64"));
}

test("Studio plays video on a model face, floor and freestanding plane without persisting local media", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("三维视口已就绪");
  await page.getByText("场景视频预览", { exact: true }).click();
  const file = page.getByLabel("本地视频", { exact: true });
  await page.getByLabel("贴面设备").selectOption("press-02");
  await page.getByLabel("设备表面").selectOption("+Z");
  await file.setInputFiles({ name: "local-fixture.webm", mimeType: "video/webm", buffer: generated });
  await page.getByRole("button", { name: "应用视频" }).click();
  const status = page.locator("#surface-status");
  await expect(status).toHaveText("播放中：成型机 02 · +Z。");
  const video = page.locator("#surface-preview video");
  await expect(video).toHaveCount(1);
  await expect.poll(() => showsVideo(page)).toBe(true);
  await file.setInputFiles({ name: "bad.webm", mimeType: "video/webm", buffer: Buffer.from("not a video") });
  await page.getByRole("button", { name: "应用视频" }).click();
  await expect(status).toContainText("原视频仍在播放");
  await expect(video).toHaveCount(1);
  await expect.poll(() => showsVideo(page)).toBe(true);

  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    let intercept = true;
    HTMLMediaElement.prototype.play = function () {
      if (!intercept || !this.classList.contains("surface-media")) return play.call(this);
      intercept = false;
      return new Promise(resolve => { window.finishStaleSurfacePlay = resolve; });
    };
  });
  await file.setInputFiles({ name: "pending.webm", mimeType: "video/webm", buffer: generated });
  await page.getByRole("button", { name: "应用视频" }).click();
  await expect(status).toHaveText("正在读取本地视频…");
  await file.setInputFiles({ name: "invalid.txt", mimeType: "text/plain", buffer: Buffer.from("invalid") });
  await page.getByRole("button", { name: "应用视频" }).click();
  await page.evaluate(() => window.finishStaleSurfacePlay());
  await expect(status).toContainText("不超过 64 MiB");
  await expect(video).toHaveCount(1);
  await expect.poll(() => showsVideo(page)).toBe(true);

  const exportPromise = page.waitForEvent("download");
  await page.locator("#snapshot-export").click();
  const exported = await exportPromise;
  const stream = await exported.createReadStream();
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  const draft = Buffer.concat(parts);
  expect(draft.toString()).not.toMatch(/local-fixture|blob:|videoSurface/);
  await expect(video).toHaveCount(1);
  await page.locator("#snapshot-import").setInputFiles({ name: "same-screen.json", mimeType: "application/json", buffer: draft });
  await expect(status).toContainText("请重新选择本地视频");
  await expect(video).toHaveCount(0);
  await expect.poll(() => showsVideo(page)).toBe(false);

  // A world plane does not require selecting or even having any device.
  const empty = { snapshotVersion: 1, scene: { schemaVersion: 1, screenId: "no-devices", devices: [] },
    floorplan: { walls: [], zones: [] } };
  await page.locator("#snapshot-import").setInputFiles({ name: "empty.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(empty)) });
  await expect(page.locator("#snapshot-status")).toContainText("no-devices");
  const mode = page.getByLabel("放置方式");
  await expect(mode).toHaveValue("floor");
  await expect(page.getByLabel("贴面设备")).toBeHidden();
  await page.getByLabel("X 坐标").fill("-3");
  await page.getByLabel("Z 坐标").fill("2");
  await page.getByLabel("宽度", { exact: true }).fill("6");
  await page.getByLabel("高度 / 地面进深").fill("4");
  await page.getByLabel("水平旋转").fill("30");
  await file.setInputFiles({ name: "floor.webm", mimeType: "video/webm", buffer: generated });
  await page.getByRole("button", { name: "应用视频" }).click();
  await expect(status).toHaveText("播放中：地面覆盖。");
  await expect.poll(() => showsVideo(page)).toBe(true);

  await mode.selectOption("upright");
  await page.getByLabel("中心高度").fill("1");
  await page.getByRole("button", { name: "应用视频" }).click();
  await expect(status).toContainText("底边不能低于地面");
  await expect(video).toHaveCount(1);
  await expect.poll(() => showsVideo(page)).toBe(true);
  await page.getByLabel("中心高度").fill("3");
  await page.getByRole("button", { name: "应用视频" }).click();
  await expect(status).toHaveText("播放中：场景竖放。");
  await expect(video).toHaveCount(1);
  await expect.poll(() => showsVideo(page)).toBe(true);
  // A valid fractional placement must remain usable through native form validation after import.
  await page.getByLabel("中心高度").fill("3.25");
  await page.getByLabel("水平旋转").fill("22.5");
  await page.getByRole("button", { name: "记入草稿" }).click();
  const placementDownload = page.waitForEvent("download");
  await page.locator("#snapshot-export").click();
  const savedPlacement = await placementDownload;
  const savedParts = [];
  for await (const chunk of await savedPlacement.createReadStream()) savedParts.push(chunk);
  await page.locator("#snapshot-import").setInputFiles({
    name: "restored-placement.json", mimeType: "application/json", buffer: Buffer.concat(savedParts),
  });
  await expect(page.locator("#surface-placement-status")).toContainText("已恢复视频位置");
  await expect(page.getByLabel("中心高度")).toHaveValue("3.25");
  await expect(page.getByLabel("水平旋转")).toHaveValue("22.5");
  await expect(video).toHaveCount(0);
  await file.setInputFiles({ name: "restored.webm", mimeType: "video/webm", buffer: generated });
  await page.getByRole("button", { name: "应用视频" }).click();
  await expect(status).toHaveText("播放中：场景竖放。");
  await expect.poll(() => showsVideo(page)).toBe(true);
  await page.getByRole("button", { name: "停止视频" }).click();
  await expect(video).toHaveCount(0);
  await expect.poll(() => showsVideo(page)).toBe(false);
});

test("an old floor preview error does not cancel a loading upright replacement", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("三维视口已就绪");
  await page.getByText("场景视频预览", { exact: true }).click();
  const mode = page.getByLabel("放置方式");
  const file = page.getByLabel("本地视频", { exact: true });
  const apply = page.getByRole("button", { name: "应用视频" });
  const stop = page.getByRole("button", { name: "停止视频" });
  const status = page.locator("#surface-status");
  const videos = page.locator("#surface-preview video");
  await mode.selectOption("floor");
  await file.setInputFiles({ name: "floor.webm", mimeType: "video/webm", buffer: generated });
  await apply.click();
  await expect(status).toHaveText("播放中：地面覆盖。");

  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!this.classList.contains("surface-media")) return play.call(this);
      HTMLMediaElement.prototype.play = play;
      return new Promise(resolve => {
        window.resumeSurfaceReplacement = () => resolve(play.call(this));
      });
    };
  });
  await mode.selectOption("upright");
  await file.setInputFiles({ name: "upright.webm", mimeType: "video/webm", buffer: generated });
  await apply.click();
  await expect(status).toHaveText("正在读取本地视频…");
  await expect(videos).toHaveCount(2);
  await videos.first().dispatchEvent("error");
  await expect(videos).toHaveCount(1);
  await expect(status).toHaveText("正在读取本地视频…");
  await expect(stop).toBeEnabled();
  await page.evaluate(() => { window.resumeSurfaceReplacement(); });
  await expect(status).toHaveText("播放中：场景竖放。");
  await expect(videos).toHaveCount(1);
  await stop.click();
  await expect(videos).toHaveCount(0);
});

test("stopping a loading replacement clears the active surface and ignores late readiness", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("三维视口已就绪");
  await page.getByText("场景视频预览", { exact: true }).click();
  const mode = page.getByLabel("放置方式");
  const file = page.getByLabel("本地视频", { exact: true });
  const apply = page.getByRole("button", { name: "应用视频" });
  const stop = page.getByRole("button", { name: "停止视频" });
  const status = page.locator("#surface-status");
  const videos = page.locator("#surface-preview video");
  const selectVideo = name => file.setInputFiles({ name, mimeType: "video/webm", buffer: generated });
  await mode.selectOption("floor");
  await selectVideo("floor.webm");
  await apply.click();
  await expect(status).toHaveText("播放中：地面覆盖。");
  await expect.poll(() => showsVideo(page)).toBe(true);

  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!this.classList.contains("surface-media")) return play.call(this);
      HTMLMediaElement.prototype.play = play;
      let ready;
      const pending = new Promise(resolve => { ready = resolve; });
      window.finishStoppedSurfacePlay = async () => { ready(); await pending; };
      return pending;
    };
    const revoke = URL.revokeObjectURL;
    window.revokedSurfaceUrls = [];
    URL.revokeObjectURL = url => {
      window.revokedSurfaceUrls.push(url);
      revoke.call(URL, url);
    };
  });
  await mode.selectOption("upright");
  await selectVideo("pending.webm");
  await apply.click();
  await expect(status).toHaveText("正在读取本地视频…");
  await expect(videos).toHaveCount(2);
  await expect(stop).toBeEnabled();
  const urls = await videos.evaluateAll(elements => elements.map(video => video.src));
  expect(new Set(urls).size).toBe(2);
  expect(urls.every(url => url.startsWith("blob:"))).toBe(true);
  await expect.poll(() => showsVideo(page)).toBe(true);

  await stop.click();
  await expect(status).toHaveText("已停止场景视频。");
  await expect(stop).toBeDisabled();
  await expect(videos).toHaveCount(0);
  expect((await page.evaluate(() => window.revokedSurfaceUrls)).sort()).toEqual(urls.sort());
  await expect.poll(() => showsVideo(page)).toBe(false);

  await page.evaluate(() => window.finishStoppedSurfacePlay());
  await expect(status).toHaveText("已停止场景视频。");
  await expect(stop).toBeDisabled();
  await expect(videos).toHaveCount(0);
  await expect.poll(() => showsVideo(page)).toBe(false);
});
