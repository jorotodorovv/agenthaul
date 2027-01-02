import { useState } from "preact/hooks";
import { formatDuration, formatRelativeTime, shortPath, toolLabel } from "./format.js";
import type { Run, StatusSnapshot } from "./types.js";

interface InventoryMachine {
  provider?: string;
  id?: string;
  purpose?: string;
  state?: string;
  ageMinutes?: number;
  expiresAt?: string;
  expired?: boolean;
}

interface InventoryResult {
  root: string;
  kind: string;
  raw: unknown;
}

function parseInventoryMachines(raw: unknown): InventoryMachine[] | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.machines)
    ? obj.machines
    : Array.isArray(obj.deleted)
      ? obj.deleted
      : Array.isArray(obj.inspected)
        ? obj.inspected
        : null;
  if (!list) return null;
  return list.filter((m): m is InventoryMachine => Boolean(m && typeof m === "object"));
}

export function ResourcesView({
  data,
  nowMs,
  actionBusy,
  inventoryResult,
  onRunAction,
  onInspectRun,
}: {
  data: StatusSnapshot;
  nowMs: number;
  actionBusy: string | null;
  inventoryResult: InventoryResult | null;
  onRunAction: (label: string, kind: string, owner: { root: string; id?: string }) => Promise<void>;
  onInspectRun: (id: string) => void;
}) {
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);

  const runningRuns = data.runs.filter((r) => !r.ended);
  const activeSessions = data.activeSessions ?? [];
  const snapshotHealth = data.resources?.snapshotHealth ?? [];
  const reusablePhones = data.resources?.reusablePhones ?? [];
  const activeLeases = data.resources?.activeLeases ?? [];
  const hosts = data.hosts ?? [];
  const hooks = data.hooks ?? [];
  const isRemote = data.controlPlane?.mode === "remote";
  const phonePct = data.maxPhones > 0 ? Math.min(100, (data.phones.length / data.maxPhones) * 100) : 0;

  const parsedMachines = inventoryResult ? parseInventoryMachines(inventoryResult.raw) : null;

  const confirmAction = (key: string, label: string, kind: string, owner: { root: string; id?: string }) => {
    if (confirmKey === key) {
      setConfirmKey(null);
      void onRunAction(label, kind, owner);
    } else {
      setConfirmKey(key);
    }
  };

  return (
    <div class="view-stack">
      <div class="view-head">
        <div>
          <h1>Resources & Operations</h1>
          <p class="muted">
            {isRemote
              ? "Connected hosts, global phone slots, active sessions, and scheduled wake/reap hooks"
              : "Live phone slots, active jobs, ledger session markers, and project machine controls"}
          </p>
        </div>
      </div>

      {hosts.length > 0 && (
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Connected hosts ({hosts.filter((h) => h.online).length} / {hosts.length} online)</h2>
              <p class="muted">Local daemons syncing runs, redacted logs, usage, and reservations to this control plane</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="runs-table">
              <thead>
                <tr>
                  <th>Host</th>
                  <th>Mode</th>
                  <th>Status</th>
                  <th>Active runs</th>
                  <th>Phones</th>
                  <th>Workspace</th>
                  <th>Last heartbeat</th>
                </tr>
              </thead>
              <tbody>
                {hosts.map((h) => (
                  <tr key={h.id}>
                    <td>
                      <strong>{h.label}</strong> <span class="mono muted">{h.id}</span>
                    </td>
                    <td><span class="tag">{h.mode}</span></td>
                    <td>
                      <span class={`pill ${h.online ? "status-done" : "status-interrupted"}`}>
                        {h.online ? "Online" : h.lastSeenAt > 0 ? "Stale" : "Never seen"}
                      </span>
                    </td>
                    <td class="mono">{h.activeRuns}</td>
                    <td class="mono">{h.activePhones}</td>
                    <td class="mono muted">{h.workspaceName || "—"}</td>
                    <td>{h.lastSeenAt > 0 ? formatRelativeTime(h.lastSeenAt, nowMs) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div class="two-col">
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2 id="capacity">
                Phone capacity · {data.phones.length} / {data.maxPhones}
              </h2>
              <p class="muted">Shared daemon phone slot reservations</p>
            </div>
            <span class={`pill ${data.phones.length >= data.maxPhones ? "status-interrupted" : "status-done"}`}>
              {data.maxPhones - data.phones.length} free
            </span>
          </div>

          <div class="quota-bar small-bar">
            <div
              class={`quota-seg ${data.phones.length >= data.maxPhones ? "status-fill-warning" : "status-fill-ok"}`}
              style={{ width: `${phonePct}%` }}
            />
          </div>

          {!data.phones.length ? (
            <div class="muted pad-top">No open cloud phones right now.</div>
          ) : (
            <div class="res-list">
              {data.phones.map((p, i) => {
                const key = `down-${p.id ?? i}`;
                return (
                  <div key={key} class="res-row">
                    <div>
                      <strong class="mono">{p.id || "Booting..."}</strong>{" "}
                      {p.host && <span class="tag tag-subtle">{p.host}</span>}
                      <div class="muted" title={p.root}>{shortPath(p.root)}</div>
                    </div>
                    {p.id && !isRemote && (
                      <div class="inline-confirm">
                        {confirmKey === key ? (
                          <>
                            <button
                              type="button"
                              class="btn btn-danger btn-sm"
                              disabled={Boolean(actionBusy)}
                              onClick={() => confirmAction(key, "Close phone", "down", { root: p.root, id: p.id ?? "" })}
                            >
                              Confirm close
                            </button>
                            <button type="button" class="btn btn-sm" onClick={() => setConfirmKey(null)}>
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            class="btn btn-danger-ghost btn-sm"
                            disabled={Boolean(actionBusy)}
                            onClick={() => setConfirmKey(key)}
                          >
                            Close phone
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {reusablePhones.length > 0 && (
            <div class="sub-block">
              <h3>Reusable phone pool ({reusablePhones.length})</h3>
              <div class="res-list">
                {reusablePhones.map((rp) => (
                  <div key={rp.machineId} class="res-row">
                    <div>
                      <strong class="mono">{rp.machineId}</strong>{" "}
                      <span class="tag">{rp.provider}</span>{" "}
                      {rp.scope && <span class="tag tag-subtle">{rp.scope}</span>}
                      <div class="muted">
                        Reuses {rp.reuseCount}/{rp.maxReuses}
                        {rp.expiresAt ? ` · expires ${new Date(rp.expiresAt).toLocaleTimeString()}` : ""}
                      </div>
                    </div>
                    <span class={`pill status-${rp.status === "ready" ? "done" : "running"}`}>{rp.status}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>In-flight runs ({runningRuns.length})</h2>
              <p class="muted">Active jobs currently executing on remote machines or runners</p>
            </div>
          </div>

          {!runningRuns.length ? (
            <div class="muted">No active runs right now.</div>
          ) : (
            <div class="res-list">
              {runningRuns.map((r: Run) => {
                const key = `cancel-${r.id}`;
                const lease = activeLeases.find((l) => l.run === r.id);
                return (
                  <div key={r.id} class="res-row">
                    <div>
                      <div class="res-row-title">
                        <span class="pulse-dot status-running">●</span>
                        <strong>{toolLabel(r.tool)}</strong>
                        {r.provider && <span class="tag">{r.provider}</span>}
                        {r.machine && <span class="tag tag-mono">{r.machine}</span>}
                      </div>
                      <div class="muted">
                        {formatDuration(nowMs - r.started)} · {r.stages.at(-1)?.name || "Running..."}
                        {lease && lease.state === "queued" ? ` · Queued (${lease.ahead ?? 0} ahead)` : ""}
                      </div>
                    </div>
                    <div class="inline-confirm">
                      <button type="button" class="btn btn-sm" onClick={() => onInspectRun(r.id)}>
                        Logs
                      </button>
                      {r.cancellable && (
                        confirmKey === key ? (
                          <>
                            <button
                              type="button"
                              class="btn btn-danger btn-sm"
                              onClick={() => confirmAction(key, "Cancel run", "cancel", { root: r.root, id: r.id })}
                            >
                              Cancel?
                            </button>
                            <button type="button" class="btn btn-sm" onClick={() => setConfirmKey(null)}>
                              No
                            </button>
                          </>
                        ) : (
                          <button type="button" class="btn btn-danger-ghost btn-sm" onClick={() => setConfirmKey(key)}>
                            Cancel
                          </button>
                        )
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {activeSessions.length > 0 && (
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Active ledger sessions ({activeSessions.length})</h2>
              <p class="muted">Unclosed ephemeral or CI sessions currently counted in live monthly budget estimates</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="runs-table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Machine / Build</th>
                  <th>Purpose</th>
                  <th>Started</th>
                  <th>Est. elapsed</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {activeSessions.map((s) => (
                  <tr key={s.sessionId}>
                    <td><strong class="provider-name">{s.provider}</strong></td>
                    <td class="mono">{s.machineId}</td>
                    <td><span class="tag">{s.purpose}</span></td>
                    <td title={new Date(s.startedAt).toLocaleString()}>
                      {formatRelativeTime(Date.parse(s.startedAt), nowMs)}
                    </td>
                    <td class="mono">{formatDuration(s.elapsedMs)}</td>
                    <td>
                      {s.expired ? (
                        <span class="pill status-interrupted">Past expiry · may need reap</span>
                      ) : (
                        <span class="pill status-running">Active</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {snapshotHealth.length > 0 && (
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Android snapshot health</h2>
              <p class="muted">Quick-boot emulator snapshots tracked in the local store</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="runs-table">
              <thead>
                <tr>
                  <th>Snapshot</th>
                  <th>Provider</th>
                  <th>Snapshot ID</th>
                  <th>Last success</th>
                  <th>Health</th>
                </tr>
              </thead>
              <tbody>
                {snapshotHealth.map((s) => (
                  <tr key={`${s.provider}-${s.snapshot}`}>
                    <td><strong>{s.snapshot}</strong></td>
                    <td><span class="tag">{s.provider}</span></td>
                    <td class="mono muted">{s.snapshotId || "—"}</td>
                    <td>{s.lastSuccessAt ? formatRelativeTime(Date.parse(s.lastSuccessAt), nowMs) : "—"}</td>
                    <td>
                      {s.consecutiveFailures > 0 ? (
                        <span class="pill status-failed" title={s.lastError}>
                          {s.consecutiveFailures} failures
                        </span>
                      ) : (
                        <span class="pill status-done">Healthy</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {hooks.length > 0 && (
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Scheduled wake & reap hooks ({hooks.length})</h2>
              <p class="muted">Durable Object alarm triggers managed via agenthaul dashboard hook</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="runs-table">
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>Target</th>
                  <th>Scheduled for</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {hooks.map((hk) => (
                  <tr key={hk.id}>
                    <td><span class="tag">{hk.kind}</span></td>
                    <td class="mono">{hk.target}</td>
                    <td>{new Date(hk.dueAt).toLocaleString()}</td>
                    <td>
                      <span
                        class={`pill ${
                          hk.status === "completed"
                            ? "status-done"
                            : hk.status === "failed"
                              ? "status-failed"
                              : hk.status === "cancelled"
                                ? "status-cancelled"
                                : "status-running"
                        }`}
                      >
                        {hk.status}
                      </span>
                    </td>
                    <td class="mono">{hk.attempts}</td>
                    <td class="muted">{hk.lastError || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section class="panel">
        <div class="panel-head">
          <div>
            <h2>Connected workspaces ({data.projects.length})</h2>
            <p class="muted">
              {isRemote
                ? "Workspaces reporting into this control plane (run inventory/reap locally on each host daemon)"
                : "Inspect cloud provider inventory or sweep expired ephemeral VMs"}
            </p>
          </div>
        </div>
        <div id="resources" class="res-list">
          {!data.projects.length ? (
            <div class="muted">No active workspaces attached yet.</div>
          ) : (
            data.projects.map((root) => {
              const reapKey = `reap-${root}`;
              return (
                <div key={root} class="res-row">
                  <div>
                    <strong class="mono">{root}</strong>
                  </div>
                  {!isRemote && (
                    <div class="inline-confirm">
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={Boolean(actionBusy)}
                        onClick={() => void onRunAction("Inspect machines", "inventory", { root })}
                      >
                        {actionBusy === `inventory:${root}` ? "Inspecting..." : "Inspect machines"}
                      </button>
                      {confirmKey === reapKey ? (
                        <>
                          <button
                            type="button"
                            class="btn btn-danger btn-sm"
                            disabled={Boolean(actionBusy)}
                            onClick={() => confirmAction(reapKey, "Reap expired", "reap", { root })}
                          >
                            Confirm reap
                          </button>
                          <button type="button" class="btn btn-sm" onClick={() => setConfirmKey(null)}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          class="btn btn-danger-ghost btn-sm"
                          disabled={Boolean(actionBusy)}
                          onClick={() => setConfirmKey(reapKey)}
                        >
                          {actionBusy === `reap:${root}` ? "Reaping..." : "Reap expired"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {inventoryResult && (
          <div class="inventory-result">
            <div class="panel-head compact">
              <div>
                <h3>
                  {inventoryResult.kind === "reap" ? "Reap result" : "Machine inventory"} ·{" "}
                  <span class="mono muted">{shortPath(inventoryResult.root)}</span>
                </h3>
              </div>
              <button type="button" class="mini-btn" onClick={() => setShowRawJson((v) => !v)}>
                {showRawJson ? "Table view" : "Raw JSON"}
              </button>
            </div>

            {!showRawJson && parsedMachines ? (
              parsedMachines.length === 0 ? (
                <div class="muted">No ephemeral agenthaul machines found.</div>
              ) : (
                <div class="table-wrap">
                  <table class="runs-table">
                    <thead>
                      <tr>
                        <th>Provider</th>
                        <th>Machine ID</th>
                        <th>Purpose</th>
                        <th>State</th>
                        <th>Expiry</th>
                      </tr>
                    </thead>
                    <tbody>
                      {parsedMachines.map((m, idx) => (
                        <tr key={`${m.id ?? idx}`}>
                          <td><strong>{m.provider ?? "—"}</strong></td>
                          <td class="mono">{m.id ?? "—"}</td>
                          <td>{m.purpose ? <span class="tag">{m.purpose}</span> : "—"}</td>
                          <td>{m.state ?? "—"}</td>
                          <td>
                            {m.expired ? (
                              <span class="pill status-failed">Expired</span>
                            ) : m.expiresAt ? (
                              new Date(m.expiresAt).toLocaleString()
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : (
              <pre id="inventory" class="snippet-pre">
                {JSON.stringify(inventoryResult.raw, null, 2)}
              </pre>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
