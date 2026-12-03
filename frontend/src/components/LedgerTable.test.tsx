import * as tanstack from "@tanstack/react-table";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { LedgerTable } from "./LedgerTable";

vi.mock("@tanstack/react-table", { spy: true });

it("reads a visible cell once and keeps controls tied to the stable record id after row replacement", () => {
  const read = vi.fn((row: { id: string; name: string }) => row.name);
  const toggle = vi.fn();
  const open = vi.fn();
  const props = {
    columns: [{ key: "name", label: "名称", kind: "text" as const, read }],
    getKey: (row: { id: string }) => row.id,
    selectedIds: new Set(["b"]),
    onToggleRow: toggle,
    onTogglePage: vi.fn(),
    onOpen: open,
  };
  const first = [{ id: "a", name: "甲" }, { id: "b", name: "乙" }];
  const view = render(<LedgerTable {...props} rows={first} />);
  const scrollRegion = screen.getByRole("region", { name: "台账表格" });
  expect(scrollRegion).toHaveAttribute("tabindex", "0");
  expect(within(scrollRegion).getByRole("table")).toBeInTheDocument();
  expect(screen.getByText("乙")).toHaveAttribute("title", "乙");
  expect(read.mock.calls).toEqual([[first[0]], [first[1]]]);
  const replacement = [{ id: "b", name: "乙更新" }, first[0]!];
  view.rerender(<LedgerTable {...props} rows={replacement} />);
  const row = screen.getByText("乙更新").closest("tr")!;
  const checkbox = within(row).getByRole("checkbox", { name: "选择 b" });
  expect(checkbox).toBeChecked();
  fireEvent.click(checkbox);
  fireEvent.click(within(row).getByRole("button", { name: "详情" }));
  expect(toggle).toHaveBeenCalledWith("b");
  expect(open).toHaveBeenCalledWith(replacement[0]);
});

it("recomputes values when a dynamic column keeps its key but changes its reader", () => {
  const props = {
    rows: [{ id: "a" }],
    getKey: (row: { id: string }) => row.id,
    selectedIds: new Set<string>(),
    onToggleRow: vi.fn(),
    onTogglePage: vi.fn(),
    onOpen: vi.fn(),
  };
  const column = { key: "value", label: "值", kind: "text" as const };
  const view = render(<LedgerTable {...props} columns={[{ ...column, read: () => "旧值" }]} />);
  expect(screen.getByText("旧值")).toBeInTheDocument();
  view.rerender(<LedgerTable {...props} columns={[{ ...column, read: () => "新值" }]} />);
  expect(screen.getByText("新值")).toBeInTheDocument();
  expect(screen.queryByText("旧值")).not.toBeInTheDocument();
});

it("uses the same TanStack column model for headers, values and empty-state width", async () => {
  const { useTable } = await vi.importActual<typeof tanstack>("@tanstack/react-table");
  const adapter = vi.mocked(tanstack.useTable).mockImplementation((options) => {
    // Model only two of the supplied columns and reverse their order.
    return useTable({ ...options, columns: [options.columns[2]!, options.columns[0]!] });
  });
  const row = { id: "a", name: "设备甲", code: "A1", state: "在线" };
  const props = {
    columns: [
      { key: "name", label: "名称", kind: "text" as const, read: () => row.name },
      { key: "code", label: "编码", kind: "text" as const, read: () => row.code },
      { key: "state", label: "状态", kind: "status" as const, read: () => row.state, tone: () => "success" as const },
    ],
    getKey: (row: { id: string }) => row.id,
    selectedIds: new Set<string>(),
    onToggleRow: vi.fn(),
    onTogglePage: vi.fn(),
    onOpen: vi.fn(),
  };
  try {
    const view = render(<LedgerTable {...props} rows={[row]} />);
    const table = within(view.container);
    const headers = table.getAllByRole("columnheader");
    expect(headers.slice(1).map((header) => header.textContent)).toEqual(["状态", "名称", "查看"]);
    const cells = within(table.getAllByRole("row")[1]!).getAllByRole("cell");
    expect(cells.slice(1).map((cell) => cell.textContent)).toEqual(["在线", "设备甲", "详情"]);
    expect(within(cells[1]!).getByText("在线")).toHaveClass("status-success");
    expect(within(cells[2]!).getByText("设备甲")).toHaveAttribute("title", "设备甲");
    view.rerender(<LedgerTable {...props} rows={[]} />);
    expect(table.getByRole("cell")).toHaveAttribute("colspan", "4");
  } finally {
    adapter.mockReset();
  }
});

it("keeps the selection and detail columns when metadata has no columns", () => {
  const row = { id: "no-fields" };
  const onOpen = vi.fn();
  const props = {
    columns: [],
    getKey: (record: typeof row) => record.id,
    selectedIds: new Set<string>(),
    onToggleRow: vi.fn(),
    onTogglePage: vi.fn(),
    onOpen,
  };
  const view = render(<LedgerTable {...props} rows={[row]} />);
  const table = within(view.container);
  expect(table.getAllByRole("columnheader")).toHaveLength(2);
  expect(table.getAllByRole("cell")).toHaveLength(2);
  expect(table.getByRole("checkbox", { name: "选择 no-fields" })).toBeEnabled();
  fireEvent.click(table.getByRole("button", { name: "详情" }));
  expect(onOpen).toHaveBeenCalledWith(row);
  view.rerender(<LedgerTable {...props} rows={[]} />);
  expect(table.getByRole("cell")).toHaveAttribute("colspan", "2");
  expect(table.getByRole("checkbox", { name: "选择本页记录" })).toHaveAttribute("aria-disabled", "true");
});
