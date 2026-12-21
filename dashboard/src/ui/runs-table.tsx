import { useMemo, useState } from "preact/hooks";
import {
  createColumnHelper,
  createTable,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
} from "@tanstack/table-core";
import type { Run } from "./types.js";

const col = createColumnHelper<Run>();

const columns = [
  col.accessor((r) => r.tool.replace(/^agenthaul_/, ""), { id: "tool", header: "Tool" }),
  col.accessor("status", { id: "status", header: "Status" }),
  col.accessor((r) => r.provider || "—", { id: "provider", header: "Provider" }),
  col.accessor((r) => (r.root ? `${r.branch || r.sha.slice(0, 7)} · ${r.root}` : "Legacy · checkout unknown"), {
    id: "worktree",
    header: "Branch / worktree",
  }),
  col.accessor("started", { id: "started", header: "Started" }),
  col.accessor((r) => (r.ended || Date.now()) - r.started, { id: "duration", header: "Duration" }),
];

export function RunsTable({
  runs,
  selected,
  onSelect,
  onCancel,
}: {
  runs: Run[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCancel: (run: Run) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: "started", desc: true }]);

  const view = useMemo(() => {
    const table = createTable({
      data: runs,
      columns,
      state: {
        sorting,
        columnPinning: { left: [], right: [] },
        columnVisibility: {},
        columnOrder: [],
        rowPinning: { top: [], bottom: [] },
        expanded: {},
        grouping: [],
        columnFilters: [],
        globalFilter: "",
        pagination: { pageIndex: 0, pageSize: Math.max(runs.length, 1) },
        rowSelection: {},
        columnSizing: {},
        columnSizingInfo: {
          startOffset: null,
          startSize: null,
          deltaOffset: null,
          deltaPercentage: null,
          isResizingColumn: false,
          columnSizingStart: [],
        },
      },
      onStateChange: () => {},
      onSortingChange: (updater) => {
        setSorting((prev) => (typeof updater === "function" ? updater(prev) : updater));
      },
      getCoreRowModel: getCoreRowModel(),
      getSortedRowModel: getSortedRowModel(),
      renderFallbackValue: null,
    });
    return { headers: table.getFlatHeaders(), rows: table.getRowModel().rows };
  }, [runs, sorting]);

  const sortIndicator = (id: string) => {
    const entry = sorting.find((s) => s.id === id);
    if (!entry) return "";
    return entry.desc ? " ↓" : " ↑";
  };

  const toggleSort = (id: string) => {
    setSorting((prev) => {
      const current = prev.find((s) => s.id === id);
      if (!current) return [{ id, desc: false }];
      if (!current.desc) return [{ id, desc: true }];
      return [];
    });
  };

  return (
    <>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              {view.headers.map((h) => (
                <th key={h.id}>
                  <button type="button" class="sort-btn" onClick={() => toggleSort(h.id)}>
                    {String(h.column.columnDef.header)}
                    {sortIndicator(h.id)}
                  </button>
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row) => {
              const r = row.original;
              return (
                <tr key={r.id} class={r.id === selected ? "active" : ""}>
                  <td>
                    <button type="button" onClick={() => onSelect(r.id)}>
                      {r.tool.replace(/^agenthaul_/, "")}
                    </button>
                  </td>
                  <td class={r.status}>{r.status}</td>
                  <td>{r.provider || "—"}</td>
                  <td>{r.root ? `${r.branch || r.sha.slice(0, 7)} · ${r.root}` : "Legacy · checkout unknown"}</td>
                  <td>{new Date(r.started).toLocaleString()}</td>
                  <td>{(((r.ended || Date.now()) - r.started) / 1000).toFixed(1)}s</td>
                  <td>
                    {!r.ended && r.cancellable && (
                      <button type="button" onClick={() => onCancel(r)}>
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!view.rows.length && <p id="empty">No matching runs</p>}
    </>
  );
}
