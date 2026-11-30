import { expect, test } from "@playwright/test";
import { probeURL } from "./fixtures/instancing/endpoint.mjs";

test("decoded video is composited into the box and released when cleared or changing screens", async ({page}) => {
  await page.goto(new URL("../video-surface.html",probeURL).href);
  const canvas = page.locator("#model");
  await expect(canvas).toHaveAttribute("data-engine","ready");
  const coloredPixels = async () => {
    const png = await canvas.screenshot();
    return page.evaluate(async (encoded) => {
      const image = new Image();
      image.src = "data:image/png;base64," + encoded;
      await image.decode();
      const copy = document.createElement("canvas");
      copy.width = image.width;
      copy.height = image.height;
      const context = copy.getContext("2d");
      context.drawImage(image,0,0);
      const rgba = context.getImageData(0,0,copy.width,copy.height).data;
      let colored = 0;
      for (let i=0; i<rgba.length; i+=4)
        if (rgba[i] > 180 && rgba[i+1] < 90 && rgba[i+2] > 180) colored++;
      return colored;
    }, png.toString("base64"));
  };
  expect(await coloredPixels()).toBe(0);
  await page.evaluate(()=>window.videoSurfaceProbe.pause());
  expect(await page.evaluate(()=>window.videoSurfaceProbe.bind())).toBe(true);
  await expect.poll(coloredPixels).toBeGreaterThan(100);
  await page.evaluate(()=>window.videoSurfaceProbe.play());
  expect(await page.evaluate(()=>window.videoSurfaceProbe.bind("missing"))).toBe(false);
  await expect.poll(coloredPixels).toBeGreaterThan(100);
  await page.evaluate(()=>window.videoSurfaceProbe.state());
  await expect.poll(coloredPixels).toBeGreaterThan(100);
  await page.evaluate(()=>window.videoSurfaceProbe.disconnect());
  await expect.poll(coloredPixels).toBe(0);
  await page.evaluate(()=>window.videoSurfaceProbe.reconnect());
  await expect.poll(coloredPixels).toBeGreaterThan(100);
  await page.evaluate(()=>window.videoSurfaceProbe.clear());
  await expect.poll(coloredPixels).toBe(0);
  expect(await page.evaluate(()=>window.videoSurfaceProbe.bind())).toBe(true);
  await expect.poll(coloredPixels).toBeGreaterThan(100);
  await page.evaluate(()=>window.videoSurfaceProbe.swap());
  await expect.poll(coloredPixels).toBe(0);
});
