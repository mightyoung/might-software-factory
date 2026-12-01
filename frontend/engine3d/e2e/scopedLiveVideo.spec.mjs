import { expect, test } from "@playwright/test";
import { probePort } from "./fixtures/instancing/endpoint.mjs";

test("synthetic live frames stay on the exact current publication and revoke only their own plane", async ({ page }) => {
  const a = "9007199254740992", b = "9007199254740993", c = "9223372036854775807";
  await page.goto(`http://127.0.0.1:${probePort}/e2e/fixtures/scoped-live-video.html`);
  const scene = page.locator("#scene");
  await expect(scene).toHaveAttribute("data-engine", "ready");
  await page.waitForFunction(() => window.scopedVideoFixture);
  const colors = async () => {
    const png = await scene.screenshot();
    return page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [image.width, image.height];
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let magenta = false, green = false;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 210 && pixels[i+1] < 45 && pixels[i+2] > 210) magenta = true;
        if (pixels[i] < 45 && pixels[i+1] > 210 && pixels[i+2] < 45) green = true;
      }
      return { magenta, green };
    }, png.toString("base64"));
  };
  await page.evaluate(([a, b]) => {
    window.scopedVideoFixture.open(a, "floor");
    window.scopedVideoFixture.open(b, "upright");
    window.scopedVideoFixture.deliver(b, "#00ff00");
  }, [a, b]);
  await expect(scene).toHaveAttribute("data-media", "playing");
  await expect.poll(colors).toEqual({ magenta: false, green: true });
  await page.evaluate(a => {
    window.scopedVideoFixture.deliver(a, "#ff00ff");
    window.scopedVideoFixture.revoke(a);
  }, a);
  await expect.poll(() => page.evaluate(() => window.scopedVideoFixture.events)).toEqual([
    ["open", a], ["abort", a], ["open", b], ["close", a],
  ]);
  await expect.poll(colors).toEqual({ magenta: false, green: true });
  await page.evaluate(c => {
    window.scopedVideoFixture.open(c, "floor");
    window.scopedVideoFixture.deliver(c, "#ff00ff");
  }, c);
  await expect.poll(colors).toEqual({ magenta: true, green: false });
  await page.evaluate(b => window.scopedVideoFixture.revoke(b), b);
  await expect.poll(colors).toEqual({ magenta: true, green: false });
  await page.evaluate(c => window.scopedVideoFixture.revoke(c), c);
  await expect(scene).toHaveAttribute("data-media", "revoked");
  await expect.poll(colors).toEqual({ magenta: false, green: false });
  expect(await page.evaluate(() => window.scopedVideoFixture.events)).toEqual([
    ["open", a], ["abort", a], ["open", b], ["close", a],
    ["abort", b], ["close", b], ["open", c], ["abort", c], ["close", c],
  ]);
});
