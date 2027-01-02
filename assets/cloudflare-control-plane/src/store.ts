import { HOST_ID_RE, redactText, redactUnknown, sanitizeId } from "./auth.js";
import type {
  ActiveSession,
  ActiveSessionView,
  BudgetReserveRequest,
  BudgetReserveResponse,
  BudgetStatus,
  BudgetUnit,
  ControlPlanePolicy,
  ControlPlaneStatusSnapshot,
  DailyAggregate,
  HostHeartbeatInput,
  HostMode,
  HostRegistration,
  HostStatus,
  IngestBatch,
  PhoneSlotReserveRequest,
  PhoneSlotReserveResponse,
  PhoneView,
  ProviderBudget,
  ProviderBudgetUsage,
  ProviderTierBreakdown,
  ProviderUsageSummary,
  PurposeBreakdown,
  ResourcesSummary,
  RunStage,
  ScheduledHook,
  SearchHit,
  StoredRun,
  UsageRecord,
  UsageSummary,
} from "./types.js";

export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

export interface SqlEngine {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

export interface LogObjectStore {
  put(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
}

export const DEFAULT_WARN_AT = 0.8;
export const DEFAULT_MAX_CONCURRENT = 8;
export const DEFAULT_MAX_PHONES = 2;
export const DEFAULT_RETENTION_DAYS = 30;
export const BUDGET_RESERVATION_TTL_MS = 10 * 60_000;
export const PHONE_SLOT_TTL_MS = 30 * 60_000;
export const HOST_STALE_AFTER_MS = 150_000;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_INLINE_LOG_CHUNK_BYTES = 16_384;
export const DEFAULT_MAX_INLINE_RUN_LOG_BYTES = 131_072;

export const DEFAULT_PROVIDER_BUDGETS: Readonly<Record<string, ProviderBudget>> = {
  freestyle: {
    label: "Free tier",
    vcpus: 4,
    limit: 200,
    unit: "vcpuHours",
    warnAt: DEFAULT_WARN_AT,
    note: "200 vCPU-h/mo (50h at 4 vCPU) + 60k GiB-storage-h",
  },
  codespaces: {
    label: "GitHub Free",
    vcpus: 2,
    limit: 120,
    unit: "vcpuHours",
    warnAt: DEFAULT_WARN_AT,
    note: "120 core-h/mo (60h at 2 cores) + 15 GB-mo storage",
  },
  modal: {
    label: "Starter ($30/mo credits)",
    vcpus: 1,
    usdPerHour: 0.063,
    limit: 30,
    unit: "usd",
    warnAt: DEFAULT_WARN_AT,
    note: "$30/mo recurring credits (~$0.063/h est. for 1 vCPU / 2 GiB)",
  },
  codemagic: {
    label: "Free tier",
    limit: 500,
    unit: "machineMinutes",
    warnAt: DEFAULT_WARN_AT,
    note: "500 macOS M2 build min/mo",
  },
  "github-actions": {
    label: "GitHub Free (private)",
    limit: 2000,
    unit: "machineMinutes",
    warnAt: DEFAULT_WARN_AT,
    note: "2,000 Linux min/mo on private repos (macOS 10x = 200m, Windows 2x = 1,000m; public repos unlimited)",
  },
  instabox: {
    label: "Free tier",
    vcpus: 4,
    note: "1 concurrent machine (pauses after 30m idle)",
  },
  ssh: {
    label: "Self-hosted",
    note: "Static SSH host pool",
  },
};

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ANSI_STRIP_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'laptop',
    version TEXT,
    workspace_name TEXT,
    projects_json TEXT NOT NULL DEFAULT '[]',
    max_phones INTEGER NOT NULL DEFAULT 1,
    capabilities_json TEXT,
    last_seen_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    root TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    started INTEGER NOT NULL,
    ended INTEGER,
    status TEXT NOT NULL,
    tool TEXT NOT NULL,
    provider TEXT,
    metadata_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_host_started ON runs(host_id, started DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_ended ON runs(ended)`,
  `CREATE TABLE IF NOT EXISTS steps (
    run_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    seq_key TEXT NOT NULL,
    at INTEGER NOT NULL,
    name TEXT NOT NULL,
    duration_ms INTEGER,
    status TEXT,
    PRIMARY KEY(run_id, seq_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id, at)`,
  `CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    chunk_id TEXT NOT NULL,
    stream TEXT NOT NULL,
    step TEXT NOT NULL,
    offset INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    text TEXT NOT NULL,
    r2_key TEXT,
    UNIQUE(run_id, chunk_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_logs_run_offset ON logs(run_id, offset)`,
  `CREATE TABLE IF NOT EXISTS usage_records (
    session_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    mode TEXT NOT NULL,
    outcome TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_provider_ended ON usage_records(provider, ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_host ON usage_records(host_id)`,
  `CREATE TABLE IF NOT EXISTS active_sessions (
    host_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(host_id, provider, machine_id)
  )`,
  `CREATE TABLE IF NOT EXISTS budget_reservations (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    purpose TEXT NOT NULL,
    estimated_minutes REAL NOT NULL,
    billing_multiplier REAL NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_budget_res_expiry ON budget_reservations(expires_at)`,
  `CREATE TABLE IF NOT EXISTS phone_slots (
    reservation_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    root TEXT NOT NULL,
    phone_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_phone_slots_expiry ON phone_slots(expires_at)`,
  `CREATE TABLE IF NOT EXISTS snapshot_health (
    host_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(host_id, provider, snapshot)
  )`,
  `CREATE TABLE IF NOT EXISTS reusable_phones (
    host_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(host_id, machine_id)
  )`,
  `CREATE TABLE IF NOT EXISTS leases (
    run_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    ahead INTEGER,
    updated INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT NOT NULL,
    host_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    PRIMARY KEY(host_id, key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_idem_created ON idempotency_keys(created_at)`,
  `CREATE TABLE IF NOT EXISTS scheduled_hooks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    payload_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hooks_status_due ON scheduled_hooks(status, due_at)`,
];

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function currentUtcMonth(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

export function parseMonth(month: string): { year: number; month: number; startMs: number; endMs: number } | null {
  const match = MONTH_RE.exec(month.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  return {
    year,
    month: monthNum,
    startMs: Date.UTC(year, monthNum - 1, 1),
    endMs: Date.UTC(year, monthNum, 1),
  };
}

function outcomePriority(outcome: UsageRecord["outcome"]): number {
  return outcome === "closed" ? 1 : 2;
}

function shouldReplaceUsage(existing: UsageRecord, candidate: UsageRecord): boolean {
  const ep = outcomePriority(existing.outcome);
  const cp = outcomePriority(candidate.outcome);
  if (cp !== ep) return cp > ep;
  const ee = Date.parse(existing.endedAt);
  const ce = Date.parse(candidate.endedAt);
  if (Number.isFinite(ee) && Number.isFinite(ce) && ce !== ee) return ce > ee;
  return candidate.durationMs >= existing.durationMs;
}

export function collapseUsageRecords(records: readonly UsageRecord[]): UsageRecord[] {
  const bySession = new Map<string, UsageRecord>();
  for (const record of records) {
    const existing = bySession.get(record.sessionId);
    if (!existing || shouldReplaceUsage(existing, record)) {
      bySession.set(record.sessionId, record);
    }
  }
  const deduped = [...bySession.values()];
  const terminalEphemeral = deduped.filter(
    (r) => r.mode === "ephemeral" && (r.outcome === "destroyed" || r.outcome === "reaped"),
  );
  return deduped.filter((r) => {
    if (r.mode !== "ephemeral" || r.outcome !== "closed") return true;
    const rStart = Date.parse(r.startedAt);
    const rEnd = Date.parse(r.endedAt);
    if (!Number.isFinite(rStart) || !Number.isFinite(rEnd)) return true;
    return !terminalEphemeral.some((t) => {
      if (t.sessionId === r.sessionId) return false;
      if (t.provider !== r.provider || t.machineId !== r.machineId) return false;
      const tStart = Date.parse(t.startedAt);
      const tEnd = Date.parse(t.endedAt);
      if (!Number.isFinite(tStart) || !Number.isFinite(tEnd)) return false;
      return Math.abs(tStart - rStart) <= 5_000 && tEnd >= rEnd;
    });
  });
}

function overlapDurationMs(record: UsageRecord, window: { startMs: number; endMs: number }): number | undefined {
  const startMs = Date.parse(record.startedAt);
  const endMs = Date.parse(record.endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined;
  const effectiveEnd = Math.max(startMs, endMs);
  if (effectiveEnd === startMs) {
    return startMs >= window.startMs && startMs < window.endMs ? 0 : undefined;
  }
  const clippedStart = Math.max(startMs, window.startMs);
  const clippedEnd = Math.min(effectiveEnd, window.endMs);
  if (clippedEnd <= clippedStart) return undefined;
  return clippedEnd - clippedStart;
}

function activeSessionToUsageRecord(active: ActiveSession, nowMs: number): UsageRecord {
  const startedMs = Date.parse(active.startedAt);
  let expiresMs = active.expiresAt ? Date.parse(active.expiresAt) : Number.NaN;
  if (
    !Number.isFinite(expiresMs) &&
    Number.isFinite(startedMs) &&
    active.lifetimeMinutes !== undefined &&
    active.lifetimeMinutes > 0
  ) {
    expiresMs = startedMs + Math.round(active.lifetimeMinutes * 60_000);
  }
  const cappedMs = Number.isFinite(expiresMs) ? Math.min(nowMs, expiresMs) : nowMs;
  const endedMs = Number.isFinite(startedMs) ? Math.max(startedMs, cappedMs) : cappedMs;
  const durationMs = Number.isFinite(startedMs) ? Math.max(0, Math.round(endedMs - startedMs)) : 0;
  const multiplier =
    active.billingMultiplier !== undefined && Number.isFinite(active.billingMultiplier) && active.billingMultiplier > 0
      ? active.billingMultiplier
      : 1;
  const hours = durationMs / 3_600_000;
  const def = DEFAULT_PROVIDER_BUDGETS[active.provider];
  return {
    version: 1,
    sessionId: active.sessionId,
    provider: active.provider,
    machineId: active.machineId,
    purpose: active.purpose,
    mode: active.mode,
    outcome: "closed",
    startedAt: active.startedAt,
    endedAt: new Date(endedMs).toISOString(),
    durationMs,
    ...(active.billingMultiplier !== undefined ? { billingMultiplier: active.billingMultiplier } : {}),
    units: {
      machineMinutes: roundTo((durationMs / 60_000) * multiplier, 4),
      phoneHours: active.purpose === "phone" ? roundTo(hours, 6) : 0,
      ...(def?.vcpus !== undefined ? { vcpuHours: roundTo(hours * def.vcpus, 6) } : {}),
      ...(def?.usdPerHour !== undefined ? { estimatedUsd: roundTo(hours * def.usdPerHour, 6) } : {}),
    },
  };
}

function resolveBudget(provider: string, policy?: ControlPlanePolicy): {
  budget: ProviderBudget | undefined;
  override: ProviderBudget | undefined;
} {
  const defaults = DEFAULT_PROVIDER_BUDGETS[provider];
  const override = policy?.budgets?.[provider];
  if (!defaults && !override) return { budget: undefined, override: undefined };
  return {
    override,
    budget: {
      ...defaults,
      ...override,
      warnAt: override?.warnAt ?? policy?.warnAt ?? defaults?.warnAt ?? DEFAULT_WARN_AT,
    },
  };
}

function mergedPlans(policy?: ControlPlanePolicy): Record<string, ProviderBudget> {
  const plans: Record<string, ProviderBudget> = { ...DEFAULT_PROVIDER_BUDGETS };
  for (const [name, budget] of Object.entries(policy?.budgets ?? {})) {
    plans[name] = { ...plans[name], ...budget };
  }
  return plans;
}

function formatBudgetAmount(value: number, unit: BudgetUnit): string {
  switch (unit) {
    case "usd":
      return `$${value.toFixed(2)}`;
    case "vcpuHours":
      return `${value.toFixed(1)} vCPU-h`;
    case "phoneHours":
      return `${value.toFixed(2)} phone-h`;
    case "machineMinutes":
      return `${value.toFixed(1)}m`;
  }
}

function formatBudgetLimit(value: number, unit: BudgetUnit): string {
  switch (unit) {
    case "usd":
      return `$${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2)}`;
    case "vcpuHours":
      return `${Number.isInteger(value) ? value : value.toFixed(1)} vCPU-h`;
    case "phoneHours":
      return `${Number.isInteger(value) ? value : value.toFixed(2)} phone-h`;
    case "machineMinutes":
      return `${Number.isInteger(value) ? value : value.toFixed(1)}m`;
  }
}

function formatBudgetProgress(used: number, limit: number, unit: BudgetUnit): string {
  switch (unit) {
    case "usd":
      return `$${used.toFixed(2)} / ${formatBudgetLimit(limit, unit)}`;
    case "vcpuHours":
      return `${used.toFixed(1)} / ${formatBudgetLimit(limit, unit)}`;
    case "phoneHours":
      return `${used.toFixed(2)} / ${formatBudgetLimit(limit, unit)}`;
    case "machineMinutes":
      return `${used.toFixed(1)} / ${formatBudgetLimit(limit, unit)}`;
  }
}

function extractSnippet(text: string, needle: string): string {
  const cleaned = text
    .replace(ANSI_STRIP_RE, "")
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[[^\]]+\] \S* /, "")
    .replace(/\s+/g, " ")
    .trim();
  const idx = cleaned.toLowerCase().indexOf(needle);
  if (idx < 0) return cleaned.slice(0, 160);
  const start = Math.max(0, idx - 48);
  const end = Math.min(cleaned.length, idx + needle.length + 96);
  return `${start > 0 ? "…" : ""}${cleaned.slice(start, end)}${end < cleaned.length ? "…" : ""}`;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isExecution(purpose: string): boolean {
  return purpose === "check" || purpose === "run";
}

export interface IngestResult {
  deduplicated: boolean;
  runs: number;
  steps: number;
  logs: number;
  r2OffloadedLogs: number;
  usage: number;
  activeSessions: number;
  snapshotHealth: number;
  reusablePhones: number;
  leases: number;
}

export interface StoreOptions {
  inlineLogChunkBytes?: number;
  maxInlineRunLogBytes?: number;
  r2Logs?: LogObjectStore;
  controllerHookConfigured?: boolean;
}

export class ControlPlaneStore {
  private readonly inlineLogChunkBytes: number;
  private readonly maxInlineRunLogBytes: number;
  private readonly r2Logs: LogObjectStore | undefined;
  private readonly controllerHookConfigured: boolean;

  constructor(
    private readonly sql: SqlEngine,
    options: StoreOptions = {},
  ) {
    this.inlineLogChunkBytes = options.inlineLogChunkBytes ?? DEFAULT_INLINE_LOG_CHUNK_BYTES;
    this.maxInlineRunLogBytes = options.maxInlineRunLogBytes ?? DEFAULT_MAX_INLINE_RUN_LOG_BYTES;
    this.r2Logs = options.r2Logs;
    this.controllerHookConfigured = Boolean(options.controllerHookConfigured);
    for (const stmt of SCHEMA_STATEMENTS) {
      this.sql.exec(stmt);
    }
  }

  recordHeartbeat(
    hostId: string,
    registration: HostRegistration | undefined,
    input: HostHeartbeatInput,
    nowMs: number = Date.now(),
  ): { host: HostStatus; pendingActions: { kind: "reap"; hookId: string }[] } {
    const label = sanitizeId(input.label ?? registration?.label ?? hostId, hostId, 128);
    const mode: HostMode = input.mode ?? registration?.mode ?? "laptop";
    const workspaceName = input.workspaceName ?? registration?.workspaceName ?? null;
    const version = input.version ? sanitizeId(input.version, "", 64) : null;
    const projects = Array.isArray(input.projects)
      ? input.projects.slice(0, 64).map((p) => redactText(String(p)).slice(0, 256))
      : [];
    const maxPhones =
      typeof input.maxPhones === "number" && Number.isSafeInteger(input.maxPhones) && input.maxPhones > 0
        ? Math.min(input.maxPhones, 100)
        : 1;
    const capabilities = Array.isArray(input.capabilities)
      ? input.capabilities.slice(0, 32).map((c) => sanitizeId(String(c), "", 64)).filter(Boolean)
      : null;

    this.sql.exec(
      `INSERT INTO hosts(id, label, mode, version, workspace_name, projects_json, max_phones, capabilities_json, last_seen_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         label=excluded.label,
         mode=excluded.mode,
         version=COALESCE(excluded.version, hosts.version),
         workspace_name=COALESCE(excluded.workspace_name, hosts.workspace_name),
         projects_json=excluded.projects_json,
         max_phones=excluded.max_phones,
         capabilities_json=COALESCE(excluded.capabilities_json, hosts.capabilities_json),
         last_seen_at=excluded.last_seen_at`,
      hostId,
      label,
      mode,
      version,
      workspaceName,
      JSON.stringify(projects),
      maxPhones,
      capabilities ? JSON.stringify(capabilities) : null,
      nowMs,
    );

    // Renew active phone slot leases held by this live host so healthy long-running phones stay reserved.
    this.sql.exec(
      `UPDATE phone_slots SET expires_at=? WHERE host_id=? AND expires_at>?`,
      nowMs + PHONE_SLOT_TTL_MS,
      hostId,
      nowMs,
    );

    // Surface any dispatched reap hooks targeting this host (or "all") declaratively.
    const reapRows = this.sql
      .exec(
        `SELECT id FROM scheduled_hooks
         WHERE kind='reap' AND status='dispatched' AND (target=? OR target='all')
         ORDER BY due_at ASC LIMIT 10`,
        hostId,
      )
      .toArray();
    const pendingActions: { kind: "reap"; hookId: string }[] = [];
    for (const row of reapRows) {
      if (typeof row.id === "string") {
        pendingActions.push({ kind: "reap", hookId: row.id });
        this.sql.exec(
          `UPDATE scheduled_hooks SET status='completed', updated_at=? WHERE id=? AND target=?`,
          nowMs,
          row.id,
          hostId,
        );
      }
    }

    const host = this.listHosts(registration ? [registration] : [], nowMs).find((h) => h.id === hostId);
    return {
      host: host ?? {
        id: hostId,
        label,
        mode,
        ...(version ? { version } : {}),
        ...(workspaceName ? { workspaceName } : {}),
        projects,
        maxPhones,
        activeRuns: 0,
        activePhones: 0,
        lastSeenAt: nowMs,
        online: true,
        staleAfterMs: HOST_STALE_AFTER_MS,
        ...(capabilities ? { capabilities } : {}),
      },
      pendingActions,
    };
  }

  listHosts(registered: readonly HostRegistration[] = [], nowMs: number = Date.now()): HostStatus[] {
    this.pruneExpiredSlots(nowMs);
    const dbRows = this.sql.exec("SELECT * FROM hosts").toArray();
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of dbRows) {
      if (typeof row.id === "string") byId.set(row.id, row);
    }

    const runCounts = new Map<string, number>();
    for (const row of this.sql.exec("SELECT host_id, COUNT(*) AS cnt FROM runs WHERE ended IS NULL GROUP BY host_id").toArray()) {
      if (typeof row.host_id === "string") runCounts.set(row.host_id, Number(row.cnt ?? 0));
    }

    const phoneCounts = new Map<string, number>();
    for (const row of this.sql.exec("SELECT host_id, COUNT(*) AS cnt FROM phone_slots WHERE expires_at>? GROUP BY host_id", nowMs).toArray()) {
      if (typeof row.host_id === "string") phoneCounts.set(row.host_id, Number(row.cnt ?? 0));
    }

    const allIds = new Set<string>([...registered.map((r) => r.id), ...byId.keys()]);
    const regMap = new Map(registered.map((r) => [r.id, r]));
    const hosts: HostStatus[] = [];

    for (const id of [...allIds].sort()) {
      const row = byId.get(id);
      const reg = regMap.get(id);
      const lastSeenAt = Number(row?.last_seen_at ?? 0);
      const online = lastSeenAt > 0 && nowMs - lastSeenAt <= HOST_STALE_AFTER_MS;
      let projects: string[] = [];
      if (typeof row?.projects_json === "string") {
        try {
          const parsed = JSON.parse(row.projects_json);
          if (Array.isArray(parsed)) projects = parsed.filter((p): p is string => typeof p === "string");
        } catch {
          projects = [];
        }
      }
      let capabilities: string[] | undefined;
      if (typeof row?.capabilities_json === "string") {
        try {
          const parsed = JSON.parse(row.capabilities_json);
          if (Array.isArray(parsed)) capabilities = parsed.filter((c): c is string => typeof c === "string");
        } catch {
          capabilities = undefined;
        }
      }
      const version = typeof row?.version === "string" && row.version ? row.version : undefined;
      const workspaceName =
        (typeof row?.workspace_name === "string" && row.workspace_name) || reg?.workspaceName || undefined;
      hosts.push({
        id,
        label: (typeof row?.label === "string" && row.label) || reg?.label || id,
        mode: ((typeof row?.mode === "string" && row.mode) || reg?.mode || "laptop") as HostMode,
        ...(version ? { version } : {}),
        ...(workspaceName ? { workspaceName } : {}),
        projects,
        maxPhones: Number(row?.max_phones ?? 1),
        activeRuns: runCounts.get(id) ?? 0,
        activePhones: phoneCounts.get(id) ?? 0,
        lastSeenAt,
        online,
        staleAfterMs: HOST_STALE_AFTER_MS,
        ...(capabilities ? { capabilities } : {}),
      });
    }
    return hosts;
  }

  async ingestBatch(
    hostId: string,
    batch: IngestBatch,
    idempotencyKey?: string,
    nowMs: number = Date.now(),
  ): Promise<IngestResult> {
    if (idempotencyKey) {
      const existing = this.sql
        .exec("SELECT response_json FROM idempotency_keys WHERE host_id=? AND key=?", hostId, idempotencyKey)
        .toArray()[0];
      if (existing && typeof existing.response_json === "string") {
        try {
          const parsed = JSON.parse(existing.response_json) as IngestResult;
          return { ...parsed, deduplicated: true };
        } catch {
          // Fall through if corrupted
        }
      }
    }

    // Ensure host row exists even if ingest arrives before the first heartbeat.
    this.sql.exec(
      `INSERT INTO hosts(id, label, mode, last_seen_at) VALUES(?, ?, 'laptop', ?)
       ON CONFLICT(id) DO UPDATE SET last_seen_at=MAX(hosts.last_seen_at, excluded.last_seen_at)`,
      hostId,
      hostId,
      nowMs,
    );

    const result: IngestResult = {
      deduplicated: false,
      runs: 0,
      steps: 0,
      logs: 0,
      r2OffloadedLogs: 0,
      usage: 0,
      activeSessions: 0,
      snapshotHealth: 0,
      reusablePhones: 0,
      leases: 0,
    };

    for (const run of batch.runs ?? []) {
      const cleanId = sanitizeId(run.id, "", 128);
      if (!cleanId) continue;
      // Protect against cross-host overwrite of another host's run id.
      const existingOwner = this.sql.exec("SELECT host_id FROM runs WHERE id=?", cleanId).toArray()[0];
      if (existingOwner && existingOwner.host_id !== hostId) continue;

      const metadata = {
        id: cleanId,
        host: hostId,
        root: redactText(run.root).slice(0, 512),
        project: redactText(run.project).slice(0, 256),
        branch: redactText(run.branch ?? "").slice(0, 256),
        sha: sanitizeId(run.sha ?? "", "", 64),
        tool: sanitizeId(run.tool, "unknown", 128),
        pid: typeof run.pid === "number" && Number.isSafeInteger(run.pid) ? run.pid : 0,
        cancellable: false,
        started: run.started,
        ...(run.ended !== undefined ? { ended: run.ended } : {}),
        status: sanitizeId(run.status, "running", 32),
        ...(run.provider ? { provider: sanitizeId(run.provider, "", 64) } : {}),
        ...(run.machine ? { machine: sanitizeId(run.machine, "", 128) } : {}),
        ...(run.owned !== undefined ? { owned: Boolean(run.owned) } : {}),
        ...(run.files !== undefined ? { files: run.files } : {}),
        ...(run.bytes !== undefined ? { bytes: run.bytes } : {}),
        ...(run.details ? { details: redactUnknown(run.details) as Record<string, unknown> } : {}),
      };
      this.sql.exec(
        `INSERT INTO runs(id, host_id, scope, root, project, started, ended, status, tool, provider, metadata_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope=excluded.scope,
           root=excluded.root,
           project=excluded.project,
           started=MIN(runs.started, excluded.started),
           ended=COALESCE(excluded.ended, runs.ended),
           status=excluded.status,
           tool=excluded.tool,
           provider=COALESCE(excluded.provider, runs.provider),
           metadata_json=excluded.metadata_json,
           updated_at=excluded.updated_at`,
        cleanId,
        hostId,
        sanitizeId(run.scope ?? "", "", 128),
        metadata.root,
        metadata.project,
        run.started,
        run.ended ?? null,
        metadata.status,
        metadata.tool,
        metadata.provider ?? null,
        JSON.stringify(metadata),
        nowMs,
      );
      if (run.stages?.length) {
        for (let i = 0; i < run.stages.length; i++) {
          const st = run.stages[i];
          if (!st) continue;
          const seqKey = `run-stage-${st.at}-${i}`;
          this.sql.exec(
            `INSERT OR REPLACE INTO steps(run_id, host_id, seq_key, at, name, duration_ms, status)
             VALUES(?, ?, ?, ?, ?, ?, ?)`,
            cleanId,
            hostId,
            seqKey,
            st.at,
            redactText(st.name).slice(0, 200),
            st.durationMs ?? null,
            st.status ? sanitizeId(st.status, "", 32) : null,
          );
        }
      }
      result.runs += 1;
    }

    for (const step of batch.steps ?? []) {
      const cleanRunId = sanitizeId(step.runId, "", 128);
      const cleanSeq = sanitizeId(step.seqKey, "", 128);
      if (!cleanRunId || !cleanSeq) continue;
      const existingOwner = this.sql.exec("SELECT host_id FROM runs WHERE id=?", cleanRunId).toArray()[0];
      if (existingOwner && existingOwner.host_id !== hostId) continue;
      this.sql.exec(
        `INSERT OR REPLACE INTO steps(run_id, host_id, seq_key, at, name, duration_ms, status)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
        cleanRunId,
        hostId,
        cleanSeq,
        step.at,
        redactText(step.name).slice(0, 200),
        step.durationMs ?? null,
        step.status ? sanitizeId(step.status, "", 32) : null,
      );
      result.steps += 1;
    }

    for (const chunk of batch.logs ?? []) {
      const cleanRunId = sanitizeId(chunk.runId, "", 128);
      const cleanChunkId = sanitizeId(chunk.chunkId, "", 128);
      if (!cleanRunId || !cleanChunkId) continue;
      const existingOwner = this.sql.exec("SELECT host_id FROM runs WHERE id=?", cleanRunId).toArray()[0];
      if (existingOwner && existingOwner.host_id !== hostId) continue;
      const already = this.sql
        .exec("SELECT 1 FROM logs WHERE run_id=? AND chunk_id=?", cleanRunId, cleanChunkId)
        .toArray()[0];
      if (already) continue;

      const cleanText = redactText(chunk.text);
      const byteLength = utf8ByteLength(cleanText);
      const cleanStream = sanitizeId(chunk.stream || "stdout", "stdout", 32);
      const cleanStep = redactText(chunk.step || "").slice(0, 128);

      let r2Key: string | null = null;
      let storedText = cleanText;
      if (this.r2Logs) {
        const inlineRow = this.sql
          .exec("SELECT COALESCE(SUM(LENGTH(text)), 0) AS bytes FROM logs WHERE run_id=? AND r2_key IS NULL", cleanRunId)
          .toArray()[0];
        const currentInlineBytes = Number(inlineRow?.bytes ?? 0);
        if (byteLength > this.inlineLogChunkBytes || currentInlineBytes + byteLength > this.maxInlineRunLogBytes) {
          r2Key = `logs/${cleanRunId}/${cleanChunkId}.txt`;
          await this.r2Logs.put(r2Key, cleanText);
          // Keep a compact searchable preview in SQLite while full chunk lives in R2.
          storedText = cleanText.slice(0, 2048);
          result.r2OffloadedLogs += 1;
        }
      }

      this.sql.exec(
        `INSERT OR IGNORE INTO logs(run_id, host_id, chunk_id, stream, step, offset, byte_length, text, r2_key)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        cleanRunId,
        hostId,
        cleanChunkId,
        cleanStream,
        cleanStep,
        chunk.offset,
        byteLength,
        storedText,
        r2Key,
      );
      result.logs += 1;
    }

    for (const rec of batch.usage ?? []) {
      const cleanSessionId = sanitizeId(rec.sessionId, "", 128);
      if (!cleanSessionId) continue;
      const sanitized: UsageRecord = {
        version: 1,
        sessionId: cleanSessionId,
        provider: sanitizeId(rec.provider, "unknown", 64),
        machineId: sanitizeId(rec.machineId, "unknown", 128),
        purpose: sanitizeId(rec.purpose, "session", 64),
        mode: rec.mode === "persistent" ? "persistent" : "ephemeral",
        outcome: rec.outcome === "destroyed" || rec.outcome === "reaped" ? rec.outcome : "closed",
        startedAt: rec.startedAt,
        endedAt: rec.endedAt,
        durationMs: Math.max(0, Math.round(rec.durationMs)),
        ...(rec.billingMultiplier !== undefined && Number.isFinite(rec.billingMultiplier) && rec.billingMultiplier > 0
          ? { billingMultiplier: rec.billingMultiplier }
          : {}),
        units: {
          machineMinutes: Math.max(0, rec.units.machineMinutes),
          phoneHours: Math.max(0, rec.units.phoneHours),
          ...(rec.units.vcpuHours !== undefined ? { vcpuHours: Math.max(0, rec.units.vcpuHours) } : {}),
          ...(rec.units.estimatedUsd !== undefined ? { estimatedUsd: Math.max(0, rec.units.estimatedUsd) } : {}),
        },
      };
      const existing = this.sql
        .exec("SELECT record_json FROM usage_records WHERE session_id=?", cleanSessionId)
        .toArray()[0];
      if (existing && typeof existing.record_json === "string") {
        try {
          const prev = JSON.parse(existing.record_json) as UsageRecord;
          if (!shouldReplaceUsage(prev, sanitized)) continue;
        } catch {
          // Overwrite malformed row
        }
      }
      this.sql.exec(
        `INSERT INTO usage_records(session_id, host_id, provider, machine_id, purpose, mode, outcome, started_at, ended_at, duration_ms, record_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           host_id=excluded.host_id,
           provider=excluded.provider,
           machine_id=excluded.machine_id,
           purpose=excluded.purpose,
           mode=excluded.mode,
           outcome=excluded.outcome,
           started_at=excluded.started_at,
           ended_at=excluded.ended_at,
           duration_ms=excluded.duration_ms,
           record_json=excluded.record_json,
           updated_at=excluded.updated_at`,
        sanitized.sessionId,
        hostId,
        sanitized.provider,
        sanitized.machineId,
        sanitized.purpose,
        sanitized.mode,
        sanitized.outcome,
        sanitized.startedAt,
        sanitized.endedAt,
        sanitized.durationMs,
        JSON.stringify(sanitized),
        nowMs,
      );
      if (sanitized.outcome !== "closed") {
        this.sql.exec(
          "DELETE FROM active_sessions WHERE host_id=? AND session_id=?",
          hostId,
          sanitized.sessionId,
        );
        this.sql.exec("DELETE FROM budget_reservations WHERE id=? AND host_id=?", sanitized.sessionId, hostId);
      }
      result.usage += 1;
    }

    if (batch.replaceActiveSessions) {
      this.sql.exec("DELETE FROM active_sessions WHERE host_id=?", hostId);
    }
    for (const active of batch.activeSessions ?? []) {
      const cleanSessionId = sanitizeId(active.sessionId, "", 128);
      if (!cleanSessionId) continue;
      const sanitized: ActiveSession = {
        version: 1,
        sessionId: cleanSessionId,
        provider: sanitizeId(active.provider, "unknown", 64),
        machineId: sanitizeId(active.machineId, "unknown", 128),
        purpose: sanitizeId(active.purpose, "session", 64),
        mode: active.mode === "persistent" ? "persistent" : "ephemeral",
        startedAt: active.startedAt,
        ...(active.estimatedMinutes !== undefined ? { estimatedMinutes: active.estimatedMinutes } : {}),
        ...(active.lifetimeMinutes !== undefined ? { lifetimeMinutes: active.lifetimeMinutes } : {}),
        ...(active.expiresAt !== undefined ? { expiresAt: active.expiresAt } : {}),
        ...(active.billingMultiplier !== undefined ? { billingMultiplier: active.billingMultiplier } : {}),
        ...(active.needsReap !== undefined ? { needsReap: Boolean(active.needsReap) } : {}),
        ...(active.destroyFailedAt !== undefined ? { destroyFailedAt: active.destroyFailedAt } : {}),
        ...(active.destroyError !== undefined ? { destroyError: redactText(active.destroyError).slice(0, 256) } : {}),
      };
      this.sql.exec(
        `INSERT OR REPLACE INTO active_sessions(host_id, provider, machine_id, session_id, record_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
        hostId,
        sanitized.provider,
        sanitized.machineId,
        sanitized.sessionId,
        JSON.stringify(sanitized),
        nowMs,
      );
      this.sql.exec("DELETE FROM budget_reservations WHERE id=? AND host_id=?", sanitized.sessionId, hostId);
      result.activeSessions += 1;
    }

    for (const snap of batch.snapshotHealth ?? []) {
      const provider = sanitizeId(snap.provider, "", 64);
      const snapshot = sanitizeId(snap.snapshot, "", 128);
      if (!provider || !snapshot) continue;
      const sanitized = {
        provider,
        snapshot,
        snapshotId: sanitizeId(snap.snapshotId ?? "", "", 128),
        consecutiveFailures: Math.max(0, Math.round(snap.consecutiveFailures ?? 0)),
        rebuildAttempts: Math.max(0, Math.round(snap.rebuildAttempts ?? 0)),
        ...(snap.lastSuccessAt ? { lastSuccessAt: snap.lastSuccessAt } : {}),
        ...(snap.lastFailureAt ? { lastFailureAt: snap.lastFailureAt } : {}),
        ...(snap.lastError ? { lastError: redactText(snap.lastError).slice(0, 256) } : {}),
      };
      this.sql.exec(
        `INSERT OR REPLACE INTO snapshot_health(host_id, provider, snapshot, record_json, updated_at)
         VALUES(?, ?, ?, ?, ?)`,
        hostId,
        provider,
        snapshot,
        JSON.stringify(sanitized),
        nowMs,
      );
      result.snapshotHealth += 1;
    }

    for (const phone of batch.reusablePhones ?? []) {
      const machineId = sanitizeId(phone.machineId, "", 128);
      const provider = sanitizeId(phone.provider, "", 64);
      if (!machineId || !provider) continue;
      const sanitized = {
        machineId,
        provider,
        scope: sanitizeId(phone.scope ?? "", "", 128),
        status: sanitizeId(phone.status ?? "unknown", "unknown", 32),
        reuseCount: Math.max(0, Math.round(phone.reuseCount ?? 0)),
        maxReuses: Math.max(0, Math.round(phone.maxReuses ?? 0)),
        ...(phone.expiresAt ? { expiresAt: phone.expiresAt } : {}),
      };
      this.sql.exec(
        `INSERT OR REPLACE INTO reusable_phones(host_id, machine_id, provider, record_json, updated_at)
         VALUES(?, ?, ?, ?, ?)`,
        hostId,
        machineId,
        provider,
        JSON.stringify(sanitized),
        nowMs,
      );
      result.reusablePhones += 1;
    }

    for (const lease of batch.leases ?? []) {
      const runId = sanitizeId(lease.run, "", 128);
      if (!runId) continue;
      this.sql.exec(
        `INSERT OR REPLACE INTO leases(run_id, host_id, state, ahead, updated) VALUES(?, ?, ?, ?, ?)`,
        runId,
        hostId,
        sanitizeId(lease.state, "unknown", 32),
        lease.ahead ?? null,
        lease.updated,
      );
      result.leases += 1;
    }

    if (idempotencyKey) {
      this.sql.exec(
        `INSERT OR REPLACE INTO idempotency_keys(key, host_id, created_at, response_json) VALUES(?, ?, ?, ?)`,
        idempotencyKey,
        hostId,
        nowMs,
        JSON.stringify(result),
      );
    }

    return result;
  }

  private pruneExpiredReservations(nowMs: number): void {
    this.sql.exec("DELETE FROM budget_reservations WHERE expires_at<=?", nowMs);
  }

  private pruneExpiredSlots(nowMs: number): void {
    this.sql.exec("DELETE FROM phone_slots WHERE expires_at<=?", nowMs);
  }

  reserveBudget(
    hostId: string,
    input: BudgetReserveRequest,
    policy: ControlPlanePolicy,
    nowMs: number = Date.now(),
  ): BudgetReserveResponse {
    this.pruneExpiredReservations(nowMs);
    const sessionId = sanitizeId(input.sessionId, "", 128);
    const provider = sanitizeId(input.provider, "unknown", 64);
    const purpose = sanitizeId(input.purpose, "session", 64);
    const estimatedMinutes = input.estimatedMinutes;
    const billingMultiplier =
      input.billingMultiplier !== undefined && Number.isFinite(input.billingMultiplier) && input.billingMultiplier > 0
        ? input.billingMultiplier
        : 1;
    const expiresAt = nowMs + BUDGET_RESERVATION_TTL_MS;

    // Idempotent renewal if same host re-sends the same sessionId.
    const existing = this.sql
      .exec("SELECT host_id FROM budget_reservations WHERE id=?", sessionId)
      .toArray()[0];
    if (existing) {
      if (existing.host_id !== hostId) {
        return {
          admitted: false,
          reservationId: sessionId,
          expiresAt: nowMs,
          reason: "Reservation id belongs to another host.",
        };
      }
      this.sql.exec("UPDATE budget_reservations SET expires_at=? WHERE id=? AND host_id=?", expiresAt, sessionId, hostId);
      return { admitted: true, reservationId: sessionId, expiresAt };
    }

    const pendingRows = this.sql
      .exec(
        `SELECT id, provider, purpose, estimated_minutes, billing_multiplier, created_at, expires_at
         FROM budget_reservations WHERE expires_at>?`,
        nowMs,
      )
      .toArray();

    const activeRows = this.sql.exec("SELECT record_json FROM active_sessions").toArray();
    const activeSessions: ActiveSession[] = [];
    for (const row of activeRows) {
      if (typeof row.record_json === "string") {
        try {
          activeSessions.push(JSON.parse(row.record_json) as ActiveSession);
        } catch {
          // skip malformed
        }
      }
    }

    if (isExecution(purpose)) {
      const limit = policy.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
      const pendingExec = pendingRows.filter((r) => isExecution(String(r.purpose ?? ""))).length;
      const activeExec = activeSessions.filter(
        (s) => isExecution(s.purpose) && (!s.expiresAt || Date.parse(s.expiresAt) > nowMs),
      ).length;
      if (pendingExec + activeExec >= limit) {
        return {
          admitted: false,
          reservationId: sessionId,
          expiresAt: nowMs,
          reason: `Global concurrent check/run limit reached (${limit}).`,
        };
      }
    }

    let warning: string | undefined;
    const { budget, override } = resolveBudget(provider, policy);
    if (budget?.unit && budget.limit !== undefined && budget.limit > 0) {
      const monthStr = currentUtcMonth(nowMs);
      const monthWindow = parseMonth(monthStr);
      if (monthWindow) {
        const usageRows = this.sql
          .exec("SELECT record_json FROM usage_records WHERE provider=?", provider)
          .toArray();
        const records: UsageRecord[] = [];
        for (const row of usageRows) {
          if (typeof row.record_json === "string") {
            try {
              records.push(JSON.parse(row.record_json) as UsageRecord);
            } catch {
              // ignore
            }
          }
        }
        const estimates = new Map<string, number>();
        for (const session of activeSessions) {
          if (session.provider !== provider) continue;
          records.push(activeSessionToUsageRecord(session, nowMs));
          if (session.estimatedMinutes !== undefined) {
            const prior = Math.max(0, monthWindow.startMs - Date.parse(session.startedAt)) / 60_000;
            estimates.set(session.sessionId, Math.max(0, session.estimatedMinutes - prior));
          }
        }

        const unit = budget.unit;
        const limit = budget.limit;
        const amount = (p: string, minutes: number, mult = 1, rec?: UsageRecord) => {
          const ratio = rec?.durationMs ? (minutes * 60_000) / rec.durationMs : 0;
          switch (unit) {
            case "machineMinutes":
              return minutes * mult;
            case "phoneHours":
              return p === "phone" ? minutes / 60 : 0;
            case "vcpuHours":
              return override?.vcpus === undefined && rec?.units.vcpuHours !== undefined
                ? rec.units.vcpuHours * ratio
                : (minutes * (budget.vcpus ?? 1)) / 60;
            case "usd":
              return override?.usdPerHour === undefined && rec?.units.estimatedUsd !== undefined
                ? rec.units.estimatedUsd * ratio
                : (minutes * (budget.usdPerHour ?? 0)) / 60;
          }
        };

        let used = 0;
        for (const rec of collapseUsageRecords(records)) {
          const elapsed = overlapDurationMs(rec, monthWindow);
          if (elapsed === undefined) continue;
          const floor = rec.outcome === "closed" ? (estimates.get(rec.sessionId) ?? 0) : 0;
          used += amount(
            rec.purpose,
            Math.max(floor, elapsed / 60_000),
            rec.billingMultiplier,
            floor ? undefined : rec,
          );
        }
        for (const row of pendingRows) {
          if (row.provider !== provider) continue;
          const createdAt = Number(row.created_at ?? nowMs);
          const est = Number(row.estimated_minutes ?? 0);
          const mult = Number(row.billing_multiplier ?? 1);
          const prior = Math.max(0, monthWindow.startMs - createdAt) / 60_000;
          const elapsed = (nowMs - createdAt) / 60_000;
          used += amount(String(row.purpose ?? ""), Math.max(est, elapsed) - prior, mult);
        }
        const projected = used + amount(purpose, estimatedMinutes, billingMultiplier);
        if (used >= limit || projected - limit > Number.EPSILON * limit * 4) {
          const reason = `Global monthly budget exhausted for ${provider}. Projected ${unit}: ${Number(projected.toPrecision(8))} of ${limit}.`;
          if (policy.enforce !== "warn") {
            return { admitted: false, reservationId: sessionId, expiresAt: nowMs, reason };
          }
          warning = reason;
        } else if (projected >= limit * (budget.warnAt ?? DEFAULT_WARN_AT)) {
          warning = `${provider} global projected monthly usage is ${formatBudgetProgress(projected, limit, unit)}.`;
        }
      }
    }

    this.sql.exec(
      `INSERT INTO budget_reservations(id, host_id, provider, purpose, estimated_minutes, billing_multiplier, created_at, expires_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      hostId,
      provider,
      purpose,
      estimatedMinutes,
      billingMultiplier,
      nowMs,
      expiresAt,
    );

    return {
      admitted: true,
      reservationId: sessionId,
      expiresAt,
      ...(warning ? { warning } : {}),
    };
  }

  renewBudget(hostId: string, reservationId: string, nowMs: number = Date.now()): { renewed: boolean; expiresAt: number } {
    this.pruneExpiredReservations(nowMs);
    const expiresAt = nowMs + BUDGET_RESERVATION_TTL_MS;
    const row = this.sql
      .exec("SELECT id FROM budget_reservations WHERE id=? AND host_id=? AND expires_at>?", reservationId, hostId, nowMs)
      .toArray()[0];
    if (!row) return { renewed: false, expiresAt: nowMs };
    this.sql.exec("UPDATE budget_reservations SET expires_at=? WHERE id=? AND host_id=?", expiresAt, reservationId, hostId);
    return { renewed: true, expiresAt };
  }

  releaseBudget(hostId: string, reservationId: string): { released: boolean } {
    const existing = this.sql
      .exec("SELECT id FROM budget_reservations WHERE id=? AND host_id=?", reservationId, hostId)
      .toArray()[0];
    if (!existing) return { released: false };
    this.sql.exec("DELETE FROM budget_reservations WHERE id=? AND host_id=?", reservationId, hostId);
    return { released: true };
  }

  reservePhoneSlot(
    hostId: string,
    input: PhoneSlotReserveRequest,
    maxPhones: number,
    nowMs: number = Date.now(),
  ): PhoneSlotReserveResponse {
    this.pruneExpiredSlots(nowMs);
    const reservationId = sanitizeId(input.reservationId, "", 128);
    const ttlMs = Math.min(Math.max(input.ttlMs ?? PHONE_SLOT_TTL_MS, 60_000), 4 * 60 * 60_000);
    const expiresAt = nowMs + ttlMs;
    const root = redactText(input.root).slice(0, 512);
    const phoneId = input.phoneId ? sanitizeId(input.phoneId, "", 128) : null;

    const existing = this.sql
      .exec("SELECT host_id FROM phone_slots WHERE reservation_id=?", reservationId)
      .toArray()[0];
    if (existing) {
      if (existing.host_id !== hostId) {
        const count = this.activePhoneCount(nowMs);
        return {
          admitted: false,
          reservationId,
          expiresAt: nowMs,
          activePhones: count,
          maxPhones,
          reason: "Phone reservation id belongs to another host.",
        };
      }
      this.sql.exec(
        "UPDATE phone_slots SET expires_at=?, phone_id=COALESCE(?, phone_id) WHERE reservation_id=? AND host_id=?",
        expiresAt,
        phoneId,
        reservationId,
        hostId,
      );
      return {
        admitted: true,
        reservationId,
        expiresAt,
        activePhones: this.activePhoneCount(nowMs),
        maxPhones,
      };
    }

    const current = this.activePhoneCount(nowMs);
    if (current >= maxPhones) {
      return {
        admitted: false,
        reservationId,
        expiresAt: nowMs,
        activePhones: current,
        maxPhones,
        reason: `Global phone limit reached (${current}/${maxPhones} across connected hosts).`,
      };
    }

    this.sql.exec(
      `INSERT INTO phone_slots(reservation_id, host_id, root, phone_id, created_at, expires_at)
       VALUES(?, ?, ?, ?, ?, ?)`,
      reservationId,
      hostId,
      root,
      phoneId,
      nowMs,
      expiresAt,
    );

    return {
      admitted: true,
      reservationId,
      expiresAt,
      activePhones: current + 1,
      maxPhones,
    };
  }

  openPhoneSlot(hostId: string, reservationId: string, phoneId: string, nowMs: number = Date.now()): { updated: boolean } {
    this.pruneExpiredSlots(nowMs);
    const cleanPhoneId = sanitizeId(phoneId, "", 128);
    if (!cleanPhoneId) return { updated: false };
    const existing = this.sql
      .exec("SELECT reservation_id FROM phone_slots WHERE reservation_id=? AND host_id=?", reservationId, hostId)
      .toArray()[0];
    if (!existing) return { updated: false };
    this.sql.exec(
      "UPDATE phone_slots SET phone_id=?, expires_at=? WHERE reservation_id=? AND host_id=?",
      cleanPhoneId,
      nowMs + PHONE_SLOT_TTL_MS,
      reservationId,
      hostId,
    );
    return { updated: true };
  }

  renewPhoneSlot(hostId: string, reservationId: string, nowMs: number = Date.now()): { renewed: boolean; expiresAt: number } {
    this.pruneExpiredSlots(nowMs);
    const expiresAt = nowMs + PHONE_SLOT_TTL_MS;
    const existing = this.sql
      .exec("SELECT reservation_id FROM phone_slots WHERE reservation_id=? AND host_id=?", reservationId, hostId)
      .toArray()[0];
    if (!existing) return { renewed: false, expiresAt: nowMs };
    this.sql.exec(
      "UPDATE phone_slots SET expires_at=? WHERE reservation_id=? AND host_id=?",
      expiresAt,
      reservationId,
      hostId,
    );
    return { renewed: true, expiresAt };
  }

  releasePhoneSlot(hostId: string, target: { reservationId?: string; phoneId?: string }): { released: number } {
    let released = 0;
    if (target.reservationId) {
      const existing = this.sql
        .exec("SELECT reservation_id FROM phone_slots WHERE reservation_id=? AND host_id=?", target.reservationId, hostId)
        .toArray();
      if (existing.length) {
        this.sql.exec("DELETE FROM phone_slots WHERE reservation_id=? AND host_id=?", target.reservationId, hostId);
        released += existing.length;
      }
    }
    if (target.phoneId) {
      const existing = this.sql
        .exec("SELECT reservation_id FROM phone_slots WHERE phone_id=? AND host_id=?", target.phoneId, hostId)
        .toArray();
      if (existing.length) {
        this.sql.exec("DELETE FROM phone_slots WHERE phone_id=? AND host_id=?", target.phoneId, hostId);
        released += existing.length;
      }
    }
    return { released };
  }

  private activePhoneCount(nowMs: number): number {
    const row = this.sql.exec("SELECT COUNT(*) AS cnt FROM phone_slots WHERE expires_at>?", nowMs).toArray()[0];
    return Number(row?.cnt ?? 0);
  }

  listPhones(hostFilter?: string, nowMs: number = Date.now()): PhoneView[] {
    this.pruneExpiredSlots(nowMs);
    const rows = hostFilter
      ? this.sql
          .exec(
            "SELECT reservation_id, host_id, root, phone_id FROM phone_slots WHERE expires_at>? AND host_id=? ORDER BY created_at ASC",
            nowMs,
            hostFilter,
          )
          .toArray()
      : this.sql
          .exec("SELECT reservation_id, host_id, root, phone_id FROM phone_slots WHERE expires_at>? ORDER BY created_at ASC", nowMs)
          .toArray();
    return rows.map((row) => ({
      id: typeof row.phone_id === "string" ? row.phone_id : null,
      root: String(row.root ?? ""),
      host: String(row.host_id ?? ""),
      reservationId: String(row.reservation_id ?? ""),
    }));
  }

  listRuns(filters: URLSearchParams = new URLSearchParams(), hostLabels: Map<string, string> = new Map()): StoredRun[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const host = filters.get("host");
    if (host) {
      clauses.push("host_id=?");
      params.push(host);
    }
    for (const key of ["provider", "tool", "status", "root"] as const) {
      const value = filters.get(key);
      if (value) {
        clauses.push(`${key}=?`);
        params.push(value);
      }
    }
    const fromVal = filters.get("from");
    if (fromVal && Number.isFinite(Number(fromVal))) {
      clauses.push("started>=?");
      params.push(Number(fromVal));
    }
    const toVal = filters.get("to");
    if (toVal && Number.isFinite(Number(toVal))) {
      clauses.push("started<=?");
      params.push(Number(toVal));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const runRows = this.sql
      .exec(`SELECT id, host_id, metadata_json, ended, status FROM runs ${where} ORDER BY started DESC LIMIT 500`, ...params)
      .toArray();

    const runs: StoredRun[] = [];
    for (const row of runRows) {
      if (typeof row.id !== "string" || typeof row.metadata_json !== "string") continue;
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const stepRows = this.sql
        .exec("SELECT at, name, duration_ms, status FROM steps WHERE run_id=? ORDER BY at ASC", row.id)
        .toArray();
      const stages: RunStage[] = stepRows.map((s) => ({
        at: Number(s.at ?? 0),
        name: String(s.name ?? ""),
        ...(s.duration_ms !== null && s.duration_ms !== undefined ? { durationMs: Number(s.duration_ms) } : {}),
        ...(typeof s.status === "string" ? { status: s.status } : {}),
      }));
      const hostId = String(row.host_id ?? "");
      const hostLabel = hostLabels.get(hostId);
      runs.push({
        id: row.id,
        host: hostId,
        ...(hostLabel ? { hostLabel } : {}),
        root: String(meta.root ?? ""),
        project: String(meta.project ?? ""),
        branch: String(meta.branch ?? ""),
        sha: String(meta.sha ?? ""),
        tool: String(meta.tool ?? ""),
        pid: Number(meta.pid ?? 0),
        cancellable: false,
        started: Number(meta.started ?? 0),
        ...(row.ended !== null && row.ended !== undefined ? { ended: Number(row.ended) } : {}),
        status: String(row.status ?? meta.status ?? "unknown"),
        ...(typeof meta.provider === "string" ? { provider: meta.provider } : {}),
        ...(typeof meta.machine === "string" ? { machine: meta.machine } : {}),
        ...(typeof meta.owned === "boolean" ? { owned: meta.owned } : {}),
        ...(typeof meta.files === "number" ? { files: meta.files } : {}),
        ...(typeof meta.bytes === "number" ? { bytes: meta.bytes } : {}),
        stages,
        ...(meta.details && typeof meta.details === "object" ? { details: meta.details as Record<string, unknown> } : {}),
      });
    }
    return runs;
  }

  availableMonths(nowMs: number = Date.now()): string[] {
    const months = new Set<string>([currentUtcMonth(nowMs)]);
    for (const row of this.sql.exec("SELECT DISTINCT substr(started_at, 1, 7) AS month FROM usage_records").toArray()) {
      if (typeof row.month === "string" && MONTH_RE.test(row.month)) months.add(row.month);
    }
    for (const row of this.sql.exec("SELECT record_json FROM active_sessions").toArray()) {
      if (typeof row.record_json === "string") {
        try {
          const rec = JSON.parse(row.record_json) as ActiveSession;
          const m = rec.startedAt.slice(0, 7);
          if (MONTH_RE.test(m)) months.add(m);
        } catch {
          // ignore
        }
      }
    }
    return [...months].sort((a, b) => b.localeCompare(a));
  }

  private loadUsageAndActive(hostFilter?: string, nowMs: number = Date.now()): {
    collapsed: UsageRecord[];
    activeSessions: (ActiveSession & { host: string })[];
  } {
    const usageRows = hostFilter
      ? this.sql.exec("SELECT record_json FROM usage_records WHERE host_id=?", hostFilter).toArray()
      : this.sql.exec("SELECT record_json FROM usage_records").toArray();
    const raw: UsageRecord[] = [];
    for (const row of usageRows) {
      if (typeof row.record_json === "string") {
        try {
          raw.push(JSON.parse(row.record_json) as UsageRecord);
        } catch {
          // skip
        }
      }
    }

    const activeRows = hostFilter
      ? this.sql.exec("SELECT host_id, record_json FROM active_sessions WHERE host_id=?", hostFilter).toArray()
      : this.sql.exec("SELECT host_id, record_json FROM active_sessions").toArray();
    const activeSessions: (ActiveSession & { host: string })[] = [];
    for (const row of activeRows) {
      if (typeof row.record_json === "string" && typeof row.host_id === "string") {
        try {
          const parsed = JSON.parse(row.record_json) as ActiveSession;
          activeSessions.push({ ...parsed, host: row.host_id });
          raw.push(activeSessionToUsageRecord(parsed, nowMs));
        } catch {
          // skip
        }
      }
    }
    return { collapsed: collapseUsageRecords(raw), activeSessions };
  }

  usageReport(
    monthParam: string,
    policy: ControlPlanePolicy,
    hostFilter?: string,
    nowMs: number = Date.now(),
  ): {
    month: string;
    usage: UsageSummary;
    usageBreakdown: Record<string, ProviderTierBreakdown>;
    activeSessions: ActiveSessionView[];
    availableMonths: string[];
    plans: Record<string, ProviderBudget>;
    policyBudgets: string[];
  } {
    const all = monthParam === "all";
    const month = all || MONTH_RE.test(monthParam) ? monthParam : currentUtcMonth(nowMs);
    const window = all ? null : parseMonth(month);
    const { collapsed, activeSessions: rawActive } = this.loadUsageAndActive(hostFilter, nowMs);

    const activeIds = new Set<string>();
    const activeSessions: ActiveSessionView[] = [];
    for (const active of rawActive) {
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
        host: active.host,
        provider: active.provider,
        machineId: active.machineId,
        purpose: active.purpose,
        mode: active.mode,
        startedAt: active.startedAt,
        ...(active.expiresAt ? { expiresAt: active.expiresAt } : {}),
        elapsedMs,
        expired,
        ...(active.needsReap ? { needsReap: true } : {}),
      });
    }

    interface Acc {
      provider: string;
      sessions: number;
      reapedSessions: number;
      durationMs: number;
      billedDurationMs: number;
      phoneDurationMs: number;
      vcpuHoursSum: number;
      hasVcpu: boolean;
      usdSum: number;
      hasUsd: boolean;
      byPurpose: Map<string, { sessions: number; durationMs: number; billedDurationMs: number; phoneDurationMs: number }>;
    }

    const byProvider = new Map<string, Acc>();
    const breakdown: Record<string, ProviderTierBreakdown> = {};

    for (const record of collapsed) {
      let effectiveDurationMs: number;
      let ratio = 1;
      if (window) {
        const overlap = overlapDurationMs(record, window);
        if (overlap === undefined) continue;
        effectiveDurationMs = overlap;
        const fullSpan = Math.max(0, Date.parse(record.endedAt) - Date.parse(record.startedAt));
        ratio = fullSpan > 0 ? overlap / fullSpan : 1;
      } else {
        effectiveDurationMs = record.durationMs;
      }

      const { budget, override } = resolveBudget(record.provider, policy);
      const multiplier =
        record.billingMultiplier !== undefined && Number.isFinite(record.billingMultiplier) && record.billingMultiplier > 0
          ? record.billingMultiplier
          : 1;
      const billedMs = effectiveDurationMs * multiplier;
      const minutes = billedMs / 60_000;
      const hours = effectiveDurationMs / 3_600_000;

      const vcpuVal =
        override?.vcpus !== undefined
          ? hours * override.vcpus
          : record.units.vcpuHours !== undefined
            ? record.units.vcpuHours * ratio
            : budget?.vcpus !== undefined
              ? hours * budget.vcpus
              : undefined;
      const usdVal =
        override?.usdPerHour !== undefined
          ? hours * override.usdPerHour
          : record.units.estimatedUsd !== undefined
            ? record.units.estimatedUsd * ratio
            : budget?.usdPerHour !== undefined
              ? hours * budget.usdPerHour
              : undefined;

      let acc = byProvider.get(record.provider);
      if (!acc) {
        acc = {
          provider: record.provider,
          sessions: 0,
          reapedSessions: 0,
          durationMs: 0,
          billedDurationMs: 0,
          phoneDurationMs: 0,
          vcpuHoursSum: 0,
          hasVcpu: false,
          usdSum: 0,
          hasUsd: false,
          byPurpose: new Map(),
        };
        byProvider.set(record.provider, acc);
      }
      acc.sessions += 1;
      if (record.outcome === "reaped") acc.reapedSessions += 1;
      acc.durationMs += effectiveDurationMs;
      acc.billedDurationMs += billedMs;
      const isPhone = record.purpose === "phone";
      if (isPhone) acc.phoneDurationMs += effectiveDurationMs;
      if (vcpuVal !== undefined) {
        acc.vcpuHoursSum += vcpuVal;
        acc.hasVcpu = true;
      }
      if (usdVal !== undefined) {
        acc.usdSum += usdVal;
        acc.hasUsd = true;
      }
      const pEntry = acc.byPurpose.get(record.purpose) ?? {
        sessions: 0,
        durationMs: 0,
        billedDurationMs: 0,
        phoneDurationMs: 0,
      };
      pEntry.sessions += 1;
      pEntry.durationMs += effectiveDurationMs;
      pEntry.billedDurationMs += billedMs;
      if (isPhone) pEntry.phoneDurationMs += effectiveDurationMs;
      acc.byPurpose.set(record.purpose, pEntry);

      let unitAmount = minutes;
      if (budget?.unit === "vcpuHours") unitAmount = vcpuVal ?? hours * (budget.vcpus ?? 1);
      else if (budget?.unit === "usd") unitAmount = usdVal ?? hours * (budget.usdPerHour ?? 0);
      else if (budget?.unit === "phoneHours") unitAmount = isPhone ? hours : 0;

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

    const providers: ProviderUsageSummary[] = [];
    let totalSessions = 0;
    let totalDurationMs = 0;
    let totalBilledDurationMs = 0;
    let totalPhoneDurationMs = 0;

    for (const acc of byProvider.values()) {
      totalSessions += acc.sessions;
      totalDurationMs += acc.durationMs;
      totalBilledDurationMs += acc.billedDurationMs;
      totalPhoneDurationMs += acc.phoneDurationMs;

      const machineMinutes = roundTo(acc.billedDurationMs / 60_000, 2);
      const phoneHours = roundTo(acc.phoneDurationMs / 3_600_000, 3);
      const vcpuHours = acc.hasVcpu ? roundTo(acc.vcpuHoursSum, 3) : undefined;
      const estimatedUsd = acc.hasUsd ? roundTo(acc.usdSum, 4) : undefined;

      const byPurpose: Record<string, PurposeBreakdown> = {};
      for (const [purpose, entry] of [...acc.byPurpose.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        byPurpose[purpose] = {
          sessions: entry.sessions,
          durationMs: entry.durationMs,
          machineMinutes: roundTo(entry.billedDurationMs / 60_000, 2),
          phoneHours: roundTo(entry.phoneDurationMs / 3_600_000, 3),
        };
      }

      const { budget: resolved } = resolveBudget(acc.provider, policy);
      let budgetUsage: ProviderBudgetUsage | undefined;
      let status: BudgetStatus = "unmetered";
      let warning: string | undefined;

      if (!all && resolved?.limit !== undefined && resolved.limit > 0 && resolved.unit) {
        const unit = resolved.unit;
        const used =
          unit === "vcpuHours"
            ? (vcpuHours ?? roundTo((acc.durationMs / 3_600_000) * (resolved.vcpus ?? 1), 3))
            : unit === "usd"
              ? (estimatedUsd ?? roundTo((acc.durationMs / 3_600_000) * (resolved.usdPerHour ?? 0), 4))
              : unit === "phoneHours"
                ? phoneHours
                : machineMinutes;
        const limit = resolved.limit;
        const remaining = roundTo(Math.max(0, limit - used), 3);
        const percentUsed = roundTo((used / limit) * 100, 1);
        const warnAt = resolved.warnAt ?? DEFAULT_WARN_AT;
        const budgetStatus: Exclude<BudgetStatus, "unmetered"> =
          used >= limit ? "exceeded" : used / limit >= warnAt ? "warning" : "ok";
        status = budgetStatus;
        budgetUsage = {
          ...(resolved.label ? { label: resolved.label } : {}),
          unit,
          used: roundTo(used, unit === "usd" ? 4 : 3),
          limit,
          remaining,
          percentUsed,
          warnAt,
          status: budgetStatus,
          ...(resolved.note ? { note: resolved.note } : {}),
        };
        const tierName = resolved.label ?? "free-tier";
        const progress = formatBudgetProgress(used, limit, unit);
        if (budgetStatus === "exceeded") {
          warning = `${acc.provider}: ${progress} (${percentUsed.toFixed(1)}%) — exceeded ${tierName} limit`;
        } else if (budgetStatus === "warning") {
          warning = `${acc.provider}: ${progress} (${percentUsed.toFixed(1)}%) — approaching ${tierName} limit (${formatBudgetAmount(remaining, unit)} remaining)`;
        }
      }

      providers.push({
        provider: acc.provider,
        sessions: acc.sessions,
        reapedSessions: acc.reapedSessions,
        durationMs: acc.durationMs,
        machineMinutes,
        phoneHours,
        ...(vcpuHours !== undefined ? { vcpuHours } : {}),
        ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
        byPurpose,
        ...(budgetUsage ? { budget: budgetUsage } : {}),
        status,
        ...(resolved?.note ? { note: resolved.note } : {}),
        ...(warning ? { warning } : {}),
      });
    }

    const statusOrder: Record<BudgetStatus, number> = { exceeded: 0, warning: 1, ok: 2, unmetered: 3 };
    providers.sort((a, b) => {
      const diff = statusOrder[a.status] - statusOrder[b.status];
      if (diff !== 0) return diff;
      if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs;
      return a.provider.localeCompare(b.provider);
    });

    return {
      month,
      usage: {
        month,
        ledgerPath: "cloudflare://control-plane",
        totalSessions,
        totalDurationMs,
        totalMachineMinutes: roundTo(totalBilledDurationMs / 60_000, 2),
        totalPhoneHours: roundTo(totalPhoneDurationMs / 3_600_000, 3),
        providers,
        warnings: providers.map((p) => p.warning).filter((w): w is string => w !== undefined),
        skippedLines: 0,
      },
      usageBreakdown: breakdown,
      activeSessions,
      availableMonths: this.availableMonths(nowMs),
      plans: mergedPlans(policy),
      policyBudgets: Object.keys(policy.budgets ?? {}),
    };
  }

  daily(policy: ControlPlanePolicy, windowDays = 30, hostFilter?: string, nowMs: number = Date.now()): DailyAggregate[] {
    const { collapsed } = this.loadUsageAndActive(hostFilter, nowMs);
    const cutoff = new Date(nowMs - Math.max(0, windowDays - 1) * 86_400_000).toISOString().slice(0, 10);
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

    for (const r of collapsed) {
      const day = r.startedAt.slice(0, 10);
      if (day < cutoff) continue;
      const { budget, override } = resolveBudget(r.provider, policy);
      const hours = r.durationMs / 3_600_000;
      const vcpuVal =
        override?.vcpus !== undefined
          ? hours * override.vcpus
          : r.units.vcpuHours !== undefined
            ? r.units.vcpuHours
            : budget?.vcpus !== undefined
              ? hours * budget.vcpus
              : undefined;
      const usdVal =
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
      if (vcpuVal !== undefined) {
        entry.vcpuHours += vcpuVal;
        entry.hasVcpu = true;
      }
      if (usdVal !== undefined) {
        entry.estimatedUsd += usdVal;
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

  resourcesSummary(hostFilter?: string): ResourcesSummary {
    const snapRows = hostFilter
      ? this.sql.exec("SELECT host_id, record_json FROM snapshot_health WHERE host_id=?", hostFilter).toArray()
      : this.sql.exec("SELECT host_id, record_json FROM snapshot_health").toArray();
    const snapshotHealth: ResourcesSummary["snapshotHealth"] = [];
    for (const row of snapRows) {
      if (typeof row.record_json === "string" && typeof row.host_id === "string") {
        try {
          const parsed = JSON.parse(row.record_json) as ResourcesSummary["snapshotHealth"][number];
          snapshotHealth.push({ ...parsed, host: row.host_id });
        } catch {
          // ignore
        }
      }
    }

    const phoneRows = hostFilter
      ? this.sql.exec("SELECT host_id, record_json FROM reusable_phones WHERE host_id=?", hostFilter).toArray()
      : this.sql.exec("SELECT host_id, record_json FROM reusable_phones").toArray();
    const reusablePhones: ResourcesSummary["reusablePhones"] = [];
    for (const row of phoneRows) {
      if (typeof row.record_json === "string" && typeof row.host_id === "string") {
        try {
          const parsed = JSON.parse(row.record_json) as ResourcesSummary["reusablePhones"][number];
          reusablePhones.push({ ...parsed, host: row.host_id });
        } catch {
          // ignore
        }
      }
    }

    const leaseRows = hostFilter
      ? this.sql
          .exec(
            `SELECT leases.run_id, leases.host_id, leases.state, leases.ahead, leases.updated
             FROM leases JOIN runs ON runs.id=leases.run_id
             WHERE runs.ended IS NULL AND leases.state != 'released' AND leases.host_id=?`,
            hostFilter,
          )
          .toArray()
      : this.sql
          .exec(
            `SELECT leases.run_id, leases.host_id, leases.state, leases.ahead, leases.updated
             FROM leases JOIN runs ON runs.id=leases.run_id
             WHERE runs.ended IS NULL AND leases.state != 'released'`,
          )
          .toArray();
    const activeLeases: ResourcesSummary["activeLeases"] = leaseRows.map((r) => ({
      run: String(r.run_id ?? ""),
      host: String(r.host_id ?? ""),
      state: String(r.state ?? ""),
      ahead: r.ahead === null || r.ahead === undefined ? null : Number(r.ahead),
      updated: Number(r.updated ?? 0),
    }));

    return { snapshotHealth, reusablePhones, activeLeases };
  }

  statusSnapshot(
    filters: URLSearchParams,
    policy: ControlPlanePolicy,
    registeredHosts: readonly HostRegistration[] = [],
    nowMs: number = Date.now(),
  ): ControlPlaneStatusSnapshot {
    const hostFilter = filters.get("host") || undefined;
    const hosts = this.listHosts(registeredHosts, nowMs);
    const hostLabels = new Map(hosts.map((h) => [h.id, h.label]));
    const runs = this.listRuns(filters, hostLabels);
    const report = this.usageReport(currentUtcMonth(nowMs), policy, hostFilter, nowMs);
    const projectsSet = new Set<string>();
    for (const host of hosts) {
      if (hostFilter && host.id !== hostFilter) continue;
      for (const p of host.projects) projectsSet.add(p);
    }
    for (const r of runs) {
      if (r.root) projectsSet.add(r.root);
    }

    return {
      runs,
      phones: this.listPhones(hostFilter, nowMs),
      maxPhones: policy.maxPhones ?? DEFAULT_MAX_PHONES,
      projects: [...projectsSet].sort(),
      retentionDays: policy.retentionDays ?? DEFAULT_RETENTION_DAYS,
      usage: report.usage,
      usageBreakdown: report.usageBreakdown,
      activeSessions: report.activeSessions,
      availableMonths: report.availableMonths,
      plans: report.plans,
      policyBudgets: report.policyBudgets,
      daily: this.daily(policy, 30, hostFilter, nowMs),
      resources: this.resourcesSummary(hostFilter),
      hosts,
      hooks: this.listHooks(),
      controlPlane: {
        mode: "remote",
        r2LogsEnabled: Boolean(this.r2Logs),
        controllerHookConfigured: this.controllerHookConfigured,
      },
    };
  }

  searchDetailed(q: string, hostFilter?: string): SearchHit[] {
    const needle = q.trim().toLowerCase();
    if (!needle) return [];
    const runRows = hostFilter
      ? this.sql
          .exec("SELECT id, host_id, metadata_json FROM runs WHERE host_id=? ORDER BY started DESC LIMIT 1000", hostFilter)
          .toArray()
      : this.sql.exec("SELECT id, host_id, metadata_json FROM runs ORDER BY started DESC LIMIT 1000").toArray();

    const hits = new Map<string, SearchHit>();
    for (const row of runRows) {
      const id = String(row.id ?? "");
      const host = String(row.host_id ?? "");
      if (typeof row.metadata_json !== "string") continue;
      try {
        const parsed = JSON.parse(row.metadata_json) as { details?: unknown };
        if (parsed.details !== undefined) {
          const serialized = JSON.stringify(parsed.details);
          if (serialized.toLowerCase().includes(needle)) {
            hits.set(id, {
              id,
              host,
              matchCount: 1,
              stream: "details",
              step: "",
              snippet: extractSnippet(serialized, needle),
            });
          }
        }
      } catch {
        // skip
      }
    }

    const logRows = hostFilter
      ? this.sql
          .exec(
            "SELECT run_id, host_id, stream, step, text FROM logs WHERE host_id=? ORDER BY id DESC LIMIT 10000",
            hostFilter,
          )
          .toArray()
      : this.sql.exec("SELECT run_id, host_id, stream, step, text FROM logs ORDER BY id DESC LIMIT 10000").toArray();

    for (const row of logRows) {
      const text = String(row.text ?? "");
      if (!text.toLowerCase().includes(needle)) continue;
      const runId = String(row.run_id ?? "");
      const host = String(row.host_id ?? "");
      const existing = hits.get(runId);
      if (!existing || existing.stream === "details") {
        hits.set(runId, {
          id: runId,
          host,
          matchCount: (existing?.matchCount ?? 0) + 1,
          stream: String(row.stream ?? "stdout"),
          step: String(row.step ?? ""),
          snippet: extractSnippet(text, needle),
        });
      } else {
        existing.matchCount += 1;
      }
    }

    const ordered: SearchHit[] = [];
    for (const row of runRows) {
      const hit = hits.get(String(row.id ?? ""));
      if (hit) ordered.push(hit);
    }
    return ordered;
  }

  search(q: string, hostFilter?: string): string[] {
    return this.searchDetailed(q, hostFilter).map((h) => h.id);
  }

  async readLogs(runId: string, startOffset = 0): Promise<Uint8Array> {
    const rows = this.sql
      .exec(
        "SELECT offset, byte_length, text, r2_key FROM logs WHERE run_id=? AND offset + byte_length > ? ORDER BY offset ASC, id ASC",
        runId,
        startOffset,
      )
      .toArray();
    if (!rows.length) return new Uint8Array(0);
    const encoder = new TextEncoder();
    const parts: Uint8Array[] = [];
    let cursor = startOffset;
    for (const row of rows) {
      const rowOffset = Number(row.offset ?? 0);
      const r2Key = typeof row.r2_key === "string" ? row.r2_key : null;
      let text = String(row.text ?? "");
      if (r2Key && this.r2Logs) {
        const fetched = await this.r2Logs.get(r2Key);
        if (fetched !== null) text = fetched;
      }
      const bytes = encoder.encode(text);
      const sliceStart = Math.max(0, cursor - rowOffset);
      if (sliceStart < bytes.byteLength) {
        parts.push(bytes.subarray(sliceStart));
        cursor = rowOffset + bytes.byteLength;
      }
    }
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const combined = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) {
      combined.set(part, pos);
      pos += part.byteLength;
    }
    return combined;
  }

  scheduleHook(
    input: { id?: string; kind: "wake" | "reap"; target: string; dueAt: number; payload?: Record<string, unknown> },
    nowMs: number = Date.now(),
  ): { ok: true; hook: ScheduledHook } | { ok: false; error: string } {
    if (input.kind !== "wake" && input.kind !== "reap") {
      return { ok: false, error: "Invalid hook kind (expected wake or reap)." };
    }
    if (input.target !== "all" && !HOST_ID_RE.test(input.target)) {
      return { ok: false, error: "Invalid target slug." };
    }
    if (input.kind === "wake" && input.target === "all") {
      return { ok: false, error: "Wake hooks must target a specific workspace name." };
    }
    if (!Number.isSafeInteger(input.dueAt) || input.dueAt < nowMs - 5_000 || input.dueAt > nowMs + 90 * 86_400_000) {
      return { ok: false, error: "Schedule a time from now up to 90 days ahead." };
    }
    const id = input.id && /^[a-zA-Z0-9_-]{8,64}$/.test(input.id) ? input.id : `hook-${crypto.randomUUID()}`;
    const existing = this.sql.exec("SELECT * FROM scheduled_hooks WHERE id=?", id).toArray()[0];
    if (existing) {
      return { ok: true, hook: this.rowToHook(existing) };
    }
    const payload = input.payload ? (redactUnknown(input.payload) as Record<string, unknown>) : undefined;
    this.sql.exec(
      `INSERT INTO scheduled_hooks(id, kind, target, due_at, status, attempts, last_error, created_at, updated_at, payload_json)
       VALUES(?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?)`,
      id,
      input.kind,
      input.target,
      input.dueAt,
      nowMs,
      nowMs,
      payload ? JSON.stringify(payload) : null,
    );
    return {
      ok: true,
      hook: {
        id,
        kind: input.kind,
        target: input.target,
        dueAt: input.dueAt,
        status: "pending",
        attempts: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
        ...(payload ? { payload } : {}),
      },
    };
  }

  cancelHook(id: string, nowMs: number = Date.now()): ScheduledHook | null {
    const existing = this.sql.exec("SELECT * FROM scheduled_hooks WHERE id=?", id).toArray()[0];
    if (!existing) return null;
    if (existing.status === "pending" || existing.status === "dispatched") {
      this.sql.exec("UPDATE scheduled_hooks SET status='cancelled', updated_at=? WHERE id=?", nowMs, id);
    }
    const updated = this.sql.exec("SELECT * FROM scheduled_hooks WHERE id=?", id).toArray()[0];
    return updated ? this.rowToHook(updated) : null;
  }

  listHooks(limit = 50): ScheduledHook[] {
    return this.sql
      .exec("SELECT * FROM scheduled_hooks ORDER BY due_at DESC LIMIT ?", limit)
      .toArray()
      .map((row) => this.rowToHook(row));
  }

  dueHooks(nowMs: number = Date.now()): ScheduledHook[] {
    return this.sql
      .exec("SELECT * FROM scheduled_hooks WHERE status='pending' AND due_at<=? ORDER BY due_at ASC LIMIT 20", nowMs)
      .toArray()
      .map((row) => this.rowToHook(row));
  }

  updateHookStatus(
    id: string,
    status: ScheduledHook["status"],
    nowMs: number = Date.now(),
    lastError?: string,
    nextDueAt?: number,
  ): void {
    this.sql.exec(
      `UPDATE scheduled_hooks
       SET status=?, attempts=attempts+1, last_error=?, due_at=COALESCE(?, due_at), updated_at=?
       WHERE id=?`,
      status,
      lastError ? redactText(lastError).slice(0, 256) : null,
      nextDueAt ?? null,
      nowMs,
      id,
    );
  }

  markExpiredSessionsForReap(targetHost: string, nowMs: number = Date.now()): number {
    const rows =
      targetHost === "all"
        ? this.sql.exec("SELECT host_id, provider, machine_id, record_json FROM active_sessions").toArray()
        : this.sql
            .exec("SELECT host_id, provider, machine_id, record_json FROM active_sessions WHERE host_id=?", targetHost)
            .toArray();
    let marked = 0;
    for (const row of rows) {
      if (typeof row.record_json !== "string") continue;
      try {
        const active = JSON.parse(row.record_json) as ActiveSession;
        const expiresMs = active.expiresAt ? Date.parse(active.expiresAt) : Number.NaN;
        if (Number.isFinite(expiresMs) && expiresMs <= nowMs && !active.needsReap) {
          active.needsReap = true;
          this.sql.exec(
            "UPDATE active_sessions SET record_json=?, updated_at=? WHERE host_id=? AND provider=? AND machine_id=?",
            JSON.stringify(active),
            nowMs,
            row.host_id,
            row.provider,
            row.machine_id,
          );
          marked += 1;
        }
      } catch {
        // skip
      }
    }
    return marked;
  }

  nextAlarmAt(nowMs: number = Date.now()): number | undefined {
    const hookRow = this.sql
      .exec("SELECT MIN(due_at) AS due FROM scheduled_hooks WHERE status='pending'")
      .toArray()[0];
    const nextHook = typeof hookRow?.due === "number" ? hookRow.due : undefined;

    const resRow = this.sql.exec("SELECT MIN(expires_at) AS exp FROM budget_reservations").toArray()[0];
    const nextRes = typeof resRow?.exp === "number" ? resRow.exp : undefined;

    const slotRow = this.sql.exec("SELECT MIN(expires_at) AS exp FROM phone_slots").toArray()[0];
    const nextSlot = typeof slotRow?.exp === "number" ? slotRow.exp : undefined;

    const candidates = [nextHook, nextRes, nextSlot].filter((v): v is number => v !== undefined && Number.isFinite(v));
    if (!candidates.length) return undefined;
    return Math.max(nowMs + 1_000, Math.min(...candidates));
  }

  async prune(retentionDays: number, nowMs: number = Date.now()): Promise<{ prunedRuns: number; prunedR2Logs: number }> {
    this.pruneExpiredReservations(nowMs);
    this.pruneExpiredSlots(nowMs);
    this.sql.exec("DELETE FROM idempotency_keys WHERE created_at<?", nowMs - IDEMPOTENCY_TTL_MS);

    const cutoff = nowMs - Math.max(1, retentionDays) * 86_400_000;
    const oldRuns = this.sql.exec("SELECT id FROM runs WHERE ended IS NOT NULL AND ended<?", cutoff).toArray();
    let prunedR2Logs = 0;
    for (const row of oldRuns) {
      if (typeof row.id !== "string") continue;
      if (this.r2Logs) {
        const logKeys = this.sql
          .exec("SELECT r2_key FROM logs WHERE run_id=? AND r2_key IS NOT NULL", row.id)
          .toArray();
        for (const lk of logKeys) {
          if (typeof lk.r2_key === "string") {
            await this.r2Logs.delete(lk.r2_key).catch(() => {});
            prunedR2Logs += 1;
          }
        }
      }
      this.sql.exec("DELETE FROM logs WHERE run_id=?", row.id);
      this.sql.exec("DELETE FROM steps WHERE run_id=?", row.id);
      this.sql.exec("DELETE FROM leases WHERE run_id=?", row.id);
      this.sql.exec("DELETE FROM runs WHERE id=?", row.id);
    }
    this.sql.exec(
      "DELETE FROM scheduled_hooks WHERE status IN ('completed', 'cancelled', 'failed') AND updated_at<?",
      cutoff,
    );
    return { prunedRuns: oldRuns.length, prunedR2Logs };
  }

  private rowToHook(row: Record<string, unknown>): ScheduledHook {
    let payload: Record<string, unknown> | undefined;
    if (typeof row.payload_json === "string") {
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        payload = undefined;
      }
    }
    return {
      id: String(row.id ?? ""),
      kind: row.kind === "reap" ? "reap" : "wake",
      target: String(row.target ?? ""),
      dueAt: Number(row.due_at ?? 0),
      status: String(row.status ?? "pending") as ScheduledHook["status"],
      attempts: Number(row.attempts ?? 0),
      ...(typeof row.last_error === "string" && row.last_error ? { lastError: row.last_error } : {}),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      ...(payload ? { payload } : {}),
    };
  }
}
