// 文件名决定执行顺序：它会新增记录，必须排在依赖“共 3 条”的 finding.e2e.ts 之后、改密码的 password.e2e.ts 之前。
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { openFindingReport, openInTab, selectReportOrganization } from "./findingForm";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

test("整改中的记录：选择 PNG → 隔离扫描 → 终结发布 → 提交整改；非图片被拦截", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("租户编码").fill("demo");
  await page.getByLabel("账号").fill("demo");
  await page.getByLabel("密码").fill("demo");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.locator(".ledger-row").first()).toBeVisible();

  await page.getByLabel("状态").selectOption("RECTIFYING");
  await page.getByRole("button", { name: "查询" }).click();
  const tab = await openInTab(page, () => page.getByRole("button", { name: "详情" }).first().click());

  const file = tab.getByLabel(/选择图片/);
  await expect(file).toBeVisible();
  if (process.env.E2E_PREVIEW === "http") expect(await tab.evaluate(() => performance.getEntriesByType("resource").some(({ name }) =>
    /\/FindingDetails-[^/]+\.js$/.test(new URL(name).pathname)
  ))).toBe(true);
  await file.setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("x") });
  await expect(tab.getByRole("alert")).toContainText("只支持 PNG 或 JPEG");

  await file.setInputFiles({ name: "护栏.png", mimeType: "image/png", buffer: PNG });
  await expect(tab.getByRole("status").filter({ hasText: "护栏.png" })).toContainText("已终结", { timeout: 15_000 });
  await tab.getByLabel("整改说明").fill("已加装护栏并复测");
  await tab.getByRole("button", { name: "提交整改" }).click();
  await expect(tab.locator(".status-current")).toHaveText("待验收");
});

test("未成立的记录：基于此创建关联上报，新记录详情带关联行，可回看原记录", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("租户编码").fill("demo");
  await page.getByLabel("账号").fill("demo");
  await page.getByLabel("密码").fill("demo");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.locator(".ledger-row").first()).toBeVisible();

  // 先造一条并在人员确认阶段判不成立（上报、详情都在新标签页里）
  const first = await openFindingReport(page);
  const tab = first.page;
  await selectReportOrganization(first.organization, { id: "11111111-1111-4111-8111-111111111111", name: "一车间", code: "WS-A" });
  await tab.getByLabel(/所在位置/).fill("关联测试工位");
  await tab.getByLabel(/隐患描述/).fill("关联测试：原记录");
  await first.submit.click();
  await tab.getByRole("button", { name: "查看详情" }).click();
  const detail = tab.getByLabel("隐患详情面板");
  await detail.getByRole("button", { name: "判定未成立" }).click();
  await detail.getByLabel(/意见/).fill("现场未发现");
  await detail.getByRole("button", { name: "确认判定未成立" }).click();
  await expect(detail.locator(".status-current")).toHaveText("不成立");

  // 基于此创建关联上报：又一个新标签页
  const relatedTab = await openInTab(tab, () => detail.getByRole("button", { name: "基于此创建关联上报" }).click());
  await expect(relatedTab.getByText(/基于未成立记录/)).toBeVisible();
  const related = relatedTab.getByRole("complementary", { name: "新建上报面板" });
  await related.getByRole("combobox").first().selectOption("11111111-1111-4111-8111-111111111111");
  await relatedTab.getByLabel(/所在位置/).fill("关联测试工位");
  await relatedTab.getByLabel(/隐患描述/).fill("关联测试：补充新证据");
  await related.getByRole("button", { name: "提交上报" }).click();
  await relatedTab.getByRole("button", { name: "查看详情" }).click();
  await expect(relatedTab.getByLabel("隐患详情面板").getByText("由一条未成立记录补充新证据而来")).toBeVisible();
  const originalTab = await openInTab(relatedTab, () => relatedTab.getByRole("button", { name: /查看原记录/ }).click());
  await expect(originalTab.getByLabel("隐患详情面板").locator(".status-current")).toHaveText("不成立");
});

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

for (const [theme, width] of [["light", 1440], ["dark", 390]] as const)
test(`详情代码尚在载入或加载失败时可关闭、重载，且不掩盖 403（${theme}）`, async ({ page, context }) => {
  await page.setViewportSize({ width, height: 900 });
  test.skip(process.env.E2E_PREVIEW !== "http", "只在生产构建拦截带哈希的详情资源");
  await page.goto("/");
  await page.getByLabel("租户编码").fill("demo");
  await page.getByLabel("账号").fill("demo");
  await page.getByLabel("密码").fill("demo");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.locator(".ledger-row").first()).toBeVisible();

  await page.getByRole("combobox", { name: "主题" }).selectOption(theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let available = false;
  await context.route(/\/assets\/FindingDetails-[^/]+\.js$/, async route => {
    await held;
    if (available) await route.continue();
    else await route.abort();
  });
  const tab = await openInTab(page, () => page.getByRole("button", { name: "详情" }).first().press("Enter"));
  await tab.setViewportSize({ width, height: 900 });
  async function scan(label: string) {
    await expect(tab.locator("html")).toHaveAttribute("data-theme", theme);
    const { violations } = await new AxeBuilder({ page: tab }).withTags(WCAG).analyze();
    expect(violations.map(({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target.join(" ")).join(", ")}`), label).toEqual([]);
  }
  const panel = tab.getByRole("complementary", { name: "隐患详情面板" });
  await expect(panel.getByRole("status")).toContainText("正在载入隐患详情");
  const close = panel.getByRole("button", { name: "关闭详情" });
  await expect(close).toBeEnabled();
  await close.focus();
  await expect(close).toBeFocused();
  await scan("详情代码加载中");
  release();
  const reload = panel.getByRole("button", { name: "重新加载页面" });
  await expect(reload).toBeEnabled();
  const detailURL = tab.url() + "&tag=%2f&tag=%2F&empty=";
  await tab.goto(detailURL);
  await expect(reload).toBeEnabled();
  await scan("详情代码加载失败");
  available = true;
  await reload.press("Enter");
  await expect(panel.getByRole("heading", { name: "基本信息" })).toBeVisible();
  expect(tab.url()).toBe(detailURL);

  available = false;
  const id = new URL(detailURL).searchParams.get("caseId")!;
  let deniedReads = 0;
  await tab.route(`**/api/v1/entities/finding/${id}`, route => {
    deniedReads++;
    return route.fulfill({ status: 403, json: { code: "FORBIDDEN" } });
  });
  await tab.goto(detailURL);
  await expect(panel.getByRole("alert")).toContainText("无权读取");
  await expect(reload).toHaveCount(0);
  const retry = panel.getByRole("button", { name: "重试读取" });
  await expect(retry).toBeEnabled();
  await scan("详情读取被拒绝（403）");
  const priorReads = deniedReads;
  await retry.press("Enter");
  await expect.poll(() => deniedReads).toBe(priorReads + 1);
  await expect(panel.getByRole("alert")).toContainText("无权读取");
  await expect(reload).toHaveCount(0);
  await close.focus();
  await expect(close).toBeFocused();
  // Enter activates on keydown; the popup may close before a keyup can be sent.
  const closed = tab.waitForEvent("close");
  await tab.keyboard.down("Enter");
  await closed;
});
