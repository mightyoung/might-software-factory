import { expect, test } from "@playwright/test";
import { syntheticGlb } from "../core/glbFixture.ts";

test("authoring saves immutable parametric versions, validates the anchor and restores older selections", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/");
  const panel = page.getByRole("region", { name: "参数化组件库" });
  const save = panel.getByRole("button", { name: "保存组件版本" });
  await save.click();
  await expect(panel.locator("#prefab-status")).toContainText("版本 1");
  const v1 = panel.getByRole("button", { name: /· v1$/ });
  await expect(v1).toHaveAttribute("aria-pressed", "true");
  await panel.getByLabel("锚点 X（米）").fill("3");
  await save.click();
  await expect(panel.locator("#prefab-error")).toContainText("设备边界");
  await expect(panel.getByRole("button", { name: /· v2$/ })).toHaveCount(0);
  await panel.getByLabel("组件长度（米）").fill("8");
  await panel.getByLabel("预览状态").selectOption("alarm");
  await save.click();
  await expect(panel.locator("#prefab-error")).toBeHidden();
  await expect(panel.locator("#prefab-status")).toContainText("版本 2");
  await expect(panel.locator("figcaption")).toContainText("8 × 1 × 1 米 · 告警");
  await expect(panel.locator("circle")).toHaveAttribute("cx", "3");
  await v1.focus();
  await v1.press("Enter");
  await expect(v1).toBeFocused();
  await expect(panel.getByLabel("组件长度（米）")).toHaveValue("4");
  await expect(panel.getByLabel("预览状态")).toHaveValue("normal");
  await expect(panel.locator("circle")).toHaveAttribute("cx", "2");
  await page.reload();
  await expect(panel.locator("#prefab-status")).toHaveText("暂无保存的组件。");
});

test("placing successive versions renders new devices without upgrading existing instances", async ({ page }) => {
  await page.addInitScript(() => {
    window.prefabDraws = 0;
    const draw = WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements = function (...args) {
      window.prefabDraws += 1;
      return draw.apply(this, args);
    };
  });
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("已就绪");
  const draws = () => page.evaluate(() => window.prefabDraws);
  await expect.poll(draws).toBeGreaterThan(0);
  const panel = page.getByRole("region", { name: "参数化组件库" });
  const save = panel.getByRole("button", { name: "保存组件版本" });
  const place = panel.getByRole("button", { name: "放入合成场景" });
  await expect(place).toBeDisabled();
  await save.click();
  await panel.getByLabel("放置 X（米）").fill("2");
  await panel.getByLabel("放置 Z（米）").fill("-3");
  await page.locator("#tour-device").selectOption("pump-01");
  await page.locator("#tour-name").fill("已有巡检点");
  await page.getByRole("button", { name: "添加机位" }).click();
  const before = await draws();
  await place.click();
  await expect.poll(draws).toBeGreaterThan(before);
  await expect(page.locator('#tour-device option[value="prefab-instance-1"]')).toHaveCount(1);
  await expect(page.locator("#tour-edit-list")).toContainText("已有巡检点");
  await expect(page.locator("#selection")).toContainText("conveyor-standard · v1 · 长 4 米");
  await expect(panel.locator("#prefab-placement-status")).toContainText("X 2、Z -3 米");
  await panel.getByLabel("组件长度（米）").fill("8");
  await save.click();
  await expect(page.locator("#selection")).toContainText("v1 · 长 4 米");
  await place.click();
  await expect(page.locator("#selection")).toContainText("v2 · 长 8 米");
  await page.locator("#devices").getByRole("button", { name: /conveyor-standard · v1$/ }).click();
  await expect(page.locator("#selection")).toContainText("v1 · 长 4 米");
  await expect(page.locator("#resize-tool")).toBeHidden();
});

test("draft reload preserves prefab values without stale pins or reused instance IDs", async ({ page }) => {
  await page.goto("/");
  const panel = page.getByRole("region", { name: "参数化组件库" });
  const save = panel.getByRole("button", { name: "保存组件版本" });
  const place = panel.getByRole("button", { name: "放入合成场景" });
  const input = page.getByLabel("读取场景草稿");
  async function exportDraft() {
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出场景草稿" }).click();
    const chunks = [];
    for await (const chunk of await (await pending).createReadStream()) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  const importDraft = (buffer) => input.setInputFiles({ name: "prefabs.json", mimeType: "application/json", buffer });
  const devices = () => page.locator("#devices");

  await save.click();
  await panel.getByLabel("放置 X（米）").fill("2");
  await place.click();
  const firstPin = devices().getByRole("button", { name: "标准输送带 · 正常 · conveyor-standard · v1" });
  await expect(firstPin).toBeVisible();
  const before = await exportDraft();
  const first = JSON.parse(before).scene.devices.find(({ id }) => id === "prefab-instance-1");
  expect(first).toMatchObject({ label: "标准输送带", position: [2, 0, 0] });

  await importDraft(Buffer.from("{}"));
  await expect(page.locator("#snapshot-error")).toBeVisible();
  await expect(firstPin).toBeVisible();
  expect(await exportDraft()).toEqual(before);

  await page.reload();
  await expect(firstPin).toHaveCount(0);
  await expect(place).toBeDisabled();
  await importDraft(before);
  await expect(page.locator("#snapshot-status")).toContainText("已读取");
  await expect(devices().getByRole("button", { name: "标准输送带 · 正常", exact: true })).toBeVisible();
  await expect(firstPin).toHaveCount(0);
  await expect(place).toBeDisabled();

  await panel.getByLabel("组件标识").fill("second-conveyor");
  await panel.getByLabel("组件名称").fill("第二条输送带");
  await panel.getByLabel("组件长度（米）").fill("8");
  await save.click();
  await place.click();
  await expect(devices().getByRole("button", { name: "第二条输送带 · 正常 · second-conveyor · v1" })).toBeVisible();
  const after = JSON.parse(await exportDraft()).scene.devices;
  expect(after.find(({ id }) => id === "prefab-instance-1")).toEqual(first);
  expect(after.filter(({ id }) => id.startsWith("prefab-instance-")).map(({ id }) => id))
    .toEqual(["prefab-instance-1", "prefab-instance-2"]);
  expect(after.find(({ id }) => id === "prefab-instance-2")).toMatchObject({ label: "第二条输送带", equipment: { dimensions: { length: 8 } } });
});

test("moving a session prefab updates the exported floor position without breaking its tour stop", async ({ page }) => {
  await page.goto("/");
  const form = page.locator("#prefab-relocate-form");
  await expect(form).toBeHidden();
  await page.getByRole("button", { name: "保存组件版本" }).click();
  await page.getByLabel("放置 X（米）").fill("2");
  await page.getByLabel("放置 Z（米）").fill("-3");
  await page.getByRole("button", { name: "放入合成场景" }).click();
  await expect(form.getByLabel("移动 X（米）")).toHaveValue("2");
  await expect(form.getByLabel("移动 Z（米）")).toHaveValue("-3");
  await page.getByLabel("机位设备").selectOption("prefab-instance-1");
  await page.getByLabel("机位名称").fill("组件巡检");
  await page.getByRole("button", { name: "添加机位" }).click();
  await page.locator('#hud-editor input[value="alarms"]').uncheck();
  await page.getByLabel("组件长度（米）").fill("8");
  await page.getByRole("button", { name: "保存组件版本" }).click();
  await page.getByLabel("选择 GLB 文件").setInputFiles({
    name: "synthetic-preview.glb", mimeType: "model/gltf-binary", buffer: Buffer.from(syntheticGlb()),
  });
  const closePreview = page.getByRole("button", { name: "返回合成场景" });
  await expect(closePreview).toBeVisible();
  const { readFile } = await import("node:fs/promises");
  async function exportDraft() {
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出场景草稿" }).click();
    return readFile(await (await pending).path());
  }
  const before = JSON.parse((await exportDraft()).toString());
  await form.getByLabel("移动 X（米）").fill("11");
  await form.evaluate((element) => element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await expect(form.locator("#prefab-relocate-message")).toContainText("±10 米");
  expect(JSON.parse((await exportDraft()).toString())).toEqual(before);
  await expect(closePreview).toBeVisible();

  await form.getByLabel("移动 X（米）").fill("-6.5");
  await form.getByLabel("移动 Z（米）").fill("4");
  await form.getByRole("button", { name: "应用位置" }).click();
  await expect(form.locator("#prefab-relocate-message")).toContainText("X -6.5、Z 4 米");
  await expect(page.locator("#selection")).toContainText("conveyor-standard · v1 · 长 4 米");
  await expect(page.locator("#tour-edit-list")).toContainText("组件巡检");
  await expect(closePreview).toBeVisible();

  const raw = await exportDraft();
  const snapshot = JSON.parse(raw.toString());
  const instances = snapshot.scene.devices.filter((device) => device.id === "prefab-instance-1");
  expect(instances).toHaveLength(1);
  expect(instances[0].position).toEqual([-6.5, 0, 4]);
  expect(snapshot.cameraTour).toEqual([{ deviceId: "prefab-instance-1", label: "组件巡检", dwellSeconds: 3 }]);
  expect(snapshot.hudWidgets).toEqual(["devices", "walls", "zones"]);
  expect(snapshot).toEqual({ ...before, scene: { ...before.scene,
    devices: before.scene.devices.map((device) => device.id === "prefab-instance-1"
      ? { ...device, position: [-6.5, 0, 4] } : device),
  } });

  await page.locator("#snapshot-import").setInputFiles({ name: "scene.json", mimeType: "application/json", buffer: raw });
  await expect(page.locator("#snapshot-status")).toContainText("已读取");
  await page.locator("#devices").getByRole("button", { name: "标准输送带 · 正常", exact: true }).click();
  await expect(form).toBeHidden();
  await expect(page.locator("#tour-edit-list")).toContainText("组件巡检");
});
