import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";

const endpoint = "/api/v1/studio-player/screens/floor-one/snapshot";
const draft = (screenId = "floor-one") => JSON.stringify({
  snapshotVersion: 1, scene: { schemaVersion: 1, screenId, devices: [] },
  floorplan: { walls: [], zones: [] },
});
const digest = value => createHash("sha256").update(value).digest("hex");
const response = (version, body = draft()) => ({
  body, headers: { "content-type": "application/json", "x-studio-publication-version": version, etag: '"' + digest(body) + '"' },
});
const offline = () => {
  const body = draft("offline-floor");
  return { name: "offline.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: "might-player-v1", digest: digest(body), draft: body })) };
};
async function controls(page) {
  await page.goto("/player.html");
  await page.getByText("联机读取已发布场景", { exact: true }).click();
  await page.getByLabel("屏幕标识").fill("floor-one");
  return { version: page.getByLabel("发布版本"), open: page.getByRole("button", { name: "读取发布版" }),
    status: page.locator("#play-status"), error: page.locator("#play-error") };
}

test("online latest shows actual pin, rejects adjacent mismatched pin, offline makes no requests", async ({ page }) => {
  const urls = [];
  await page.route("**/api/v1/studio-player/**", async route => {
    urls.push(new URL(route.request().url()).pathname + new URL(route.request().url()).search);
    await route.fulfill(response("9007199254740993"));
  });
  const { version, open, status, error } = await controls(page);
  expect(urls).toEqual([]);
  await open.click();
  await expect(status).toContainText("发布版 9007199254740993");
  expect(urls).toEqual([endpoint]);
  await version.fill("9007199254740992");
  await open.click();
  await expect(error).toContainText("发布版本不匹配");
  await expect(status).not.toContainText("发布版 9007199254740993");
  await version.fill("");
  await version.focus();
  await page.keyboard.insertText("92233720368547758070");
  await open.click();
  await expect(error).toContainText("发布版本必须");
  expect(urls).toEqual([endpoint, endpoint + "?version=9007199254740992"]);
  await page.getByLabel("载入放映文件").setInputFiles(offline());
  await expect(status).toContainText("正在放映 offline-floor");
  expect(urls).toHaveLength(2);
});

test("a late response cannot replace the current version or a newer offline load", async ({ page }) => {
  const requests = [];
  let release;
  let completed;
  const held = new Promise(resolve => { release = resolve; });
  const finished = new Promise(resolve => { completed = resolve; });
  await page.addInitScript(() => {
    const native = window.fetch.bind(window);
    window.fetch = (resource, options) => native(resource, { ...options, signal: undefined });
  });
  await page.route("**/api/v1/studio-player/**", async route => {
    const v = new URL(route.request().url()).searchParams.get("version");
    requests.push(v);
    if (v === "1") { await held; await route.fulfill(response(v)); completed(); }
    else await route.fulfill(response(v));
  });
  const { version, open, status } = await controls(page);
  await version.fill("1");
  await open.click();
  await expect.poll(() => requests).toEqual(["1"]);
  await version.fill("2");
  await open.click();
  await expect(status).toContainText("发布版 2");
  await page.getByLabel("载入放映文件").setInputFiles(offline());
  await expect(status).toContainText("正在放映 offline-floor");
  release();
  await finished;
  await page.waitForLoadState("networkidle");
  await expect(status).toContainText("正在放映 offline-floor");
  expect(requests).toEqual(["1", "2"]);
});

test("missing metadata, wrong screen and unavailable snapshots cannot render", async ({ page }) => {
  let reply = { body: draft(), contentType: "application/json" };
  await page.route("**/api/v1/studio-player/**", route => route.fulfill(reply));
  const { open, status, error } = await controls(page);
  await open.click();
  await expect(error).toContainText("缺少有效的发布版本");
  reply = response("4", draft("other-floor"));
  await open.click();
  await expect(error).toContainText("与当前屏幕不一致");
  reply = { status: 403, body: "{}" };
  await open.click();
  await expect(error).toContainText("没有此屏幕的放映权限");
  await expect(status).not.toContainText("正在放映");
});
