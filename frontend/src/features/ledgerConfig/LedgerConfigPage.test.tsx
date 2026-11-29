import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteLeaveProvider, RouteLink } from "../../routing/router";
import { ApiError } from "../../api/httpClient";
import { LedgerConfigPage } from "./LedgerConfigPage";
import {
  createHttpLedgerConfig,
  type ConfigurationSnapshot,
  type LedgerConfigAdapter,
} from "./model";

const first: ConfigurationSnapshot = {
  key: "purchase",
  version: 1,
  publishedVersion: null,
  savedAt: "2026-11-20T00:00:00Z",
  savedBy: "author-1",
  sourceVersion: null,
  definition: {
    name: "采购申请",
    fields: [
      { key: "quantity", label: "数量", type: "number", required: true },
    ],
    listFields: ["quantity"],
    queryFields: [],
  },
};
function adapter(): LedgerConfigAdapter {
  return {
    list: vi.fn().mockResolvedValue([{ ...first, latestVersion: 1 }]),
    versions: vi.fn().mockResolvedValue([first]),
    save: vi.fn().mockResolvedValue({ ...first, version: 2 }),
    restore: vi
      .fn()
      .mockResolvedValue({ ...first, version: 2, sourceVersion: 1 }),
    publish: vi.fn().mockResolvedValue({ ...first, publishedVersion: 1 }),
  };
}
beforeEach(() => {
  // jsdom lacks the native top-layer methods; browser CI verifies actual modality and focus.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute("open"); } },
  });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  vi.restoreAllMocks();
});

describe("LedgerConfigPage", () => {
  it("guards workflow-only changes and resets local selection when reloading the same version", async () => {
    const api = adapter();
    render(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />);
    const entry = await screen.findByRole("button", { name: /采购申请/ });
    fireEvent.click(entry);
    await waitFor(() => expect(screen.getByLabelText("台账名称")).toHaveValue("采购申请"));
    const editor = within(await screen.findByRole("region", { name: "流程设计" }));
    await waitFor(() => expect(editor.getByRole("button", { name: "插入办理节点" })).not.toBeDisabled());
    fireEvent.click(editor.getByRole("button", { name: "插入办理节点" }));
    expect(editor.getByLabelText("节点名称")).toHaveValue("办理");
    fireEvent.click(entry);
    const confirmation = () => screen.queryByRole("alertdialog", { name: "放弃未保存的修改？" });
    const cancel = await screen.findByRole("button", { name: "继续编辑" });
    fireEvent.click(cancel);
    await waitFor(() => expect(confirmation()).not.toBeInTheDocument());
    expect(editor.getByLabelText("节点名称")).toHaveValue("办理");
    expect(api.versions).toHaveBeenCalledTimes(1);
    expect(api.save).not.toHaveBeenCalled();
    fireEvent.click(entry);
    const discard = await screen.findByRole("button", { name: "放弃并切换" });
    fireEvent.click(discard);
    await waitFor(() => expect(confirmation()).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByLabelText("节点名称")).toHaveValue("登记"));
    expect(api.versions).toHaveBeenCalledTimes(2);
    expect(api.save).not.toHaveBeenCalled();
  });

  it("copies a saved historical version into an independent first draft", async () => {
    const api = adapter();
    const historical = {
      ...first,
      definition: {
        ...first.definition,
        workflow: {
          nodes: [
            { id: "start", kind: "start", label: "登记", x: 0, y: 0 },
            { id: "end", kind: "end", label: "完成", x: 1000, y: 1000 },
          ],
          edges: [{ from: "start", to: "end" }],
        },
      },
    } satisfies ConfigurationSnapshot;
    const second = {
      ...first,
      version: 2,
      publishedVersion: 2,
      definition: { ...first.definition, name: "新版采购" },
    };
    vi.mocked(api.versions).mockResolvedValue([second, historical]);
    vi.mocked(api.save).mockImplementation(async (key, definition) => ({
      ...first,
      key,
      definition,
    }));
    render(
      <LedgerConfigPage
        adapter={api}
        canManage
        canPublish
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.change(await screen.findByLabelText("台账名称"), {
      target: { value: "未保存的更改" },
    });
    fireEvent.click(screen.getByRole("button", { name: "复制版本 1为新台账" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "放弃未保存的修改？" })).getByRole("button", { name: "放弃并切换" }));
    expect(
      screen.getByText(/已从台账 采购申请（purchase）的版本 1/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("台账标识")).toHaveValue("");
    expect(screen.getByLabelText("台账名称")).toHaveValue("采购申请副本");
    expect(
      screen.queryByRole("region", { name: "版本历史" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发布当前版本" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.change(screen.getByLabelText("台账标识"), {
      target: { value: "purchase_copy" },
    });
    fireEvent.change(screen.getByLabelText("字段名称"), {
      target: { value: "复制数量" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByText("已保存草稿版本 1。");
    expect(api.save).toHaveBeenCalledWith(
      "purchase_copy",
      {
        ...historical.definition,
        name: "采购申请副本",
        fields: [{ ...first.definition.fields[0], label: "复制数量" }],
      },
      0,
      expect.any(String),
    );
    expect(first.definition.fields[0]?.label).toBe("数量");
    expect(api.publish).not.toHaveBeenCalled();
    expect(screen.queryByText(/已从台账/)).not.toBeInTheDocument();
  });
  it("retries a copy whose result is unknown without changing destination or request ID", async () => {
    const a = adapter();
    vi.mocked(a.save)
      .mockRejectedValueOnce(new ApiError(0, "NETWORK", null, true))
      .mockResolvedValueOnce({
        ...first, key: "purchase_copy", version: 1, publishedVersion: null,
      });
    render(<LedgerConfigPage adapter={a} canManage canPublish onUnauthenticated={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.click(await screen.findByRole("button", { name: "复制版本 1为新台账" }));
    const key = screen.getByLabelText("台账标识");
    fireEvent.change(key, { target: { value: "purchase_copy" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByText(/操作未确认成功/);
    expect(key).toBeDisabled();
    expect(key).toHaveValue("purchase_copy");
    fireEvent.click(screen.getByRole("button", { name: "重试原操作" }));
    await waitFor(() => expect(a.save).toHaveBeenCalledTimes(2));
    expect(vi.mocked(a.save).mock.calls[0]).toEqual(vi.mocked(a.save).mock.calls[1]);
    expect(a.publish).not.toHaveBeenCalled();
  });
  it("keeps a dirty source when copying is cancelled and rejects its existing key", async () => {
    const api = adapter();
    vi.mocked(api.list).mockResolvedValue([
      { ...first, latestVersion: 1 },
      {
        ...first,
        key: "existing",
        definition: { ...first.definition, name: "已有台账" },
        latestVersion: 1,
      },
    ]);
    render(
      <LedgerConfigPage
        adapter={api}
        canManage
        canPublish={false}
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.change(await screen.findByLabelText("台账名称"), {
      target: { value: "待保存" },
    });
    const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const copy = screen.getByRole("button", { name: "复制版本 1为新台账" });
    fireEvent.click(copy);
    const dialog = await screen.findByRole("alertdialog", { name: "放弃未保存的修改？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    expect(screen.getByLabelText("台账名称")).toHaveValue("待保存");
    expect(screen.getByLabelText("台账标识")).toHaveValue("purchase");
    expect(api.save).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
    fireEvent.click(copy);
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "放弃未保存的修改？" })).getByRole("button", { name: "放弃并切换" }));
    fireEvent.change(screen.getByLabelText("台账标识"), {
      target: { value: "purchase" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "新台账必须使用与来源不同的标识。",
    );
    fireEvent.change(screen.getByLabelText("台账标识"), {
      target: { value: "existing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "新台账标识已存在，请使用其他标识。",
    );
    expect(api.save).not.toHaveBeenCalled();
  });
  it("preserves the copied input and request identifier after unknown results and key collisions", async () => {
    const api = adapter();
    vi.mocked(api.save)
      .mockRejectedValueOnce(new ApiError(0, "NETWORK", null, true))
      .mockRejectedValueOnce(new ApiError(409, "VERSION_CONFLICT", null, false))
      .mockResolvedValueOnce({ ...first, key: "purchase_retry" });
    render(
      <LedgerConfigPage
        adapter={api}
        canManage
        canPublish={false}
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.click(await screen.findByRole("button", { name: "复制版本 1为新台账" }));
    fireEvent.change(screen.getByLabelText("台账标识"), {
      target: { value: "purchase_copy" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByText(/操作未确认成功/);
    fireEvent.click(screen.getByRole("button", { name: "重试原操作" }));
    await screen.findByText(/新台账标识已被使用/);
    expect(screen.getByLabelText("台账标识")).toHaveValue("purchase_copy");
    expect(screen.getByLabelText("台账名称")).toHaveValue("采购申请副本");
    expect(vi.mocked(api.save).mock.calls[0]?.[3]).toBe(
      vi.mocked(api.save).mock.calls[1]?.[3],
    );
    fireEvent.change(screen.getByLabelText("台账标识"), {
      target: { value: "purchase_retry" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(3));
    expect(vi.mocked(api.save).mock.calls[2]?.[3]).not.toBe(
      vi.mocked(api.save).mock.calls[1]?.[3],
    );
  });
  it("rechecks the directory on return and hides revoked names while keeping the local draft for an authorized retry", async () => {
    const api = adapter();
    const load = vi.mocked(api.list);
    let deny!: (reason: unknown) => void;
    load.mockReset()
      .mockResolvedValueOnce([{ ...first, latestVersion: 1 }])
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { deny = reject; }))
      .mockResolvedValueOnce([{ ...first, latestVersion: 1 }]);
    const props = { adapter: api, canManage: true, canPublish: true, onUnauthenticated: vi.fn() };
    const view = render(<LedgerConfigPage {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.change(await screen.findByDisplayValue("采购申请"), { target: { value: "仍待保存的输入" } });
    view.rerender(<LedgerConfigPage {...props} active={false} />);
    expect(load).toHaveBeenCalledTimes(1);
    view.rerender(<LedgerConfigPage {...props} />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /采购申请/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("台账名称")).not.toBeInTheDocument();
    deny(new ApiError(403, "FORBIDDEN", null, false));
    expect(await screen.findByRole("alert")).toHaveTextContent("没有执行此配置操作的权限");
    expect(screen.queryByRole("button", { name: /采购申请/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("台账名称")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存草稿" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新载入台账列表" }));
    await screen.findByRole("button", { name: /采购申请/ });
    expect(screen.getByLabelText("台账名称")).toHaveValue("仍待保存的输入");
    expect(load).toHaveBeenCalledTimes(3);
    expect(api.save).not.toHaveBeenCalled();
  });

  it("starts no inactive request and aborts a pending list on identity change; 401 uses the current session callback", async () => {
    const api = adapter();
    let failOld!: (reason: unknown) => void;
    const load = vi.mocked(api.list).mockImplementation(() => new Promise((_resolve, reject) => { failOld = reject; }));
    const oldLogin = vi.fn();
    const view = render(<LedgerConfigPage adapter={api} active={false} canManage canPublish onUnauthenticated={oldLogin} />);
    expect(load).not.toHaveBeenCalled();
    view.rerender(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={oldLogin} />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const firstSignal = load.mock.calls[0]?.[0];
    expect(firstSignal?.aborted).toBe(false);
    view.rerender(<LedgerConfigPage adapter={api} active={false} canManage canPublish onUnauthenticated={oldLogin} />);
    await waitFor(() => expect(firstSignal?.aborted).toBe(true));
    view.rerender(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={oldLogin} />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    const signal = load.mock.calls[1]?.[0];
    expect(signal?.aborted).toBe(false);
    const next = adapter();
    vi.mocked(next.list).mockRejectedValueOnce(new ApiError(401, "UNAUTHENTICATED", null, false));
    const nextLogin = vi.fn();
    view.rerender(<LedgerConfigPage adapter={next} canManage canPublish onUnauthenticated={nextLogin} />);
    await waitFor(() => expect(nextLogin).toHaveBeenCalledTimes(1));
    expect(signal?.aborted).toBe(true);
    await act(async () => { failOld(new ApiError(401, "UNAUTHENTICATED", null, false)); });
    expect(nextLogin).toHaveBeenCalledTimes(1);
    expect(oldLogin).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /采购申请/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("台账名称")).not.toBeInTheDocument();
  });

  it("discards a loaded draft when the newly authorized directory omits its key", async () => {
    const api = adapter();
    const load = vi.mocked(api.list).mockResolvedValueOnce([{ ...first, latestVersion: 1 }]).mockResolvedValueOnce([]);
    const props = { adapter: api, canManage: true, canPublish: true, onUnauthenticated: vi.fn() };
    const view = render(<LedgerConfigPage {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.change(await screen.findByDisplayValue("采购申请"), { target: { value: "必须清除的旧草稿" } });
    view.rerender(<LedgerConfigPage {...props} active={false} />);
    view.rerender(<LedgerConfigPage {...props} />);
    await screen.findByText("暂无台账配置。");
    expect(screen.getByLabelText("台账名称")).toHaveValue("");
    expect(screen.getByRole("button", { name: "保存草稿" })).toHaveAttribute("aria-disabled", "true");
    expect(load).toHaveBeenCalledTimes(2);
    expect(api.save).not.toHaveBeenCalled();
  });

  it("retries a failed list load without creating a draft version", async () => {
    const api = adapter();
    vi.mocked(api.list).mockRejectedValueOnce(
      new ApiError(503, "DEPENDENCY_UNAVAILABLE", null, true),
    );
    render(
      <LedgerConfigPage
        adapter={api}
        canManage
        canPublish={false}
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "重新载入台账列表" }),
    );
    expect(
      await screen.findByRole("button", { name: /采购申请/ }),
    ).toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.save).not.toHaveBeenCalled();
  });
  it("compares history and restores a new draft before an explicit publish", async () => {
    const api = adapter();
    render(
      <LedgerConfigPage
        adapter={api}
        canManage
        canPublish
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    const compare = await screen.findByRole("button", { name: "比较版本 1" });
    expect(screen.queryByRole("region", { name: "版本比较" })).not.toBeInTheDocument();
    const emptyStatuses = screen.getAllByRole("status").filter((node) => !node.hasChildNodes());
    compare.focus();
    fireEvent.click(compare);
    const comparisonStatus = screen.getByText("正在加载版本比较…");
    expect(comparisonStatus).toHaveAttribute("role", "status");
    expect(emptyStatuses).toContain(comparisonStatus);
    expect(await screen.findByText("配置内容相同。")).toBeInTheDocument();
    expect(comparisonStatus).toBeEmptyDOMElement();
    expect(compare).toHaveFocus();
    fireEvent.change(screen.getByLabelText("台账名称"), { target: { value: "未保存" } });
    const restore = screen.getByRole("button", { name: "恢复版本 1为新草稿" });
    fireEvent.click(restore);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "继续编辑" }));
    expect(screen.getByLabelText("台账名称")).toHaveValue("未保存");
    expect(api.restore).not.toHaveBeenCalled();
    fireEvent.click(restore);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "放弃并恢复" }));
    expect(
      await screen.findByText(/已从版本 1 创建新草稿 2/),
    ).toBeInTheDocument();
    expect(api.restore).toHaveBeenCalledWith(
      "purchase",
      1,
      1,
      expect.any(String),
    );
    expect(api.publish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发布当前版本" }));
    await waitFor(() =>
      expect(api.publish).toHaveBeenCalledWith("purchase", 2, null),
    );
  });
  it("retains unsaved input on conflicts and reuses request IDs after unknown save results", async () => {
    const api = adapter();
    vi.mocked(api.save)
      .mockRejectedValueOnce(new ApiError(0, "NETWORK", null, true))
      .mockRejectedValueOnce(
        new ApiError(409, "VERSION_CONFLICT", null, false),
      );
    render(
      <LedgerConfigPage
        adapter={api}
        canManage
        canPublish={false}
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.change(await screen.findByLabelText("台账名称"), {
      target: { value: "采购申请新版" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByText(/操作未确认成功/);
    fireEvent.click(screen.getByRole("button", { name: "重试原操作" }));
    await screen.findByText(/配置已被其他人更新/);
    expect(screen.getByLabelText("台账名称")).toHaveValue("采购申请新版");
    expect(vi.mocked(api.save).mock.calls[0]?.[3]).toBe(
      vi.mocked(api.save).mock.calls[1]?.[3],
    );
  });
  it("warns before discarding dirty configuration and confirms route navigation", async () => {
    const api = adapter();
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <RouteLeaveProvider>
        <RouteLink to="/safety/findings">隐患台账</RouteLink>
        <LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />
      </RouteLeaveProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.change(await screen.findByLabelText("台账名称"), {
      target: { value: "采购申请新版" },
    });
    const departure = new Event("beforeunload", { cancelable: true });
    expect(window.dispatchEvent(departure)).toBe(false);
    fireEvent.click(screen.getByRole("link", { name: "隐患台账" }));
    const leave = await screen.findByRole("alertdialog", { name: "离开当前页面？" });
    expect(leave).toHaveTextContent("配置尚未保存");
    fireEvent.click(within(leave).getByRole("button", { name: "继续编辑" }));
    const select = screen.getByRole("button", { name: /采购申请/ });
    fireEvent.click(select);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "继续编辑" }));
    expect(api.versions).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "新建台账" }));
    const discard = await screen.findByRole("alertdialog");
    expect(ask).not.toHaveBeenCalled();
    expect(screen.getByLabelText("台账名称")).toHaveValue("采购申请新版");
    fireEvent.click(within(discard).getByRole("button", { name: "放弃并切换" }));
    expect(screen.getByLabelText("台账名称")).toHaveValue("");
    expect(api.save).not.toHaveBeenCalled();
  });

  it.each(["save", "restore", "publish"] as const)(
    "keeps the original %s request until confirmed and doesn't replace it via a different action",
    async (action) => {
      const api = adapter();
      const call = vi.mocked(api[action]);
      call.mockRejectedValueOnce(new ApiError(0, "NETWORK", null, true));
      render(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
      await screen.findByRole("button", { name: "比较版本 1" });
      const actionLabel = {
        save: "保存草稿",
        restore: "恢复版本 1为新草稿",
        publish: "发布当前版本",
      }[action];
      if (action === "save")
        fireEvent.change(screen.getByLabelText("台账名称"), {
          target: { value: "采购申请新版" },
        });
      fireEvent.click(screen.getByRole("button", { name: actionLabel }));
      expect(await screen.findByText(/操作未确认成功/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "新建台账" })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByLabelText("台账名称")).toBeDisabled();
      expect(screen.getByRole("button", { name: /采购申请.*最新/ })).toBeDisabled();
      expect(call).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "重试原操作" }));
      await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
      expect(call.mock.calls[1]).toEqual(call.mock.calls[0]);
      await waitFor(() => expect(screen.getByRole("button", { name: "新建台账" })).not.toHaveAttribute("aria-disabled", "true"));
    },
  );

  it.each([200, 401, 403])("ignores a retired version read with status %s after reactivation", async (status) => {
    const api = adapter();
    const expired = vi.fn();
    let acceptLate!: (value: ConfigurationSnapshot[]) => void;
    let rejectLate!: (reason: ApiError) => void;
    const late = new Promise<ConfigurationSnapshot[]>((resolve, reject) => {
      acceptLate = resolve;
      rejectLate = reject;
    });
    let acceptCurrent!: (value: ConfigurationSnapshot[]) => void;
    const current = new Promise<ConfigurationSnapshot[]>(resolve => { acceptCurrent = resolve; });
    const versions = vi.mocked(api.versions);
    versions.mockReturnValueOnce(late).mockReturnValueOnce(current);
    const page = (active: boolean) => <LedgerConfigPage adapter={api} active={active} canManage canPublish onUnauthenticated={expired} />;
    const { rerender } = render(page(true));
    const directoryItem = () => screen.getByRole("button", { name: /采购申请/ });

    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    const retiredSignal = versions.mock.calls[0][1];
    expect(retiredSignal?.aborted).toBe(false);
    expect(directoryItem()).toBeDisabled();

    rerender(page(false));
    expect(retiredSignal?.aborted).toBe(true);
    rerender(page(true));
    await waitFor(() => expect(directoryItem()).toBeEnabled());

    fireEvent.click(directoryItem());
    expect(versions).toHaveBeenCalledTimes(2);
    const currentSignal = versions.mock.calls[1][1];
    expect(currentSignal?.aborted).toBe(false);
    await act(async () => {
      if (status === 200) acceptLate([{ ...first, definition: { ...first.definition, name: "过期版本" } }]);
      else rejectLate(new ApiError(status, "FIXTURE", null, false));
    });
    expect(expired).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "台账名称" })).not.toHaveValue("过期版本");
    expect(directoryItem()).toBeDisabled();
    await act(async () => acceptCurrent([{ ...first, definition: { ...first.definition, name: "本次版本" } }]));
    expect(screen.getByRole("textbox", { name: "台账名称" })).toHaveValue("本次版本");
    expect(directoryItem()).toBeEnabled();
  });

  it("keeps a pending save busy through inactive visits and retries the identical request", async () => {
    const api = adapter();
    let rejectSave!: (reason: ApiError) => void;
    const original = new Promise<ConfigurationSnapshot>((_, reject) => { rejectSave = reject; });
    const save = vi.mocked(api.save).mockReturnValueOnce(original);
    const expired = vi.fn();
    const page = (active: boolean) => <LedgerConfigPage adapter={api} active={active} canManage canPublish onUnauthenticated={expired} />;
    const { rerender } = render(page(true));
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    await screen.findByRole("button", { name: "比较版本 1" });
    fireEvent.change(screen.getByRole("textbox", { name: "台账名称" }), { target: { value: "保留的变更" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(save).toHaveBeenCalledTimes(1);

    rerender(page(false));
    rerender(page(true));
    const directoryItem = await screen.findByRole("button", { name: /采购申请/ });
    expect(directoryItem).toBeDisabled();
    await act(async () => rejectSave(new ApiError(0, "NETWORK", null, true)));
    fireEvent.click(await screen.findByRole("button", { name: "重试原操作" }));
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  });

  it.each(["delayed", "already returned", "inactive", "post-write omission"] as const)(
    "revalidates a saved new key after a %s pre-save directory read",
    async timing => {
      const api = adapter();
      const summary = { ...first, latestVersion: 1 };
      const created = { ...first, key: "new_ledger", definition: { ...first.definition, name: "新录入台账" } };
      let resolveSave!: (saved: ConfigurationSnapshot) => void;
      let resolvePreSaveList!: (items: typeof summary[]) => void;
      const save = vi.mocked(api.save).mockReturnValueOnce(new Promise(resolve => { resolveSave = resolve; }));
      const list = vi.mocked(api.list).mockResolvedValueOnce([summary]);
      if (timing !== "inactive") list.mockReturnValueOnce(new Promise(resolve => { resolvePreSaveList = resolve; }));
      list.mockResolvedValueOnce(timing === "post-write omission" ? [summary] : [summary, { ...created, latestVersion: 1 }]);
      const page = (active: boolean) => <LedgerConfigPage adapter={api} active={active} canManage canPublish onUnauthenticated={() => {}} />;
      const { rerender } = render(page(true));
      await screen.findByRole("button", { name: /采购申请/ });
      fireEvent.change(screen.getByRole("textbox", { name: "台账标识" }), { target: { value: created.key } });
      fireEvent.change(screen.getByRole("textbox", { name: "台账名称" }), { target: { value: created.definition.name } });
      fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
      expect(save).toHaveBeenCalledTimes(1);

      rerender(page(false));
      if (timing !== "inactive") {
        rerender(page(true));
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        if (timing === "already returned") await act(async () => resolvePreSaveList([summary]));
      }
      await act(async () => resolveSave(created));
      if (timing === "inactive") {
        expect(list).toHaveBeenCalledTimes(1);
        rerender(page(true));
      }
      if (timing === "delayed" || timing === "post-write omission") {
        await act(async () => resolvePreSaveList([summary]));
      }

      if (timing === "post-write omission") {
        await waitFor(() => expect(screen.getByRole("textbox", { name: "台账名称" })).toHaveValue(""));
        expect(screen.queryByRole("button", { name: /新录入台账/ })).not.toBeInTheDocument();
        expect(screen.queryByText("已保存草稿版本 1。")).not.toBeInTheDocument();
      } else {
        expect(await screen.findByText("已保存草稿版本 1。")).toBeInTheDocument();
        expect(screen.getByRole("textbox", { name: "台账名称" })).toHaveValue("新录入台账");
        expect(screen.getByRole("button", { name: /新录入台账/ })).toHaveAttribute("aria-current", "true");
      }
      expect(list).toHaveBeenCalledTimes(timing === "inactive" ? 2 : 3);
    },
  );

  it("reads back a lost publish response when a newer draft conflicts with an exact retry", async () => {
    const api = adapter();
    const newer = {
      ...first,
      version: 2,
      publishedVersion: 1,
      definition: { ...first.definition, name: "后来保存的草稿" },
    };
    vi.mocked(api.versions).mockResolvedValueOnce([first]).mockResolvedValueOnce([newer, { ...first, publishedVersion: 1 }]);
    vi.mocked(api.publish)
      .mockRejectedValueOnce(new ApiError(0, "NETWORK", null, true))
      .mockRejectedValueOnce(new ApiError(409, "VERSION_CONFLICT", null, false));
    render(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    await screen.findByRole("button", { name: "比较版本 1" });
    fireEvent.click(screen.getByRole("button", { name: "发布当前版本" }));
    await screen.findByText(/操作未确认成功/);
    fireEvent.click(screen.getByRole("button", { name: "重试原操作" }));
    expect(await screen.findByText("版本 1 已发布；已载入最新草稿版本 2。")).toBeInTheDocument();
    expect(screen.getByLabelText("台账名称")).toHaveValue("后来保存的草稿");
    expect(api.publish).toHaveBeenNthCalledWith(1, "purchase", 1, null);
    expect(api.publish).toHaveBeenNthCalledWith(2, "purchase", 1, null);
    expect(api.publish).toHaveBeenCalledTimes(2);
  });

  it("keeps edits when comparison fails to load and retries via the same action", async () => {
    const api = adapter();
    vi.doMock("./LedgerConfigComparison", () => { throw new Error("load failed"); });
    try {
      render(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
      const compare = await screen.findByRole("button", { name: "比较版本 1" });
      const name = screen.getByLabelText("台账名称");
      fireEvent.change(name, { target: { value: "未保存的台账" } });
      compare.focus();
      fireEvent.click(compare);
      expect(await screen.findByRole("alert"))
        .toHaveTextContent("版本比较加载失败");
      expect(name).toHaveValue("未保存的台账");
      expect(compare).toHaveFocus();
      vi.doUnmock("./LedgerConfigComparison");
      fireEvent.click(compare);
      expect(await screen.findByText("配置内容不同，可核对下方两份配置。")).toBeInTheDocument();
      expect(name).toHaveValue("未保存的台账");
      expect(api.save).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("./LedgerConfigComparison");
    }
  });

  it("shows both lists' actual field order when only their order changes", async () => {
    const api = adapter();
    const fields = [
      ...first.definition.fields,
      { key: "unit", label: "单位", type: "text", required: false } as const,
    ];
    const oldDefinition = { ...first.definition, fields, listFields: ["quantity", "unit"], queryFields: ["unit", "quantity"] };
    const newDefinition = { ...oldDefinition, listFields: ["unit", "quantity"], queryFields: ["quantity", "unit"] };
    vi.mocked(api.versions).mockResolvedValue([
      { ...first, version: 2, definition: newDefinition },
      { ...first, definition: oldDefinition },
    ]);
    render(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    fireEvent.click(await screen.findByRole("button", { name: "比较版本 1" }));
    const comparison = await screen.findByRole("region", { name: "版本比较" });
    expect(await within(comparison).findByText("列表字段顺序已变化。")).toBeInTheDocument();
    expect(within(comparison).getByText("查询字段顺序已变化。")).toBeInTheDocument();
    const orders = within(comparison).getAllByRole("list");
    expect(orders.map((order) => within(order).getAllByRole("listitem").map(item => item.textContent))).toEqual([
      ["数量（quantity）", "单位（unit）"],
      ["单位（unit）", "数量（quantity）"],
      ["单位（unit）", "数量（quantity）"],
      ["数量（quantity）", "单位（unit）"],
    ]);
  });
  it("lets a publisher inspect and publish while structural editing stays disabled", async () => {
    const api = adapter();
    render(
      <LedgerConfigPage
        adapter={api}
        canManage={false}
        canPublish
        onUnauthenticated={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
    expect(await screen.findByLabelText("台账名称")).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "保存草稿" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "恢复版本 1为新草稿" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "复制版本 1为新台账" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发布当前版本" }));
    await waitFor(() =>
      expect(api.publish).toHaveBeenCalledWith("purchase", 1, null),
    );
  });
});

it("sends a stable save identifier and current published pointer through the shared HTTP client", async () => {
  const client = {
    get: vi.fn().mockResolvedValue({ items: [] }),
    post: vi.fn().mockResolvedValue(first),
    put: vi.fn(),
  };
  const api = createHttpLedgerConfig(client);
  await api.save("purchase", first.definition, 1, "request-1");
  expect(client.post).toHaveBeenCalledWith(
    "/api/v1/admin/ledger-configurations/purchase/versions",
    {
      body: {
        definition: first.definition,
        expectedVersion: 1,
        requestId: "request-1",
      },
    },
  );
  await api.publish("purchase", 2, 1);
  expect(client.post).toHaveBeenCalledWith(
    "/api/v1/admin/ledger-configurations/purchase/publish",
    { body: { version: 2, expectedVersion: 2, expectedPublishedVersion: 1 } },
  );
});

it("removes only blank approval target lines from a save without changing the draft", async () => {
  const client = { get: vi.fn(), post: vi.fn().mockResolvedValue(first), put: vi.fn() };
  const uuid = "00000000-0000-4000-8000-000000000001";
  const targets = [uuid, " ", uuid, " not-a-uuid ", "\t", ""];
  const definition: ConfigurationSnapshot["definition"] = {
    ...first.definition,
    workflow: {
      nodes: [{ id: "step", label: "审核", kind: "step", x: 500, y: 500,
        approval: { source: "members", mode: "all", targets } }],
      edges: [],
    },
  };
  await createHttpLedgerConfig(client).save("purchase", definition, 1, "request-1");
  expect(client.post.mock.calls[0][1].body.definition.workflow.nodes[0].approval.targets)
    .toEqual([uuid, uuid, " not-a-uuid "]);
  expect(targets).toEqual([uuid, " ", uuid, " not-a-uuid ", "\t", ""]);
});

it.each(["rename", "remove"])("lets a maintainer clear a node rule after field %s and publish", async (action) => {
  const api = adapter();
  const withSpareField: ConfigurationSnapshot = {
    ...first,
    definition: {
      ...first.definition,
      fields: [...first.definition.fields, { key: "item", label: "物品", type: "text", required: true }],
      listFields: ["quantity", "item"],
      queryFields: ["item"],
    },
  };
  vi.mocked(api.versions).mockResolvedValue([withSpareField]);
  vi.mocked(api.save).mockImplementation(async (key, definition) => ({ ...first, key, definition, version: 2 }));
  render(<LedgerConfigPage adapter={api} canManage canPublish onUnauthenticated={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: /采购申请/ }));
  fireEvent.change(await screen.findByLabelText("数量的规则"), { target: { value: "readonly" } });
  if (action === "rename") {
    fireEvent.change(within(screen.getByRole("group", { name: "字段 1" })).getByLabelText("字段标识"), { target: { value: "count" } });
  } else {
    fireEvent.click(screen.getByRole("button", { name: "移除字段 1" }));
  }
  fireEvent.click(screen.getByRole("button", { name: "移除失效规则 quantity" }));
  fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
  const sent = vi.mocked(api.save).mock.calls[0][1];
  expect(sent.workflow?.nodes[0].fieldRules).toEqual({});
  expect(sent.fields.map(({ key }) => key)).toEqual(action === "rename" ? ["count", "item"] : ["item"]);
  expect(sent.listFields).toContain("item");
  expect(sent.queryFields).toEqual(["item"]);
  await waitFor(() => expect(screen.getByRole("button", { name: "发布当前版本" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发布当前版本" }));
  await waitFor(() => expect(api.publish).toHaveBeenCalledWith("purchase", 2, null));
});
