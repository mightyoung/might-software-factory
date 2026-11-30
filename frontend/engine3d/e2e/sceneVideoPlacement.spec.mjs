import { expect, test } from "@playwright/test";

async function downloadedJson(page, selector) {
  const ready = page.waitForEvent("download");
  await page.locator(selector).click();
  const download = await ready;
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

test("Studio remembers world video placement across drafts without loading or saving any media", async ({ page, baseURL }) => {
  const network = [];
  let loaded = false;
  page.on("request", request => {
    const url = new URL(request.url());
    if (loaded && /^https?:$/.test(url.protocol) &&
        (url.origin !== new URL(baseURL).origin || ["xhr", "fetch", "media"].includes(request.resourceType()))) {
      network.push(request.url());
    }
  });
  await page.goto("/");
  loaded = true;
  await page.getByText("场景视频预览", { exact: true }).click();
  const mode = page.getByLabel("放置方式");
  const save = page.getByRole("button", { name: "记入草稿" });
  const erase = page.getByRole("button", { name: "移除已保存位置" });
  await expect(save).toBeHidden();
  await mode.selectOption("floor");
  await page.locator("#surface-x").fill("-3.25");
  await page.locator("#surface-z").fill("1.125");
  await page.locator("#surface-width").fill("9");
  await page.locator("#surface-height").fill("5");
  await page.locator("#surface-yaw").fill("22.5");
  expect((await downloadedJson(page, "#snapshot-export")).sceneVideoPlacement).toBeUndefined();
  await save.click();
  await expect(page.locator("#surface-placement-status")).toContainText("位置已记入");
  const draft = await downloadedJson(page, "#snapshot-export");
  const floor = { mode: "floor", x: -3.25, y: 0, z: 1.125, width: 9, height: 5, yaw: 22.5 };
  expect(draft.sceneVideoPlacement).toEqual(floor);
  await mode.selectOption("upright");
  await page.locator("#surface-y").fill("1");
  await save.click();
  await expect(page.locator("#surface-placement-status")).toContainText("底边不能低于地面");
  expect((await downloadedJson(page, "#snapshot-export")).sceneVideoPlacement).toEqual(floor);

  const importDraft = page.locator("#snapshot-import");
  await importDraft.setInputFiles({ name: "floor.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(draft)) });
  await expect(page.locator("#surface-placement-status")).toContainText("已恢复视频位置");
  await expect(mode).toHaveValue("floor");
  await expect(page.locator("#surface-x")).toHaveValue("-3.25");
  await expect(page.locator("#surface-z")).toHaveValue("1.125");
  await expect(page.locator("#surface-yaw")).toHaveValue("22.5");
  await expect(page.locator("#surface-y")).toBeHidden();
  await expect(page.locator("#surface-file")).toHaveValue("");
  await expect(page.locator("#surface-preview video")).toHaveCount(0);

  await mode.selectOption("upright");
  await page.locator("#surface-y").fill("3.25");
  await save.click();
  const player = await downloadedJson(page, "#player-export");
  expect(JSON.parse(player.draft).sceneVideoPlacement).toEqual({ ...floor, mode: "upright", y: 3.25 });
  expect(player.draft).not.toMatch(/blob:|sourceRef|\.mp4|\.webm/);
  await erase.click();
  expect((await downloadedJson(page, "#snapshot-export")).sceneVideoPlacement).toBeUndefined();
  expect(network).toEqual([]);
});
