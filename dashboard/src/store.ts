import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "../../src/core/database.js";
import type { ActiveSession, ProviderBudget, UsageConfig, UsageRecord } from "../../src/core/usage.js";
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

export interface SearchHit {
  id: string;
  matchCount: number;
  stream: string;
  step: string;
  snippet: string;
}

export interface DailyAggregate {
  day: string;
  provider: string;
  purpose: string;
  count: number;
  machineMinutes: number;
  phoneHours: number;
  vcpuHours: number | null;
  estimatedUsd: number | null;
  reapedCount: number;
  reapedMinutes: number;
}

interface ActiveSessionView {
  sessionId: string;
  provider: string;
  machineId: string;
  purpose: string;
  mode: string;
  startedAt: string;
  expiresAt?: string;
  elapsedMs: number;
  expired: boolean;
}

interface ProviderTierBreakdown {
  completedSessions: number;
  reapedSessions: number;
  activeSessions: number;
  completedMinutes: number;
  reapedMinutes: number;
  activeMinutes: number;
  completedUnits: number;
  reapedUnits: number;
  activeUnits: number;
  vcpus?: number;
  usdPerHour?: number;
}

export interface ResourcesSummary {
  snapshotHealth: {
    provider: string;
    snapshot: string;
    snapshotId: string;
    consecutiveFailures: number;
    rebuildAttempts: number;
    lastSuccessAt?: string;
    lastFailureAt?: string;
    lastError?: string;
  }[];
  reusablePhones: {
    machineId: string;
    provider: string;
    scope: string;
    status: string;
    reuseCount: number;
    maxReuses: number;
    expiresAt?: string;
  }[];
  activeLeases: {
    run: string;
    state: string;
    ahead: number | null;
    updated: number;
  }[];
}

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

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

const ANSI_STRIP_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

function extractSnippet(text: string, needle: string): string {
  const cleaned = text
    .replace(ANSI_STRIP_RE, "")
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[[^\]]+\] \S* /, "")
    .replace(/\s+/g, " ")
    .trim();
  const lower = cleaned.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return cleaned.slice(0, 160);
  const start = Math.max(0, idx - 48);
  const end = Math.min(cleaned.length, idx + needle.length + 96);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cleaned.length ? "…" : "";
  return `${prefix}${cleaned.slice(start, end)}${suffix}`;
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

  private hasTable(name: string): boolean {
    return Boolean(this.db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", name));
  }

  migrate(dir: string) {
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
      this.db.run("DELETE FROM runs WHERE scope='legacy'");
      this.db.run("DELETE FROM runs WHERE scope=? AND ended<?", this.scope, Date.now() - days * 86400000);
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
    const clauses = ["scope=?"];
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

  availableMonths(): string[] {
    const set = new Set<string>([this.host.currentUtcMonth()]);
    if (this.hasTable("usage")) {
      for (const row of this.db.all<{ month: string | null }>(
        "SELECT DISTINCT substr(json_extract(record,'$.startedAt'),1,7) AS month FROM usage",
      )) {
        if (row.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(row.month)) set.add(row.month);
      }
    }
    if (this.hasTable("active_sessions")) {
      for (const row of this.db.all<{ month: string | null }>(
        "SELECT DISTINCT substr(json_extract(record,'$.startedAt'),1,7) AS month FROM active_sessions",
      )) {
        if (row.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(row.month)) set.add(row.month);
      }
    }
    return [...set].sort((a, b) => b.localeCompare(a));
  }

  // Aggregate deduplicated sessions (including live estimates) respecting budget overrides.
  daily(data: UsageRecord[], policy?: UsageConfig, windowDays = 30): DailyAggregate[] {
    const cutoff = new Date(Date.now() - Math.max(0, windowDays - 1) * 86400000).toISOString().slice(0, 10);
    const buckets = new Map<
      string,
      {
        day: string;
        provider: string;
        purpose: string;
        count: number;
        machineMinutes: number;
        phoneHours: number;
        vcpuHours: number;
        hasVcpu: boolean;
        estimatedUsd: number;
        hasUsd: boolean;
        reapedCount: number;
        reapedMinutes: number;
      }
    >();

    for (const r of data) {
      const day = r.startedAt.slice(0, 10);
      if (day < cutoff) continue;
      const defaults = this.host.DEFAULT_PROVIDER_BUDGETS[r.provider];
      const override = policy?.budgets?.[r.provider];
      const budget: ProviderBudget | undefined = defaults || override ? { ...defaults, ...override } : undefined;
      const hours = r.durationMs / 3_600_000;
      const vcpuValue =
        override?.vcpus !== undefined
          ? hours * override.vcpus
          : r.units.vcpuHours !== undefined
            ? r.units.vcpuHours
            : budget?.vcpus !== undefined
              ? hours * budget.vcpus
              : undefined;
      const usdValue =
        override?.usdPerHour !== undefined
          ? hours * override.usdPerHour
          : r.units.estimatedUsd !== undefined
            ? r.units.estimatedUsd
            : budget?.usdPerHour !== undefined
              ? hours * budget.usdPerHour
              : undefined;

      const key = `${day}\0${r.provider}\0${r.purpose}`;
      let entry = buckets.get(key);
      if (!entry) {
        entry = {
          day,
          provider: r.provider,
          purpose: r.purpose,
          count: 0,
          machineMinutes: 0,
          phoneHours: 0,
          vcpuHours: 0,
          hasVcpu: false,
          estimatedUsd: 0,
          hasUsd: false,
          reapedCount: 0,
          reapedMinutes: 0,
        };
        buckets.set(key, entry);
      }
      entry.count += 1;
      const multiplier =
        r.billingMultiplier !== undefined && Number.isFinite(r.billingMultiplier) && r.billingMultiplier > 0
          ? r.billingMultiplier
          : undefined;
      const machineMinutes = multiplier !== undefined ? (r.durationMs / 60_000) * multiplier : r.units.machineMinutes;
      entry.machineMinutes += machineMinutes;
      entry.phoneHours += r.units.phoneHours;
      if (vcpuValue !== undefined) {
        entry.vcpuHours += vcpuValue;
        entry.hasVcpu = true;
      }
      if (usdValue !== undefined) {
        entry.estimatedUsd += usdValue;
        entry.hasUsd = true;
      }
      if (r.outcome === "reaped") {
        entry.reapedCount += 1;
        entry.reapedMinutes += machineMinutes;
      }
    }

    return [...buckets.values()]
      .sort((a, b) => a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider) || a.purpose.localeCompare(b.purpose))
      .map((entry) => ({
        day: entry.day,
        provider: entry.provider,
        purpose: entry.purpose,
        count: entry.count,
        machineMinutes: roundTo(entry.machineMinutes, 4),
        phoneHours: roundTo(entry.phoneHours, 6),
        vcpuHours: entry.hasVcpu ? roundTo(entry.vcpuHours, 6) : null,
        estimatedUsd: entry.hasUsd ? roundTo(entry.estimatedUsd, 6) : null,
        reapedCount: entry.reapedCount,
        reapedMinutes: roundTo(entry.reapedMinutes, 4),
      }));
  }

  usageReport(month: string, policy: UsageConfig, collapsed: UsageRecord[], activeList: ActiveSession[]) {
    const all = month === "all";
    const summary = this.host.summarizeUsage({
      config: policy,
      records: collapsed,
      ...(all ? { all: true } : { month }),
    });
    const window = all ? undefined : this.host.parseMonth(month);
    const nowMs = Date.now();

    const activeIds = new Set<string>();
    const activeSessions: ActiveSessionView[] = [];
    for (const active of activeList) {
      const terminal = collapsed.some(
        (r) => r.sessionId === active.sessionId && (r.outcome === "destroyed" || r.outcome === "reaped"),
      );
      if (terminal) continue;
      activeIds.add(active.sessionId);
      const startedMs = Date.parse(active.startedAt);
      const expiresMs = active.expiresAt ? Date.parse(active.expiresAt) : Number.NaN;
      const expired = Number.isFinite(expiresMs) && expiresMs < nowMs;
      const cappedMs = Number.isFinite(expiresMs) ? Math.min(nowMs, expiresMs) : nowMs;
      const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, cappedMs - startedMs) : 0;
      activeSessions.push({
        sessionId: active.sessionId,
        provider: active.provider,
        machineId: active.machineId,
        purpose: active.purpose,
        mode: active.mode,
        startedAt: active.startedAt,
        ...(active.expiresAt ? { expiresAt: active.expiresAt } : {}),
        elapsedMs,
        expired,
      });
    }

    const breakdown: Record<string, ProviderTierBreakdown> = {};
    for (const record of collapsed) {
      let effectiveDurationMs: number;
      let ratio = 1;
      if (window) {
        const startMs = Date.parse(record.startedAt);
        const endMs = Date.parse(record.endedAt);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
        const effectiveEnd = Math.max(startMs, endMs);
        if (effectiveEnd === startMs) {
          if (startMs < window.startMs || startMs >= window.endMs) continue;
          effectiveDurationMs = 0;
        } else {
          const clippedStart = Math.max(startMs, window.startMs);
          const clippedEnd = Math.min(effectiveEnd, window.endMs);
          if (clippedEnd <= clippedStart) continue;
          effectiveDurationMs = clippedEnd - clippedStart;
        }
        const fullSpan = Math.max(0, endMs - startMs);
        ratio = fullSpan > 0 ? effectiveDurationMs / fullSpan : 1;
      } else {
        effectiveDurationMs = record.durationMs;
      }

      const defaults = this.host.DEFAULT_PROVIDER_BUDGETS[record.provider];
      const override = policy.budgets?.[record.provider];
      const budget: ProviderBudget | undefined = defaults || override ? { ...defaults, ...override } : undefined;
      const multiplier =
        record.billingMultiplier !== undefined &&
        Number.isFinite(record.billingMultiplier) &&
        record.billingMultiplier > 0
          ? record.billingMultiplier
          : 1;
      const minutes = (effectiveDurationMs / 60_000) * multiplier;
      const hours = effectiveDurationMs / 3_600_000;
      const unit = budget?.unit;
      let unitAmount = minutes;
      if (unit === "vcpuHours") {
        unitAmount =
          override?.vcpus !== undefined
            ? hours * override.vcpus
            : record.units.vcpuHours !== undefined
              ? record.units.vcpuHours * ratio
              : hours * (budget?.vcpus ?? 1);
      } else if (unit === "usd") {
        unitAmount =
          override?.usdPerHour !== undefined
            ? hours * override.usdPerHour
            : record.units.estimatedUsd !== undefined
              ? record.units.estimatedUsd * ratio
              : hours * (budget?.usdPerHour ?? 0);
      } else if (unit === "phoneHours") {
        unitAmount = record.purpose === "phone" ? hours : 0;
      }

      let entry = breakdown[record.provider];
      if (!entry) {
        entry = {
          completedSessions: 0,
          reapedSessions: 0,
          activeSessions: 0,
          completedMinutes: 0,
          reapedMinutes: 0,
          activeMinutes: 0,
          completedUnits: 0,
          reapedUnits: 0,
          activeUnits: 0,
          ...(budget?.vcpus !== undefined ? { vcpus: budget.vcpus } : {}),
          ...(budget?.usdPerHour !== undefined ? { usdPerHour: budget.usdPerHour } : {}),
        };
        breakdown[record.provider] = entry;
      }

      if (activeIds.has(record.sessionId)) {
        entry.activeSessions += 1;
        entry.activeMinutes += minutes;
        entry.activeUnits += unitAmount;
      } else if (record.outcome === "reaped") {
        entry.reapedSessions += 1;
        entry.reapedMinutes += minutes;
        entry.reapedUnits += unitAmount;
      } else {
        entry.completedSessions += 1;
        entry.completedMinutes += minutes;
        entry.completedUnits += unitAmount;
      }
    }

    for (const entry of Object.values(breakdown)) {
      entry.completedMinutes = roundTo(entry.completedMinutes, 2);
      entry.reapedMinutes = roundTo(entry.reapedMinutes, 2);
      entry.activeMinutes = roundTo(entry.activeMinutes, 2);
      entry.completedUnits = roundTo(entry.completedUnits, 4);
      entry.reapedUnits = roundTo(entry.reapedUnits, 4);
      entry.activeUnits = roundTo(entry.activeUnits, 4);
    }

    return { usage: summary, usageBreakdown: breakdown, activeSessions };
  }

  resourcesSummary(): ResourcesSummary {
    const snapshotHealth: ResourcesSummary["snapshotHealth"] = [];
    if (this.hasTable("phone_snapshot_health")) {
      for (const row of this.db.all<{ record: string }>("SELECT record FROM phone_snapshot_health")) {
        try {
          const parsed = JSON.parse(row.record) as Record<string, unknown>;
          if (typeof parsed.provider === "string" && typeof parsed.snapshot === "string") {
            snapshotHealth.push({
              provider: parsed.provider,
              snapshot: parsed.snapshot,
              snapshotId: typeof parsed.snapshotId === "string" ? parsed.snapshotId : "",
              consecutiveFailures: typeof parsed.consecutiveFailures === "number" ? parsed.consecutiveFailures : 0,
              rebuildAttempts: typeof parsed.rebuildAttempts === "number" ? parsed.rebuildAttempts : 0,
              ...(typeof parsed.lastSuccessAt === "string" ? { lastSuccessAt: parsed.lastSuccessAt } : {}),
              ...(typeof parsed.lastFailureAt === "string" ? { lastFailureAt: parsed.lastFailureAt } : {}),
              ...(typeof parsed.lastError === "string" ? { lastError: parsed.lastError } : {}),
            });
          }
        } catch {
          // Skip malformed optional rows.
        }
      }
    }

    const reusablePhones: ResourcesSummary["reusablePhones"] = [];
    if (this.hasTable("reusable_phones")) {
      for (const row of this.db.all<{ record: string }>("SELECT record FROM reusable_phones")) {
        try {
          const parsed = JSON.parse(row.record) as Record<string, unknown>;
          if (typeof parsed.machineId === "string" && typeof parsed.provider === "string") {
            reusablePhones.push({
              machineId: parsed.machineId,
              provider: parsed.provider,
              scope: typeof parsed.scope === "string" ? parsed.scope : "",
              status: typeof parsed.status === "string" ? parsed.status : "unknown",
              reuseCount: typeof parsed.reuseCount === "number" ? parsed.reuseCount : 0,
              maxReuses: typeof parsed.maxReuses === "number" ? parsed.maxReuses : 0,
              ...(typeof parsed.expiresAt === "string" ? { expiresAt: parsed.expiresAt } : {}),
            });
          }
        } catch {
          // Skip malformed optional rows.
        }
      }
    }

    const activeLeases = this.db.all<{ run: string; state: string; ahead: number | null; updated: number }>(
      `SELECT leases.run, leases.state, leases.ahead, leases.updated
       FROM leases JOIN runs ON runs.id=leases.run
       WHERE runs.scope=? AND runs.ended IS NULL AND leases.state != 'released'`,
      this.scope,
    );

    return { snapshotHealth, reusablePhones, activeLeases };
  }

  search(q: string) {
    // Quote FTS operators as literal text. Trigrams cannot match one- or two-character terms,
    // and SQLite lower() only folds ASCII, so fold case in JavaScript for details and short queries.
    const needle = q.toLowerCase();
    const runs = this.db.all<{ id: string; details: string | null }>(
      "SELECT id, json_extract(metadata,'$.details') AS details FROM runs WHERE scope=? ORDER BY started DESC",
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
             WHERE runs.scope=? AND logs.id>? ORDER BY logs.id LIMIT 512`,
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
         JOIN runs ON runs.id=logs.run WHERE runs.scope=? AND log_search MATCH ?`,
        this.scope,
        query,
      )) {
        matched.add(row.id);
      }
    }
    return runs.filter((r) => matched.has(r.id)).map((r) => r.id);
  }

  searchDetailed(q: string): SearchHit[] {
    const needle = q.toLowerCase();
    const runs = this.db.all<{ id: string; details: string | null }>(
      "SELECT id, json_extract(metadata,'$.details') AS details FROM runs WHERE scope=? ORDER BY started DESC",
      this.scope,
    );
    const hits = new Map<string, SearchHit>();

    for (const run of runs) {
      if (typeof run.details === "string" && run.details.toLowerCase().includes(needle)) {
        hits.set(run.id, {
          id: run.id,
          matchCount: 1,
          stream: "details",
          step: "",
          snippet: extractSnippet(run.details, needle),
        });
      }
    }

    if (Array.from(needle).length < 3) {
      let cursor = 0;
      for (;;) {
        const rows = this.db.all<{ id: number; run: string; stream: string | null; step: string | null; text: string }>(
          `SELECT logs.id, logs.run, logs.stream, logs.step, logs.text FROM logs JOIN runs ON runs.id=logs.run
           WHERE runs.scope=? AND logs.id>? ORDER BY logs.id LIMIT 512`,
          this.scope,
          cursor,
        );
        if (!rows.length) break;
        for (const row of rows) {
          cursor = row.id;
          if (!row.text.toLowerCase().includes(needle)) continue;
          const existing = hits.get(row.run);
          if (!existing || existing.stream === "details") {
            hits.set(row.run, {
              id: row.run,
              matchCount: (existing?.matchCount ?? 0) + 1,
              stream: row.stream ?? "stdout",
              step: row.step ?? "",
              snippet: extractSnippet(row.text, needle),
            });
          } else {
            existing.matchCount += 1;
          }
        }
        if (rows.length < 512) break;
      }
    } else {
      const query = '"' + needle.replaceAll('"', '""') + '"';
      for (const row of this.db.all<{ run: string; stream: string | null; step: string | null; text: string }>(
        `SELECT logs.run, logs.stream, logs.step, logs.text FROM log_search JOIN logs ON logs.id=log_search.rowid
         JOIN runs ON runs.id=logs.run WHERE runs.scope=? AND log_search MATCH ? ORDER BY logs.id DESC LIMIT 20000`,
        this.scope,
        query,
      )) {
        const existing = hits.get(row.run);
        if (!existing || existing.stream === "details") {
          hits.set(row.run, {
            id: row.run,
            matchCount: (existing?.matchCount ?? 0) + 1,
            stream: row.stream ?? "stdout",
            step: row.step ?? "",
            snippet: extractSnippet(row.text, needle),
          });
        } else {
          existing.matchCount += 1;
        }
      }
    }

    const ordered: SearchHit[] = [];
    for (const run of runs) {
      const hit = hits.get(run.id);
      if (hit) ordered.push(hit);
    }
    return ordered;
  }

  *logs(id: string, start: number) {
    let cursor = start;
    for (;;) {
      const rows = this.db.all<{ offset: number; text: string }>(
        `SELECT offset,text FROM logs
        WHERE run=? AND EXISTS(SELECT 1 FROM runs WHERE id=? AND scope=?)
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
