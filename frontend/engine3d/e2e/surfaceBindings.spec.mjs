import { expect, test } from "@playwright/test";

test("Studio retains an imported surface reference without attempting to play it", async ({ page, baseURL }) => {
  const foreign = [];
  const networkAfterLoad = [];
  let loaded = false;
  const origin = new URL(baseURL).origin;
  page.on("request", request => {
    if (!request.url().startsWith("http")) return;
    if (new URL(request.url()).origin !== origin) foreign.push(request.url());
    if (loaded && ["xhr", "fetch", "media"].includes(request.resourceType())) networkAfterLoad.push(request.url());
  });
  await page.goto("/");
  loaded = true;
  const binding = { deviceId: "box", face: "+Z", sourceRef: "vid_0123456789abcdef0123456789abcdef" };
  const snapshot = {
    snapshotVersion: 1,
    scene: {
      schemaVersion: 1,
      screenId: "restored-surface",
      devices: [{ id: "box", label: "贴面设备", position: [0, 0, 0], size: [2, 3, 2], primitive: "box", state: "normal" }],
    },
    floorplan: { walls: [], zones: [] },
    videoSurfaces: [binding],
  };
  await page.locator("#snapshot-import").setInputFiles({ name: "scene.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(snapshot)) });
  await expect(page.locator("#snapshot-status")).toContainText("restored-surface");
  const download = page.waitForEvent("download");
  await page.locator("#snapshot-export").click();
  const result = await download;
  const chunks = [];
  for await (const chunk of await result.createReadStream()) chunks.push(chunk);
  expect(JSON.parse(Buffer.concat(chunks).toString()).videoSurfaces).toEqual([binding]);
  await expect(page.locator("video")).toHaveCount(0);
  expect(foreign).toEqual([]);
  expect(networkAfterLoad).toEqual([]);
});
