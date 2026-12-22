import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "../../src/core/database.js";
import type { UsageRecord } from "../../src/core/usage.js";
import type { DashboardHost } from "../../src/mcp/dashboard.js";

const schema = `
CREATE TABLE projects (path TEXT PRIMARY KEY);
CREATE TABLE worktrees (root TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(path));
CREATE TABLE runs (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, root TEXT REFERENCES worktrees(root),
  started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL, tool TEXT NOT NULL,
  provider TEXT, pid INTEGER, metadata TEXT NOT NULL
);
CREATE INDEX run_history ON runs(scope,started DESC);
CREATE INDEX run_filter ON runs(scope,provider,tool,status);
CREATE INDEX run_expiry ON runs(scope,ended);
CREATE TABLE steps (run TEXT REFERENCES runs(id) ON DELETE CASCADE, at INTEGER, name TEXT, duration INTEGER, status TEXT);
CREATE INDEX step_run ON steps(run,at);
CREATE TABLE logs (
  id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stream TEXT, step TEXT, offset INTEGER NOT NULL, text TEXT NOT NULL
);
CREATE INDEX log_run ON logs(run,offset);
CREATE VIRTUAL TABLE log_search USING fts5(text,content='logs',content_rowid='id',tokenize='trigram');
CREATE TRIGGER log_add AFTER INSERT ON logs BEGIN
  INSERT INTO log_search(rowid,text) VALUES(new.id,new.text);
END;
CREATE TRIGGER log_remove AFTER DELETE ON logs BEGIN
  INSERT INTO log_search(log_search,rowid,text) VALUES('delete',old.id,old.text);
END;
CREATE TABLE machines (run TEXT REFERENCES runs(id) ON DELETE CASCADE, provider TEXT, machine TEXT, owned INTEGER,
  PRIMARY KEY(run,provider,machine));
CREATE TABLE leases (run TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, state TEXT, ahead INTEGER, updated INTEGER);
CREATE TABLE snapshots (root TEXT REFERENCES worktrees(root), name TEXT, label TEXT, observed INTEGER, PRIMARY KEY(root,name));
`;

export interface Run {
  id: string;
  root: string;
  project: string;
  branch: string;
  sha: string;
  tool: string;
  pid: number;
  cancellable: boolean;
  started: number;
  ended?: number;
  status: string;
  provider?: string;
  machine?: string;
  owned?: boolean;
  files?: number;
  bytes?: number;
  stages: { at: number; name: string; durationMs?: number; status?: string }[];
  details?: Record<string, unknown>;
}

type Timing = { runId: string; at: string; stage: string; status: string; durationMs?: number; reason?: string };
type Row = { metadata: string; ended: number | null; status: string; stages: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidStage(value: unknown): value is Run["stages"][number] {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.at === "number" &&
    Number.isFinite(value.at) &&
    typeof value.name === "string" &&
    (value.durationMs === undefined || (typeof value.durationMs === "number" && Number.isFinite(value.durationMs))) &&
    (value.status === undefined || typeof value.status === "string")
  );
}

function isValidRun(value: unknown, file: string): value is Run {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === "string" &&
    file === value.id + ".json" &&
    typeof value.root === "string" &&
    value.root.length > 0 &&
    typeof value.project === "string" &&
    value.project.length > 0 &&
    typeof value.tool === "string" &&
    value.tool.length > 0 &&
    typeof value.status === "string" &&
    value.status.length > 0 &&
    typeof value.started === "number" &&
    Number.isFinite(value.started) &&
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    (value.ended === undefined || (typeof value.ended === "number" && Number.isFinite(value.ended))) &&
    (value.provider === undefined || typeof value.provider === "string") &&
    (value.branch === undefined || typeof value.branch === "string") &&
    (value.sha === undefined || typeof value.sha === "string") &&
    (value.machine === undefined || typeof value.machine === "string") &&
    (value.cancellable === undefined || typeof value.cancellable === "boolean") &&
    (value.owned === undefined || typeof value.owned === "boolean") &&
    (value.files === undefined || (typeof value.files === "number" && Number.isFinite(value.files))) &&
    (value.bytes === undefined || (typeof value.bytes === "number" && Number.isFinite(value.bytes))) &&
    (value.details === undefined || isPlainObject(value.details)) &&
    Array.isArray(value.stages) &&
    value.stages.every(isValidStage)
  );
}

export function insertRun(db: Database, scope: string, run: Run) {
  if (run.root) {
    db.run("INSERT OR IGNORE INTO projects VALUES(?)", run.project);
    db.run(
      "INSERT INTO worktrees VALUES(?,?) ON CONFLICT(root) DO UPDATE SET project=excluded.project",
      run.root,
      run.project,
    );
  }
  const { stages, ...metadata } = run;
  db.run(
    "INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?,?)",
    run.id,
    scope,
    run.root || null,
    run.started,
    run.ended ?? null,
    run.status,
    run.tool,
    run.provider ?? null,
    run.pid,
    JSON.stringify(metadata),
  );
  for (const step of stages) {
    db.run("INSERT INTO steps VALUES(?,?,?,?,?)", run.id, step.at, step.name, step.durationMs ?? null, step.status ?? null);
  }
}

export function appendLog(db: Database, id: string, stream: string, step: string, offset: number, text: string) {
  db.run("INSERT INTO logs(run,stream,step,offset,text) VALUES(?,?,?,?,?)", id, stream, step, offset, text);
  return offset + Buffer.byteLength(text);
}

// Legacy ledgers have no repository field. Preserve that uncertainty and only associate a
// phone trace when its time window contains exactly one phone allocation.
function importLedger(db: Database, collapseSessions: DashboardHost["collapseSessions"]) {
  const sessions = collapseSessions(db.all<{ record: string }>("SELECT record FROM usage").map((r) => JSON.parse(r.record)));
  const traces = new Map<string, Timing[]>();
  for (const { record } of db.all<{ record: string }>("SELECT record FROM phone_timings ORDER BY at,rowid")) {
    const row: Timing = JSON.parse(record);
    const group = traces.get(row.runId) ?? [];
    group.push(row);
    traces.set(row.runId, group);
  }
  function save(record: UsageRecord | undefined, trace: Timing[] = []) {
    const first = trace[0],
      last = trace.at(-1);
    const source = record?.sessionId ?? first?.runId;
    if (!source) return;
    const id = "job-" + createHash("sha256").update(source).digest("hex").slice(0, 32);
    const started = Date.parse(first?.at ?? record?.startedAt ?? "");
    const ended = Date.parse(last?.at ?? record?.endedAt ?? "");
    if (!Number.isFinite(started) || !Number.isFinite(ended)) return;
    const status =
      last?.stage === "verify" && last.status !== "start" ? (last.status === "ok" ? "done" : "failed") : "unknown";
    insertRun(db, "legacy", {
      id,
      root: "",
      project: "",
      branch: "",
      sha: "",
      pid: 0,
      cancellable: false,
      started,
      ended,
      status,
      tool: first ? "phone_verify" : (record?.purpose ?? "phone"),
      ...(record && { provider: record.provider, machine: record.machineId, owned: record.mode === "ephemeral" }),
      stages: trace.map((t) => ({
        at: Date.parse(t.at),
        name: t.stage,
        status: t.status,
        ...(t.durationMs !== undefined && { durationMs: t.durationMs }),
      })),
      details: {
        source: "Legacy ledger · checkout unrecorded",
        outcome: record?.outcome,
        units: record?.units,
        trace: first?.runId,
        ...(record && first && { association: "Matched by timestamp" }),
      },
    });
    let offset = 0;
    for (const row of trace) {
      offset = appendLog(
        db,
        id,
        "timing",
        row.stage,
        offset,
        [row.at, row.stage, row.status, row.durationMs == null ? "" : row.durationMs + " ms", row.reason ?? ""]
          .join(" ")
          .trim() + "\n",
      );
    }
  }
  const matched = new Set<string>();
  for (const trace of traces.values()) {
    const from = Date.parse(trace[0]?.at ?? "") - 1000,
      to = Date.parse(trace.at(-1)?.at ?? "");
    const options = sessions.filter(
      (r) => r.purpose === "phone" && Date.parse(r.startedAt) >= from && Date.parse(r.startedAt) <= to,
    );
    const hit = options.length === 1 ? options[0] : undefined;
    if (hit && !matched.has(hit.sessionId)) {
      save(hit, trace);
      matched.add(hit.sessionId);
    } else save(undefined, trace);
  }
  for (const record of sessions) if (!matched.has(record.sessionId)) save(record);
}

export class RunStore {
  constructor(
    readonly db: Database,
    readonly scope: string,
    private readonly host: DashboardHost,
  ) {
    db.transaction(() => {
      // Databases created before the package split already have these tables.
      if (!db.get("SELECT 1 FROM sqlite_schema WHERE name='runs'")) db.exec(schema);
    });
  }

  migrate(dir: string) {
    this.db.importOnce("legacy-history-v1", () => {
      importLedger(this.db, this.host.collapseSessions);
      return 0;
    });
    if (!existsSync(dir)) return;
    this.db.importOnce(dir, () => {
      let skipped = 0;
      for (const file of readdirSync(dir)) {
        if (!/^job-[a-f0-9-]+\.json$/.test(file)) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(join(dir, file), "utf8"));
        } catch {
          skipped++;
          continue;
        }
        if (!isValidRun(parsed, file)) {
          skipped++;
          continue;
        }
        const run = parsed;
        if (this.db.get("SELECT 1 FROM runs WHERE id=?", run.id)) continue;
        insertRun(this.db, this.scope, run);
        const log = join(dir, run.id + ".log");
        if (existsSync(log)) appendLog(this.db, run.id, "legacy", "", 0, readFileSync(log, "utf8"));
      }
      return skipped;
    });
  }

  prune(days: number) {
    this.db.transaction(() => {
      for (const r of this.db.all<{ pid: number; id: string }>(
        "SELECT pid,id FROM runs WHERE scope=? AND ended IS NULL",
        this.scope,
      )) {
        if (!this.host.alive(r.pid))
          this.db.run(
            "UPDATE runs SET status='interrupted',ended=coalesce((SELECT max(at) FROM steps WHERE run=runs.id),started) WHERE id=?",
            r.id,
          );
      }
      this.db.run("DELETE FROM runs WHERE scope IN (?,'legacy') AND ended<?", this.scope, Date.now() - days * 86400000);
    });
  }

  /**
   * Insert usage ledger sessions that did not come through the MCP daemon's `track()`
   * (for example CLI invocations) so they remain visible in the dashboard Runs table.
   */
  syncLedger(sessions: readonly UsageRecord[]) {
    this.db.transaction(() => {
      for (const record of sessions) {
        const started = Date.parse(record.startedAt);
        const ended = Date.parse(record.endedAt);
        if (!Number.isFinite(started) || !Number.isFinite(ended)) continue;
        const id = "job-" + createHash("sha256").update(record.sessionId).digest("hex").slice(0, 32);
        if (this.db.get("SELECT 1 FROM runs WHERE id=?", id)) continue;
        if (
          record.machineId &&
          this.db.get(
            `SELECT 1 FROM runs
             WHERE scope=? AND provider=? AND json_extract(metadata,'$.machine')=?
               AND started <= ? AND coalesce(ended, ?) >= ?`,
            this.scope,
            record.provider,
            record.machineId,
            ended + 2000,
            ended,
            started - 2000,
          )
        ) {
          continue;
        }
        insertRun(this.db, "legacy", {
          id,
          root: "",
          project: "",
          branch: "",
          sha: "",
          pid: 0,
          cancellable: false,
          started,
          ended,
          status: "unknown",
          tool: record.purpose ?? "phone",
          provider: record.provider,
          machine: record.machineId,
          owned: record.mode === "ephemeral",
          stages: [],
          details: {
            source: "Usage ledger · checkout unrecorded",
            outcome: record.outcome,
            units: record.units,
          },
        });
      }
    });
  }

  owner(id: string, active = false) {
    return this.db.get<{ root: string }>(
      "SELECT root FROM runs WHERE scope=? AND id=? AND (?=0 OR (ended IS NULL AND json_extract(metadata,'$.cancellable')=1))",
      this.scope,
      id,
      Number(active),
    )?.root;
  }

  list(filters = new URLSearchParams()): Run[] {
    const clauses = ["scope IN (?,'legacy')"];
    const params: (string | number)[] = [this.scope];
    for (const key of ["provider", "tool", "status", "root"]) {
      const value = filters.get(key);
      if (value) {
        clauses.push(key + "=?");
        params.push(value);
      }
    }
    for (const [key, op] of [
      ["from", ">="],
      ["to", "<="],
    ] as const) {
      const value = filters.get(key);
      if (value && Number.isFinite(Number(value))) {
        clauses.push("started" + op + "?");
        params.push(Number(value));
      }
    }
    const rows = this.db.all<Row>(
      `SELECT metadata,ended,status,
      (SELECT json_group_array(json_object('at',at,'name',name,'durationMs',duration,'status',status))
       FROM steps WHERE run=runs.id) AS stages
      FROM runs WHERE ${clauses.join(" AND ")} ORDER BY started DESC`,
      ...params,
    );
    return rows.map((row) => ({
      ...JSON.parse(row.metadata),
      status: row.status,
      ...(row.ended !== null && { ended: row.ended }),
      stages: JSON.parse(row.stages),
    }));
  }

  // Aggregate the same deduplicated sessions (including live estimates) used by the budget report.
  daily(data: UsageRecord[]) {
    const cutoff = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const rows = data
      .filter((r) => r.startedAt >= cutoff)
      .map((r) => [r.startedAt, r.provider, r.purpose, r.units.machineMinutes, r.units.phoneHours, r.units.vcpuHours]);
    return this.db.all<{
      day: string;
      provider: string;
      purpose: string;
      count: number;
      machineMinutes: number;
      phoneHours: number;
      vcpuHours: number | null;
    }>(
      `SELECT date(value->>0) day,value->>1 provider,value->>2 purpose,count(*) count,
       sum(value->>3) machineMinutes,sum(value->>4) phoneHours,sum(value->>5) vcpuHours
       FROM json_each(?) GROUP BY day,provider,purpose ORDER BY day`,
      JSON.stringify(rows),
    );
  }

  search(q: string) {
    // Quote FTS operators as literal text. Trigrams cannot match one- or two-character terms,
    // and SQLite lower() only folds ASCII, so fold case in JavaScript for details and short queries.
    const needle = q.toLowerCase();
    const runs = this.db.all<{ id: string; details: string | null }>(
      "SELECT id, json_extract(metadata,'$.details') AS details FROM runs WHERE scope IN (?,'legacy') ORDER BY started DESC",
      this.scope,
    );
    const matched = new Set<string>();
    for (const run of runs) {
      if (typeof run.details === "string" && run.details.toLowerCase().includes(needle)) matched.add(run.id);
    }
    if (Array.from(needle).length < 3) {
      if (matched.size < runs.length) {
        let cursor = 0;
        for (;;) {
          const rows = this.db.all<{ id: number; run: string; text: string }>(
            `SELECT logs.id, logs.run, logs.text FROM logs JOIN runs ON runs.id=logs.run
             WHERE runs.scope IN (?,'legacy') AND logs.id>? ORDER BY logs.id LIMIT 512`,
            this.scope,
            cursor,
          );
          if (!rows.length) break;
          for (const row of rows) {
            cursor = row.id;
            if (!matched.has(row.run) && row.text.toLowerCase().includes(needle)) matched.add(row.run);
          }
          if (rows.length < 512 || matched.size >= runs.length) break;
        }
      }
    } else {
      const query = '"' + needle.replaceAll('"', '""') + '"';
      for (const row of this.db.all<{ id: string }>(
        `SELECT DISTINCT logs.run AS id FROM log_search JOIN logs ON logs.id=log_search.rowid
         JOIN runs ON runs.id=logs.run WHERE runs.scope IN (?,'legacy') AND log_search MATCH ?`,
        this.scope,
        query,
      )) {
        matched.add(row.id);
      }
    }
    return runs.filter((r) => matched.has(r.id)).map((r) => r.id);
  }

  *logs(id: string, start: number) {
    let cursor = start;
    for (;;) {
      const rows = this.db.all<{ offset: number; text: string }>(
        `SELECT offset,text FROM logs
        WHERE run=? AND EXISTS(SELECT 1 FROM runs WHERE id=? AND scope IN (?,'legacy'))
        AND offset>=coalesce((SELECT max(offset) FROM logs WHERE run=? AND offset<=?),0)
        AND offset+length(CAST(text AS BLOB))>? ORDER BY offset LIMIT 128`,
        id,
        id,
        this.scope,
        id,
        cursor,
        cursor,
      );
      if (!rows.length) break;
      for (const row of rows) {
        const bytes = Buffer.from(row.text);
        yield bytes.subarray(Math.max(0, cursor - row.offset));
        cursor = row.offset + bytes.length;
      }
      if (rows.length < 128) break;
    }
  }
}
