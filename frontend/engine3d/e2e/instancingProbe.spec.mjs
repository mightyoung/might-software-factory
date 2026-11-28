import { expect, test } from "@playwright/test";
import { probeURL } from "./fixtures/instancing/endpoint.mjs";

test("software WebGL renders equivalent geometry with 500 draws vs one and releases both modes twice", async ({ page }) => {
  const external = [];
  const sameOrigin = new URL(probeURL).origin;
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== sameOrigin) external.push(request.url());
  });
  await page.goto(probeURL);
  const run = page.getByRole("button", { name: "对比绘制" });
  const status = page.getByRole("status");
  for (const count of [1, 2]) {
    await run.click();
    await expect(status).toHaveText("对比完成。");
    await expect(status).toHaveAttribute("data-completed-runs", String(count));
    await expect(page.locator("#probe-draws-individual")).toHaveText("500");
    await expect(page.locator("#probe-draws-instanced")).toHaveText("1");
    await expect(page.locator("#probe-triangles")).toHaveText("6000 / 6000");
    await expect(page.locator("#probe-geometry")).toHaveText("0 → 1 → 0 / 0 → 1 → 0");
    await expect(page.locator("#probe-disposals")).toHaveText("2 / 2 / 1");
  }
  expect(external).toEqual([]);
});
