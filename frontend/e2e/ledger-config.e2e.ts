import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// Test-owned configuration API fixtures exercise real HTTP adapter and browser controls.
test("台账配置保存、比较、恢复、独立复制与显式发布支持 Astryx 键盘操作", async ({
  page,
}) => {
  // Match plain LAN HTTP, where crypto.getRandomValues works but randomUUID is unavailable.
  await page.addInitScript(() => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
  });
  const editorRequests: string[] = [];
  const permissionEditorRequests: string[] = [];
  const comparisonRequests: string[] = [];
  const scriptRequests = new Set<string>();
  const permissionReads: string[] = [];
  const configurationReads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.resourceType() === "script") scriptRequests.add(path);
    if (request.resourceType() === "script" && /\/ledgerConfig\/LedgerConfigPage\.tsx$|\/assets\/LedgerConfigPage-[^/]+\.js$/.test(path))
      editorRequests.push(request.url());
    if (request.resourceType() === "script" && /\/platform\/PermissionConfigPage\.tsx$|\/assets\/PermissionConfigPage-[^/]+\.js$/.test(path))
      permissionEditorRequests.push(path);
    if (request.resourceType() === "script" && /\/ledgerConfig\/LedgerConfigComparison\.tsx$|\/assets\/LedgerConfigComparison-[^/]+\.js$/.test(path))
      comparisonRequests.push(path);
    if (request.method() === "GET" && /^\/api\/v1\/admin\/(roles|permissions)$/.test(path))
      permissionReads.push(path);
    if (request.method() === "GET" && path.startsWith("/api/v1/admin/ledger-configurations"))
      configurationReads.push(path);
  });
  const permissions = [
    "ledger.configuration.read",
    "ledger.configuration.manage",
    "ledger.configuration.publish",
    "platform.permission.read",
  ];
  await page.route("**/api/v1/session/bootstrap", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = await response.json();
    body.data.permissions.push(...permissions);
    body.data.applications.push({
      id: "platform",
      name: "系统设置",
      entryPath: "platform/ledger-configurations",
    });
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/v1/applications/platform/menu", (route) =>
    route.fulfill({
      json: {
        data: {
          schemaVersion: 1,
          applicationId: "platform",
          title: "系统设置",
          nodes: [
            {
              id: "ledger-config",
              label: "台账配置",
              path: "platform/ledger-configurations",
              permission: permissions[0],
            },
          ],
          permissions,
          authorization: {
            tenantAuthEpoch: 1,
            memberAuthEpoch: 1,
            applicationVersion: 1,
          },
        },
      },
    }),
  );
  await page.route("**/api/v1/admin/permissions", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/v1/admin/roles", (route) => route.fulfill({ json: { roles: [] } }));
  type Definition = {
    name: string;
    fields: { key: string; label: string; type: string; required: boolean }[];
    listFields: string[];
    queryFields: string[];
    workflow?: NonNullable<import("../src/features/ledgerConfig/model").LedgerConfiguration["workflow"]>;
  };
  type Snapshot = {
    key: string;
    version: number;
    definition: Definition;
    publishedVersion: number | null;
    sourceVersion: number | null;
    savedAt: string;
    savedBy: string;
  };
  const versions: Snapshot[] = [];
  let loseNextSaveResponse = false;
  let directoryFailure = 0;
  const receipts = new Map<string, { body: unknown; snapshot: Snapshot }>();
  const histories = new Map<string, Snapshot[]>([["purchase", versions]]);
  const approvalTargets = ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000001"];
  const saveAttempts: { key: string; expectedVersion: number }[] = [];
  await page.route("**/api/v1/admin/ledger-configurations**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const key = path.split("/")[5];
    const current = key ? histories.get(key) ?? [] : [];
    if (route.request().method() === "GET") {
      if (!key && directoryFailure) {
        await route.fulfill({ status: directoryFailure, json: { code: "FIXTURE", message: "fixture" } });
        return;
      }
      await route.fulfill({
        json: path.endsWith("/versions")
          ? { versions: current }
          : {
              items: [...histories.values()]
                .filter((history) => history.length > 0)
                .map(([latest]) => ({
                  ...latest,
                  latestVersion: latest!.version,
                })),
            },
      });
      return;
    }
    const body = route.request().postDataJSON();
    expect(key).toBeTruthy();
    if (path.endsWith("/publish")) {
      expect(body.expectedPublishedVersion).toBe(current[0]?.publishedVersion ?? null);
      const published = body.version;
      if (key === "ordered_purchase") {
        expect(current.find(({ version }) => version === published)?.definition.workflow?.nodes
          .find(({ kind }) => kind === "step")?.approval?.targets).toEqual(approvalTargets);
      }
      current.forEach((entry) => { entry.publishedVersion = published; });
      await route.fulfill({
        json: { ...current[0], publishedVersion: published },
      });
      return;
    }
    expect(body.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const existing = receipts.get(body.requestId);
    if (existing) {
      expect(body).toEqual(existing.body);
      await route.fulfill({ json: existing.snapshot });
      return;
    }
    if (path.endsWith("/versions")) {
      saveAttempts.push({ key: key!, expectedVersion: body.expectedVersion });
      expect(body.expectedVersion).toBe(current.length);
    }
    const definition = path.endsWith("/restore")
      ? current.find((value) => value.version === body.sourceVersion)!
          .definition
      : body.definition;
    const next = {
      key: key!,
      version: current.length + 1,
      definition,
      publishedVersion: current[0]?.publishedVersion ?? null,
      sourceVersion: body.sourceVersion ?? null,
      savedAt: new Date().toISOString(),
      savedBy: "配置员",
    };
    current.unshift(next);
    histories.set(key!, current);
    receipts.set(body.requestId, { body, snapshot: next });
    if (loseNextSaveResponse) {
      loseNextSaveResponse = false;
      await route.abort();
      return;
    }
    await route.fulfill({ json: next });
  });
  await page.goto("/");
  await page.getByLabel("租户编码").fill("demo");
  await page.getByLabel("账号").fill("demo");
  await page.getByLabel("密码").fill("demo");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.locator(".ledger-row").first()).toBeVisible();
  expect(editorRequests).toEqual([]);
  expect(permissionEditorRequests).toEqual([]);
  expect(permissionReads).toEqual([]);
  expect(configurationReads).toEqual([]);
  const settingsPath = new URL(page.url()).pathname.replace("safety/findings", "platform");
  await page.goto(settingsPath + "/permissions");
  await expect(page.getByText("暂无角色。")).toBeVisible();
  expect(permissionEditorRequests.length).toBeGreaterThan(0);
  expect(editorRequests).toEqual([]);
  expect(permissionReads).toHaveLength(2);
  expect(configurationReads).toEqual([]);

  await page.goto(settingsPath + "/ledger-configurations");
  await page.getByLabel("台账标识").fill("purchase");
  expect(editorRequests.length).toBeGreaterThan(0);
  expect(configurationReads).toEqual(["/api/v1/admin/ledger-configurations"]);
  expect(permissionReads).toHaveLength(2);
  await page.getByLabel("台账名称").fill("采购申请");
  await page.getByRole("button", { name: "添加字段" }).click();
  await page.getByLabel("字段标识").fill("quantity");
  await page.getByLabel("字段名称").fill("数量");
  await page.getByLabel("字段类型").selectOption("number");
  await page.getByRole("checkbox", { name: "列表显示" }).focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("checkbox", { name: "列表显示" })).toBeChecked();
  await page.getByRole("checkbox", { name: "允许查询" }).click();
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "已保存草稿版本 1" }),
  ).toBeVisible();
  expect(versions[0].definition.workflow).toBeUndefined();
  const canvas = page.getByRole("region", { name: "流程设计", exact: true }).first();
  scriptRequests.clear();
  await page.reload();
  await page.getByRole("navigation", { name: "已配置台账" }).getByRole("button", { name: /采购申请/ }).click();
  await expect(page.getByRole("list", { name: "列表字段" })).toBeVisible();
  await expect(page.getByRole("table", { name: "列表预览" })).toBeVisible();
  await expect(page.getByRole("button", { name: "比较版本 1", exact: true })).toBeVisible();
  await expect(canvas.getByLabel("节点名称")).toHaveValue("登记");
  // The default selected node's policies load without another click.
  await expect(canvas.getByLabel("审批人来源")).toBeVisible();
  expect([...scriptRequests].some(path => /LedgerConfigComparison|PermissionConfigPage/.test(path))).toBe(false);
  if (process.env.E2E_PREVIEW) {
    const manifest = JSON.parse(readFileSync("dist/.vite/manifest.json", "utf8"));
    const initial = new Set<string>();
    function visit(key: string) {
      const { file, imports = [] } = manifest[key];
      if (!initial.has("/" + file)) {
        initial.add("/" + file);
        imports.forEach(visit);
      }
    }
    visit("index.html");
    const scripts = [...scriptRequests].filter(path => path.startsWith("/assets/") && !initial.has(path));
    expect(scripts.some(path => path.includes("LedgerConfigPage-"))).toBe(true);
    expect(scripts.some(path => path.includes("LedgerNodeProperties-"))).toBe(true);
    const size = (paths: string[]) => paths.reduce((sum, path) =>
      sum + gzipSync(readFileSync(join("dist", path))).length, 0);
    const coldBytes = size(scripts);
    console.log(`Configuration gzip with default node policies: ${coldBytes} B`);
    expect(coldBytes).toBeLessThanOrEqual(10240);
  }

  await canvas.getByRole("button", { name: "插入办理节点" }).focus();
  await page.keyboard.press("Enter");
  await canvas.getByLabel("节点名称").fill("审批");
  await canvas.getByRole("button", { name: "流程节点 审批" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(canvas.getByLabel("节点横坐标")).toHaveValue("525");
  const node = canvas.getByRole("button", { name: "流程节点 审批" });
  await node.scrollIntoViewIfNeeded();
  const position = (await node.boundingBox())!;
  await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2);
  await page.mouse.down();
  await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2 + 24, { steps: 3 });
  await expect(canvas.getByLabel("节点纵坐标")).toHaveValue("500");
  await page.mouse.up();
  const dragY = Number(await canvas.getByLabel("节点纵坐标").inputValue());
  expect(dragY).toBeGreaterThan(500);
  expect(saveAttempts).toHaveLength(1);
  await canvas.getByLabel("业务状态（每行一个）").fill("待审批\n已审批");
  await canvas.getByLabel("提交后的状态").selectOption("待审批");
  await canvas.getByLabel("通过后的状态").selectOption("已审批");
  await canvas.getByLabel("数量的规则").selectOption("readonly");
  await canvas.getByLabel("审批人来源").selectOption("members");
  await canvas.getByLabel("多人办理方式").selectOption("all");
  await canvas.getByLabel("审批目标（每行一个，按顺序）").fill(approvalTargets[1]);
  await canvas.getByLabel("待分派责任人成员标识").fill(approvalTargets[0]);
  await page.getByLabel("台账名称").fill("采购申请新版");
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "已保存草稿版本 2" }),
  ).toBeVisible();
  const workflow = versions[0].definition.workflow!;
  const approval = workflow.nodes.find(({ label }) => label === "审批")!;
  expect(approval.id).toMatch(/^step_[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/);
  expect(workflow.states).toEqual(["待审批", "已审批"]);
  expect(approval).toMatchObject({ kind: "step", x: 525, y: dragY,
    transitions: { submit: "待审批", approve: "已审批" }, fieldRules: { quantity: "readonly" },
    approval: { source: "members", mode: "all", targets: [approvalTargets[1]], fallbackMember: approvalTargets[0] },
  });
  expect(workflow.edges).toEqual([{ from: "start", to: approval.id }, { from: approval.id, to: "end" }]);
  const compare = page.getByRole("button", { name: "比较版本 1", exact: true });
  expect(comparisonRequests).toEqual([]);
  await compare.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "版本比较" })).toContainText(
    "配置内容不同",
  );
  expect(comparisonRequests).toHaveLength(1);
  await expect(compare).toBeFocused();
  const comparison = page.getByRole("region", { name: "版本比较" });
  await expect(comparison.getByText("此版本未保存流程。", { exact: true })).toBeVisible();
  await comparison.getByText("查看流程图", { exact: true }).click();
  const readOnly = comparison.getByRole("region", { name: "流程设计" });
  await readOnly.getByRole("button", { name: "流程节点 审批" }).click();
  await page.keyboard.press("ArrowLeft");
  await expect(readOnly.getByLabel("节点横坐标")).toBeDisabled();
  await expect(readOnly.getByLabel("节点横坐标")).toHaveValue("525");
  await expect(readOnly.getByLabel("审批人来源")).toBeDisabled();
  await expect(readOnly.getByLabel("审批人来源")).toHaveValue("members");
  expect(saveAttempts).toHaveLength(2);
  await page.getByRole("button", { name: "恢复版本 1为新草稿" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "新草稿 3" }),
  ).toBeVisible();
  expect(versions[0].publishedVersion).toBeNull();
  expect(versions[0].definition.workflow).toBeUndefined();
  await expect(canvas.getByLabel("节点名称")).toHaveValue("登记");
  await expect(page.getByLabel("台账名称")).toHaveValue("采购申请");
  await page.getByRole("button", { name: "发布当前版本" }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "已发布版本 3" }),
  ).toBeVisible();
  await page.getByLabel("台账名称").fill("回退后继续编辑");
  const nativeLeaveDialogs: string[] = [];
  const nativeLeave = async (dialog: import("@playwright/test").Dialog) => {
    nativeLeaveDialogs.push(dialog.type());
    await dialog.dismiss();
  };
  page.on("dialog", nativeLeave);
  const leave = page.getByRole("alertdialog", { name: "离开当前页面？" });
  const stay = leave.getByRole("button", { name: "继续编辑" });
  const confirmLeave = leave.getByRole("button", { name: "确认离开" });
  const home = page.getByRole("link", { name: "MIGHT 工作台首页" });
  await home.focus();
  await page.keyboard.press("Enter");
  await expect(stay).toBeFocused();
  await expect(leave).toContainText("配置尚未保存");
  await page.keyboard.press("Escape");
  await expect(leave).toHaveCount(0);
  await expect(home).toBeFocused();
  await expect(page.getByLabel("台账名称")).toHaveValue("回退后继续编辑");

  const quick = page.getByRole("dialog", { name: "快捷导航" });
  await page.keyboard.press("Control+k");
  const quickTarget = quick.getByRole("link", { name: "生产安全", exact: true });
  await quickTarget.focus();
  await page.keyboard.press("Enter");
  await expect(stay).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirmLeave).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(stay).toBeFocused();
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(leave).toHaveCount(0);
  await expect(quick).toBeVisible();
  await expect(quickTarget).toBeFocused();
  const quickSearch = quick.getByRole("searchbox");
  await quickSearch.fill("生产安全");
  await expect(quick.getByRole("link")).toHaveCount(1);
  await quickSearch.press("Enter");
  await expect(stay).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(leave).toHaveCount(0);
  await expect(quickSearch).toBeFocused();
  await expect(page.getByLabel("台账名称")).toHaveValue("回退后继续编辑");
  await quickSearch.press("Enter");
  await expect(stay).toBeFocused();
  await confirmLeave.click();
  await expect(quick).toHaveCount(0);
  expect(nativeLeaveDialogs).toEqual([]);
  page.off("dialog", nativeLeave);
  await expect(page.locator(".ledger-row").first()).toBeVisible();
  directoryFailure = 503;
  const writesBeforeDenial = saveAttempts.length;
  await page.goBack();
  await expect(page.getByRole("heading", { name: "台账配置" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("无法读取台账配置");
  await expect(page.getByRole("textbox", { name: "台账名称" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存草稿" })).toHaveCount(0);
  directoryFailure = 403;
  await page.getByRole("button", { name: "重新载入台账列表" }).click();
  await expect(page.getByRole("alert")).toContainText("没有执行此配置操作的权限");
  await expect(page.getByRole("button", { name: /采购申请/ })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "台账名称" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存草稿" })).toHaveCount(0);
  directoryFailure = 0;
  await page.getByRole("button", { name: "重新载入台账列表" }).click();
  await expect(page.getByRole("textbox", { name: "台账名称" })).toHaveValue("回退后继续编辑");
  expect(saveAttempts).toHaveLength(writesBeforeDenial);

  loseNextSaveResponse = true;
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(page.getByRole("alert")).toContainText("操作未确认成功");
  await page.goForward();
  await expect(page.locator(".ledger-row").first()).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("textbox", { name: "台账名称" })).toHaveValue("回退后继续编辑");
  await expect(page.getByRole("button", { name: "新建台账" })).toBeDisabled();
  await page.getByRole("button", { name: "重试原操作" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已保存草稿版本 4" })).toBeVisible();
  expect(versions.map(({ version }) => version)).toEqual([4, 3, 2, 1]);

  const sourceBeforeCopy = structuredClone(versions);
  await page.getByRole("button", { name: "复制版本 1为新台账", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "台账 采购申请（purchase）的版本 1" })).toBeVisible();
  await expect(page.getByLabel("台账标识")).toHaveValue("");
  await expect(page.getByLabel("台账名称")).toHaveValue("采购申请副本");
  await expect(page.getByRole("region", { name: "版本历史" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "发布当前版本" })).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: "列表显示" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "允许查询" })).toBeChecked();
  await page.getByLabel("台账标识").fill("purchase_copy");
  await page.getByLabel("台账名称").fill("独立采购台账");
  await page.getByLabel("字段名称").fill("独立数量");
  loseNextSaveResponse = true;
  await page.getByRole("button", { name: "保存草稿" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("操作未确认成功");
  await expect(page.getByLabel("台账标识")).toBeDisabled();
  await page.getByRole("button", { name: "重试原操作" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已保存草稿版本 1" })).toBeVisible();
  expect(saveAttempts.at(-1)).toEqual({ key: "purchase_copy", expectedVersion: 0 });
  expect(histories.get("purchase_copy")).toHaveLength(1);
  expect(histories.get("purchase_copy")![0]).toMatchObject({
    key: "purchase_copy",
    version: 1,
    publishedVersion: null,
    definition: {
      name: "独立采购台账",
      fields: [{ key: "quantity", label: "独立数量", type: "number", required: false }],
      listFields: ["quantity"],
      queryFields: ["quantity"],
    },
  });
  expect(versions).toEqual(sourceBeforeCopy);
  await page.getByRole("navigation", { name: "已配置台账" })
    .getByRole("button", { name: "回退后继续编辑 最新 4 · 已发布 3" }).click();
  await expect(page.getByLabel("台账标识")).toHaveValue("purchase");
  await expect(page.getByLabel("字段名称")).toHaveValue("数量");
  await expect(page.getByRole("region", { name: "版本历史" }).getByRole("listitem")).toHaveCount(4);
  await page.getByRole("button", { name: "复制版本 1为新台账", exact: true }).click();
  await page.getByLabel("台账标识").fill("purchase_copy");
  const savesBeforeCollision = saveAttempts.length;
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(page.getByRole("alert")).toContainText("新台账标识已存在");
  await expect(page.getByLabel("台账名称")).toHaveValue("采购申请副本");
  expect(saveAttempts).toHaveLength(savesBeforeCollision);
  expect(versions).toEqual(sourceBeforeCopy);
  expect(histories.get("purchase_copy")).toHaveLength(1);
  for (const [theme, width] of [
    ["light", 1440],
    ["dark", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole("combobox", { name: "主题" }).selectOption(theme);
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(
      violations.map(
        (value) =>
          `${value.id}: ${value.nodes.map((node) => node.target).join(",")}`,
      ),
    ).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  }
  await test.step("独立调整列表与查询顺序，预览只读，保存后重新载入", async () => {
    const nativeDialogs: string[] = [];
    const nativeDialog = async (dialog: import("@playwright/test").Dialog) => {
      nativeDialogs.push(dialog.type());
      await dialog.dismiss();
    };
    page.on("dialog", nativeDialog);
    const create = page.getByRole("button", { name: "新建台账", exact: true });
    const confirmation = page.getByRole("alertdialog", { name: "放弃未保存的修改？" });
    const keepEditing = confirmation.getByRole("button", { name: "继续编辑" });
    const discard = confirmation.getByRole("button", { name: "放弃并切换" });
    const savesBeforeSwitch = saveAttempts.length;
    for (const [theme, width] of [["light", 1440], ["dark", 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.getByRole("combobox", { name: "主题" }).selectOption(theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await create.focus();
      await page.keyboard.press("Enter");
      await expect(keepEditing).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(discard).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(keepEditing).toBeFocused();
      const { violations } = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      expect(violations.map(({ id }) => id)).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(confirmation).toBeHidden();
      await expect(create).toBeFocused();
      await expect(page.getByLabel("台账名称")).toHaveValue("采购申请副本");
    }
    await create.click();
    await discard.click();
    await expect(confirmation).toBeHidden();
    await expect(page.getByLabel("台账名称")).toHaveValue("");
    expect(nativeDialogs).toEqual([]);
    expect(saveAttempts).toHaveLength(savesBeforeSwitch);
    page.off("dialog", nativeDialog);
    await page.getByLabel("台账标识").fill("ordered_purchase");
    await page.getByLabel("台账名称").fill("排序采购验收");
    for (const [key, label, type] of [
      ["quantity", "数量", "number"],
      ["due", "到期日期", "date"],
      ["approved", "已确认", "boolean"],
    ]) {
      await page.getByRole("button", { name: "添加字段" }).click();
      const field = page.locator(".config-field").last();
      await field.getByLabel("字段标识").fill(key);
      await field.getByLabel("字段名称").fill(label);
      await field.getByLabel("字段类型").selectOption(type);
      await field.getByRole("checkbox", { name: "列表显示" }).click();
      await field.getByRole("checkbox", { name: "允许查询" }).click();
    }
    const moveQuantityDown = page.getByRole("button", { name: "下移列表字段 数量（quantity）", exact: true });
    const moveQuantityUp = page.getByRole("button", { name: "上移列表字段 数量（quantity）", exact: true });
    const columns = page.getByRole("table", { name: "列表预览" }).getByRole("columnheader");
    await moveQuantityDown.focus();
    await page.keyboard.press("Enter");
    await expect(columns).toHaveText(["到期日期", "数量", "已确认"]);
    await expect(moveQuantityDown).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(columns).toHaveText(["到期日期", "已确认", "数量"]);
    await expect(moveQuantityDown).toBeFocused();
    await expect(moveQuantityDown).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(columns).toHaveText(["到期日期", "已确认", "数量"]);
    await expect(moveQuantityDown).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(moveQuantityUp).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(moveQuantityUp).toBeFocused();
    await page.getByRole("button", { name: "上移查询字段 已确认（approved）", exact: true }).focus();
    await page.keyboard.press("Enter");
    const assertPreview = async () => {
      await expect(page.getByRole("table", { name: "列表预览" }).getByRole("columnheader"))
        .toHaveText(["到期日期", "数量", "已确认"]);
      const query = page.getByRole("group", { name: "查询条件预览" });
      expect(await query.locator("input, select").evaluateAll((controls) =>
        controls.map((control) => control.getAttribute("type") ?? control.tagName.toLowerCase()),
      )).toEqual(["number", "select", "date"]);
      await expect(query.getByLabel("数量（查询预览）")).toHaveAttribute("type", "number");
      await expect(query.getByLabel("到期日期（查询预览）")).toHaveAttribute("type", "date");
      await expect(query.getByLabel("已确认（查询预览）")).toBeDisabled();
    };
    await assertPreview();
    // Coincident positions remain reachable using the node selector; the selected
    // button is raised on the canvas so pointer users can immediately reposition it.
    const picker = canvas.getByLabel("选中流程节点");
    const x = canvas.getByLabel("节点横坐标");
    await picker.selectOption("end");
    await x.fill("180");
    await canvas.getByRole("button", { name: "插入办理节点" }).click();
    await expect(x).toHaveValue("180");
    await canvas.getByRole("button", { name: "流程节点 办理" }).click();
    await x.fill("500");
    await picker.selectOption("end");
    await canvas.getByRole("button", { name: "流程节点 完成" }).click();
    await x.fill("820");
    await expect(canvas.getByLabel("办理路径")).toHaveText("登记 → 办理 → 完成");
    await canvas.getByRole("button", { name: "流程节点 办理" }).click();
    await canvas.getByLabel("审批人来源").selectOption("members");
    const targets = canvas.getByLabel("审批目标（每行一个，按顺序）");
    const pasted = approvalTargets.join("\n") + "\n \t\n";
    await targets.fill(pasted);
    await expect(targets).toHaveValue(pasted);
    expect(histories.has("ordered_purchase")).toBe(false);
    await page.getByRole("button", { name: "保存草稿" }).click();
    await expect(page.getByRole("status").filter({ hasText: "已保存草稿版本 1" })).toBeVisible();
    expect(histories.get("ordered_purchase")![0].definition.listFields).toEqual(["due", "quantity", "approved"]);
    expect(histories.get("ordered_purchase")![0].definition.queryFields).toEqual(["quantity", "approved", "due"]);
    await page.reload();
    await page.getByRole("navigation", { name: "已配置台账" })
      .getByRole("button").filter({ hasText: "排序采购验收" }).click();
    await assertPreview();
    expect(histories.get("ordered_purchase")![0].publishedVersion).toBeNull();
    const savedPath = structuredClone(histories.get("ordered_purchase")![0].definition.workflow);
    expect(savedPath?.nodes.map(({ x }) => x)).toEqual([180, 500, 820]);
    expect(savedPath?.edges).toHaveLength(2);
    expect(savedPath?.nodes.find(({ kind }) => kind === "step")?.approval?.targets).toEqual(approvalTargets);
    await page.getByRole("button", { name: "发布当前版本" }).click();
    await expect(page.getByRole("status").filter({ hasText: "已发布版本 1" })).toBeVisible();
    await page.reload();
    await page.getByRole("navigation", { name: "已配置台账" })
      .getByRole("button").filter({ hasText: "排序采购验收" }).click();
    await assertPreview();
    await expect(canvas.getByLabel("办理路径")).toHaveText("登记 → 办理 → 完成");
    await canvas.getByRole("button", { name: "流程节点 办理" }).click();
    await expect(canvas.getByLabel("节点横坐标")).toHaveValue("500");
    expect(histories.get("ordered_purchase")![0].definition.workflow).toEqual(savedPath);
    expect(histories.get("ordered_purchase")![0]).toMatchObject({
      publishedVersion: 1,
      definition: {
        listFields: ["due", "quantity", "approved"],
        queryFields: ["quantity", "approved", "due"],
      },
    });
  });
  await test.step("有图草稿的坐标与路径可重载、恢复并显式发布", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const key = "graph_history";
    const name = "图版本验收";
    const history = () => histories.get(key)!;
    const publish = page.getByRole("button", { name: "发布当前版本" });
    const status = (text: string) => page.getByRole("status").filter({ hasText: text });
    const nodeButton = (label: string) => canvas.getByRole("button", { name: `流程节点 ${label}`, exact: true });
    const x = canvas.getByLabel("节点横坐标");
    const y = canvas.getByLabel("节点纵坐标");
    const nav = (latest: number, published: number) => page.getByRole("navigation", { name: "已配置台账" })
      .getByRole("button", { name: `${name} 最新 ${latest} · 已发布 ${published}`, exact: true });
    const reopen = async (latest: number, published: number) => {
      await page.reload();
      await nav(latest, published).click();
    };
    type Workflow = NonNullable<Definition["workflow"]>;
    const assertGraph = async (label: string, workflow: Workflow) => {
      await nodeButton(label).click();
      const [start, step, end] = workflow.nodes;
      await expect(x).toHaveValue(String(step.x));
      await expect(y).toHaveValue(String(step.y));
      await expect(canvas.getByLabel("办理路径")).toHaveText(`${start.label} → ${label} → ${end.label}`);
      const lines = canvas.locator("svg line");
      await expect(lines).toHaveCount(2);
      for (const [i, from, to] of [[0, start, step], [1, step, end]] as const) {
        await expect(lines.nth(i)).toHaveAttribute("x1", String(from.x));
        await expect(lines.nth(i)).toHaveAttribute("y1", String(from.y));
        await expect(lines.nth(i)).toHaveAttribute("x2", String(to.x));
        await expect(lines.nth(i)).toHaveAttribute("y2", String(to.y));
      }
    };

    await page.getByRole("button", { name: "新建台账", exact: true }).click();
    await page.getByLabel("台账标识").fill(key);
    await page.getByLabel("台账名称").fill(name);
    await page.getByRole("button", { name: "添加字段" }).click();
    await page.getByLabel("字段标识").fill("quantity");
    await page.getByLabel("字段名称").fill("数量");
    await canvas.getByRole("button", { name: "插入办理节点" }).click();
    await canvas.getByLabel("节点名称").fill("合成领料核对");
    await x.fill("421");
    await y.fill("367");
    await page.getByRole("button", { name: "保存草稿" }).click();
    await expect(status("已保存草稿版本 1")).toBeVisible();
    const v1 = structuredClone(history()[0].definition.workflow!);
    const [start, step, end] = v1.nodes;
    expect(step).toMatchObject({ kind: "step", label: "合成领料核对", x: 421, y: 367 });
    expect(v1.edges).toEqual([{ from: start.id, to: step.id }, { from: step.id, to: end.id }]);
    await publish.click();
    await expect(status("已发布版本 1")).toBeVisible();

    await nodeButton(step.label).click();
    await canvas.getByLabel("节点名称").fill("合成复核");
    const changed = nodeButton("合成复核");
    await changed.scrollIntoViewIfNeeded();
    const { x: left, y: top, width, height } = (await changed.boundingBox())!;
    const px = left + width / 2, py = top + height / 2;
    await page.mouse.move(px, py);
    await page.mouse.down();
    await page.mouse.move(px + 30, py + 24, { steps: 3 });
    await page.mouse.up();
    const dragged = { x: Number(await x.inputValue()), y: Number(await y.inputValue()) };
    expect(dragged.x).toBeGreaterThan(421);
    expect(dragged.y).toBeGreaterThan(367);
    const v2 = { ...v1, nodes: [start, { ...step, ...dragged, label: "合成复核" }, end] };
    await page.getByRole("button", { name: "保存草稿" }).click();
    await expect(status("已保存草稿版本 2")).toBeVisible();
    expect(history()[0].definition.workflow).toEqual(v2);
    await reopen(2, 1);
    await assertGraph("合成复核", v2);

    await page.getByRole("button", { name: "恢复版本 1为新草稿", exact: true }).click();
    await expect(status("新草稿 3")).toBeVisible();
    expect(history()[0]).toMatchObject({ version: 3, sourceVersion: 1, publishedVersion: 1 });
    expect(history()[0].definition.workflow).toEqual(v1);
    await reopen(3, 1);
    await assertGraph(step.label, v1);
    await expect(nodeButton("合成复核")).toHaveCount(0);

    await publish.click();
    await expect(status("已发布版本 3")).toBeVisible();
    await reopen(3, 3);
    await assertGraph(step.label, v1);
    expect(history().map(({ version, publishedVersion, definition }) =>
      [version, publishedVersion, definition.workflow],
    )).toEqual([[3, 3, v1], [2, 3, v2], [1, 3, v1]]);
  });
});
