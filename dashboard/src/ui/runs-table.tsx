import { useMemo, useState } from "preact/hooks";
import {
  createColumnHelper,
  createTable,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
} from "@tanstack/table-core";
import {
  formatDuration,
  formatRelativeTime,
  projectName,
  toolCategory,
  toolLabel,
} from "./format.js";
import type { Run, SearchHit } from "./types.js";

const col = createColumnHelper<Run>();

const columns = [
  col.accessor((r) => toolLabel(r.tool), { id: "tool", header: "Tool" }),
  col.accessor("status", { id: "status", header: "Status" }),
  col.accessor((r) => r.provider || "", { id: "provider", header: "Provider" }),
  col.accessor((r) => r.branch || r.sha.slice(0, 7) || "", { id: "branch", header: "Branch" }),
  col.accessor("started", { id: "started", header: "Started" }),
  col.accessor((r) => (r.ended ?? Date.now()) - r.started, { id: "duration", header: "Duration" }),
];

function StatusBadge({ status }: { status: string }) {
  const icon =
    status === "done"
      ? "✓"
      : status === "failed"
        ? "✕"
        : status === "running"
          ? "●"
          : status === "cancelled"
            ? "⊘"
            : "?";
  return (
    <span class={`pill status-${status}`}>
      <span class={status === "running" ? "pulse-dot" : ""}>{icon}</span>
      {status}
    </span>
  );
}

function HighlightSnippet({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const lower = text.toLowerCase();
  const q = needle.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function RunsTable({
  runs,
  selected,
  compactList,
  nowMs,
  searchHits,
  searchQuery,
  onSelect,
  onCancel,
}: {
  runs: Run[];
  selected: string | null;
  compactList: boolean;
  nowMs: number;
  searchHits: Map<string, SearchHit> | null;
  searchQuery: string;
  onSelect: (id: string) => void;
  onCancel: (run: Run) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: "started", desc: true }]);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);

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
      if (!current) return [{ id, desc: true }];
      if (current.desc) return [{ id, desc: false }];
      return [{ id: "started", desc: true }];
    });
  };

  if (!view.rows.length) {
    return (
      <div class="empty-state">
        <div class="empty-title">No matching runs</div>
        <div class="empty-sub">Try clearing filters, expanding the time range, or running a tool.</div>
      </div>
    );
  }

  if (compactList) {
    return (
      <div class="run-list" role="listbox" aria-label="Runs">
        <div class="run-list-sort">
          <span class="muted">{view.rows.length} runs</span>
          <div class="sort-pills">
            {(
              [
                ["started", "Recent"],
                ["duration", "Duration"],
                ["status", "Status"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                class={`mini-btn ${sorting[0]?.id === id ? "active-chip" : ""}`}
                onClick={() => toggleSort(id)}
              >
                {label}
                {sortIndicator(id)}
              </button>
            ))}
          </div>
        </div>
        {view.rows.map((row) => {
          const r = row.original;
          const isSelected = r.id === selected;
          const dur = (r.ended ?? nowMs) - r.started;
          const hit = searchHits?.get(r.id);
          const steps = r.details?.steps ?? [];
          const failedSteps = steps.filter((s) => !s.ok);
          const cat = toolCategory(r.tool);
          return (
            <div
              key={r.id}
              role="option"
              aria-selected={isSelected}
              tabIndex={0}
              class={`run-item ${isSelected ? "selected" : ""} status-border-${r.status}`}
              onClick={() => onSelect(r.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(r.id);
                }
              }}
            >
              <div class="run-item-top">
                <div class="run-item-title">
                  <span class={`cat-dot cat-${cat}`} title={cat} />
                  <strong class="run-tool">{toolLabel(r.tool)}</strong>
                  {r.host && <span class="tag tag-subtle" title={`Host: ${r.host}`}>{r.hostLabel || r.host}</span>}
                  {r.provider && <span class="tag tag-subtle">{r.provider}</span>}
                </div>
                <StatusBadge status={r.status} />
              </div>
              <div class="run-item-meta">
                <span class="truncate" title={r.root}>
                  {projectName(r)}
                  {r.branch ? ` · ${r.branch}` : r.sha ? ` · ${r.sha.slice(0, 7)}` : ""}
                </span>
                <span class="run-item-time" title={new Date(r.started).toLocaleString()}>
                  {formatRelativeTime(r.started, nowMs)} · {formatDuration(dur)}
                </span>
              </div>
              {steps.length > 0 && (
                <div class="step-dots">
                  {steps.map((s) => (
                    <span
                      key={s.name}
                      class={`step-chip-mini ${s.ok ? "ok" : "bad"}`}
                      title={`${s.name}: ${s.ok ? "ok" : "failed"} (${formatDuration(s.ms)})`}
                    >
                      {s.ok ? "✓" : "✕"} {s.name}
                    </span>
                  ))}
                </div>
              )}
              {!steps.length && r.status === "failed" && r.details?.error && (
                <div class="run-error-preview">{String(r.details.error)}</div>
              )}
              {failedSteps.length === 0 && !r.ended && r.stages.length > 0 && (
                <div class="run-stage-preview">{r.stages.at(-1)?.name}</div>
              )}
              {hit && (
                <div class="hit-snippet">
                  <span class="hit-badge">{hit.matchCount}×</span>
                  <span class="truncate">
                    <HighlightSnippet text={hit.snippet} needle={searchQuery} />
                  </span>
                </div>
              )}
              {!r.ended && r.cancellable && (
                <div class="run-item-actions" onClick={(e) => e.stopPropagation()}>
                  {confirmCancelId === r.id ? (
                    <>
                      <button
                        type="button"
                        class="mini-btn danger"
                        onClick={() => {
                          setConfirmCancelId(null);
                          onCancel(r);
                        }}
                      >
                        Confirm cancel
                      </button>
                      <button type="button" class="mini-btn" onClick={() => setConfirmCancelId(null)}>
                        Keep
                      </button>
                    </>
                  ) : (
                    <button type="button" class="mini-btn danger-ghost" onClick={() => setConfirmCancelId(r.id)}>
                      Cancel run
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div class="table-wrap">
      <table class="runs-table">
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
            <th>Steps / Details</th>
            <th class="col-actions" />
          </tr>
        </thead>
        <tbody>
          {view.rows.map((row) => {
            const r = row.original;
            const isSelected = r.id === selected;
            const dur = (r.ended ?? nowMs) - r.started;
            const hit = searchHits?.get(r.id);
            const steps = r.details?.steps ?? [];
            const cat = toolCategory(r.tool);
            return (
              <tr
                key={r.id}
                class={`${isSelected ? "selected" : ""} clickable-row`}
                onClick={() => onSelect(r.id)}
              >
                <td>
                  <div class="cell-tool">
                    <span class={`cat-dot cat-${cat}`} />
                    <button
                      type="button"
                      class="link-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(r.id);
                      }}
                    >
                      {toolLabel(r.tool)}
                    </button>
                  </div>
                </td>
                <td>
                  <StatusBadge status={r.status} />
                </td>
                <td>{r.provider ? <span class="tag tag-subtle">{r.provider}</span> : <span class="muted">—</span>}</td>
                <td class="cell-branch" title={r.root}>
                  <span class="branch-name">{r.branch || r.sha.slice(0, 7) || "—"}</span>
                  {r.root && <span class="muted sub-inline"> · {projectName(r)}</span>}
                </td>
                <td title={new Date(r.started).toLocaleString()}>{formatRelativeTime(r.started, nowMs)}</td>
                <td class="mono">{formatDuration(dur)}</td>
                <td class="cell-details">
                  {steps.length > 0 ? (
                    <div class="step-dots">
                      {steps.map((s) => (
                        <span key={s.name} class={`step-chip-mini ${s.ok ? "ok" : "bad"}`}>
                          {s.ok ? "✓" : "✕"} {s.name}
                        </span>
                      ))}
                    </div>
                  ) : hit ? (
                    <div class="hit-snippet inline">
                      <span class="hit-badge">{hit.matchCount}×</span>
                      <span class="truncate">
                        <HighlightSnippet text={hit.snippet} needle={searchQuery} />
                      </span>
                    </div>
                  ) : r.details?.error ? (
                    <span class="run-error-preview inline">{String(r.details.error)}</span>
                  ) : (
                    <span class="muted">{r.stages.at(-1)?.name || "—"}</span>
                  )}
                </td>
                <td class="col-actions" onClick={(e) => e.stopPropagation()}>
                  {!r.ended && r.cancellable && (
                    confirmCancelId === r.id ? (
                      <div class="inline-confirm">
                        <button
                          type="button"
                          class="mini-btn danger"
                          onClick={() => {
                            setConfirmCancelId(null);
                            onCancel(r);
                          }}
                        >
                          Cancel?
                        </button>
                        <button type="button" class="mini-btn" onClick={() => setConfirmCancelId(null)}>
                          No
                        </button>
                      </div>
                    ) : (
                      <button type="button" class="mini-btn danger-ghost" onClick={() => setConfirmCancelId(r.id)}>
                        Cancel
                      </button>
                    )
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
