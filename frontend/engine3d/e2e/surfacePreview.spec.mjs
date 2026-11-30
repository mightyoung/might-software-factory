import { expect, test } from "@playwright/test";

test("Studio applies local video to a model face and leaves it out of saved scenes", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("三维视口已就绪");
  const generated = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64; canvas.height = 48;
    const context = canvas.getContext("2d");
    const stream = canvas.captureStream(15);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    const done = new Promise(resolve => recorder.addEventListener("dataavailable", event => resolve(event.data), { once: true }));
    let frame = 0;
    const timer = setInterval(() => {
      context.fillStyle = frame++ % 2 ? "#ff00ff" : "#f200f2";
      context.fillRect(0, 0, 64, 48);
    }, 65);
    try {
      recorder.start();
      await new Promise(resolve => setTimeout(resolve, 500));
      recorder.stop();
      return Array.from(new Uint8Array(await (await done).arrayBuffer()));
    } finally {
      clearInterval(timer);
      for (const track of stream.getTracks()) track.stop();
    }
  });
  await page.getByText("视频贴面预览", { exact: true }).click();
  const file = page.getByLabel("本地视频", { exact: true });
  await page.getByLabel("贴面设备").selectOption("press-02");
  await page.getByLabel("设备表面").selectOption("+Z");
  await file.setInputFiles({ name: "local-fixture.webm", mimeType: "video/webm", buffer: Buffer.from(generated) });
  await page.getByRole("button", { name: "应用贴面" }).click();
  const status = page.locator("#surface-status");
  await expect(status).toHaveText("播放中：成型机 02 · +Z。");
  const video = page.locator("#surface-preview video");
  await expect(video).toHaveCount(1);
  const canvas = page.locator("#viewport");
  const showsVideo = async () => {
    const screenshot = await canvas.screenshot();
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
  };
  await expect.poll(showsVideo).toBe(true);
  await file.setInputFiles({ name: "bad.webm", mimeType: "video/webm", buffer: Buffer.from("not a video") });
  await page.getByRole("button", { name: "应用贴面" }).click();
  await expect(status).toContainText("原贴面仍在播放");
  await expect(video).toHaveCount(1);
  await expect.poll(showsVideo).toBe(true);

  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    let intercept = true;
    HTMLMediaElement.prototype.play = function () {
      if (!intercept || !this.classList.contains("surface-media")) return play.call(this);
      intercept = false;
      return new Promise(resolve => { window.finishStaleSurfacePlay = resolve; });
    };
  });
  await file.setInputFiles({ name: "pending.webm", mimeType: "video/webm", buffer: Buffer.from(generated) });
  await page.getByRole("button", { name: "应用贴面" }).click();
  await expect(status).toHaveText("正在读取本地视频…");
  await file.setInputFiles({ name: "invalid.txt", mimeType: "text/plain", buffer: Buffer.from("invalid") });
  await page.getByRole("button", { name: "应用贴面" }).click();
  await page.evaluate(() => window.finishStaleSurfacePlay());
  await expect(status).toContainText("不超过 64 MiB");
  await expect(video).toHaveCount(1);
  await expect.poll(showsVideo).toBe(true);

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
  await expect.poll(showsVideo).toBe(false);
});
