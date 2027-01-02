import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { database, isDatabase, type Database } from "./database.js";
import { expandTilde, isEnvDisabled } from "./env.js";
import { errorMessage } from "./json.js";
import { formatTable, log } from "./log.js";

/** Environment variable overriding the default local usage ledger path (`~/.agenthaul/agenthaul.db`). */
export const USAGE_LEDGER_ENV = "AGENTHAUL_USAGE_LEDGER";

/** Default fraction (80%) of a monthly free-tier budget at which a warning is raised. */
export const DEFAULT_WARN_AT = 0.8;

export type BudgetUnit = "vcpuHours" | "machineMinutes" | "phoneHours" | "usd";

export interface ProviderBudget {
  /** Human-readable tier name (e.g. `"Free tier"`). */
  label?: string;
  /** Assumed vCPUs per machine used to estimate vCPU-hours / core-hours. */
  vcpus?: number;
  /** Assumed hourly compute rate in USD used for credit-based free tiers (e.g. Modal). */
  usdPerHour?: number;
  /** Monthly allowance cap, measured in `unit`. Omit for unmetered / slot-based providers. */
  limit?: number;
  /** Resource unit that `limit` is measured in. */
  unit?: BudgetUnit;
  /** Fraction (0..1] of `limit` at which `agenthaul usage` warns. Default `0.8`. */
  warnAt?: number;
  /** Optional human-readable note about the provider's free tier. */
  note?: string;
}

export interface UsageConfig {
  /** Reject work over budget (default), or only warn. */
  enforce?: "hard" | "warn";
  /** Combined check and run capacity per ledger, including persistent machines. Default 8. */
  maxConcurrent?: number;
  /** Override the local ledger path (relative paths resolve from repo root). Default `~/.agenthaul/agenthaul.db`. */
  ledgerPath?: string;
  /** Default warning threshold fraction (0..1] across providers. Default `0.8`. */
  warnAt?: number;
  /** Require explicit approval (`--yes` / `--approve-cost` or `approveCost: true`) before leasing when estimated session cost exceeds this USD amount. */
  confirmAboveUsd?: number;
  /** Fallback estimated duration in minutes per purpose (e.g. `{ check: 5, run: 10, phone: 8 }`) when no historical ledger data exists. */
  defaultEstimatedMinutes?: Record<string, number>;
  /** Per-provider free-tier budget overrides or budgets for custom providers. */
  budgets?: Record<string, ProviderBudget>;
}

export const UsageUnitsSchema = z.object({
  machineMinutes: z.number().nonnegative(),
  phoneHours: z.number().nonnegative(),
  vcpuHours: z.number().nonnegative().optional(),
  estimatedUsd: z.number().nonnegative().optional(),
});

export type UsageUnits = z.infer<typeof UsageUnitsSchema>;

export const UsageSessionModeSchema = z.enum(["ephemeral", "persistent"]);
export type UsageSessionMode = z.infer<typeof UsageSessionModeSchema>;

export const UsageSessionOutcomeSchema = z.enum(["destroyed", "closed", "reaped"]);
export type UsageSessionOutcome = z.infer<typeof UsageSessionOutcomeSchema>;

export const UsageRecordSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  machineId: z.string().min(1),
  purpose: z.string().min(1),
  mode: UsageSessionModeSchema,
  outcome: UsageSessionOutcomeSchema,
  startedAt: z.string().min(1),
  endedAt: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  billingMultiplier: z.number().positive().optional(),
  estimatedMinutes: z.number().positive().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  unmatchedReapScopes: z.array(z.string().min(1)).optional(),
  units: UsageUnitsSchema,
});

export type UsageRecord = z.infer<typeof UsageRecordSchema>;

export const ActiveSessionSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  machineId: z.string().min(1),
  purpose: z.string().min(1),
  mode: UsageSessionModeSchema,
  startedAt: z.string().min(1),
  estimatedMinutes: z.number().positive().optional(),
  preflightMinutes: z.number().positive().optional(),
  preflightCostUsd: z.number().nonnegative().optional(),
  preflightUsdPerHour: z.number().nonnegative().optional(),
  lifetimeMinutes: z.number().positive().optional(),
  expiresAt: z.string().min(1).optional(),
  billingMultiplier: z.number().positive().optional(),
  needsReap: z.boolean().optional(),
  identityCorrelated: z.boolean().optional(),
  destroyFailedAt: z.string().min(1).optional(),
  destroyError: z.string().min(1).optional(),
});

export type ActiveSession = z.infer<typeof ActiveSessionSchema>;

export type BudgetStatus = "ok" | "warning" | "exceeded" | "unmetered";

export interface PurposeBreakdown {
  sessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
}

export interface ProviderBudgetUsage {
  label?: string;
  unit: BudgetUnit;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  warnAt: number;
  status: Exclude<BudgetStatus, "unmetered">;
  note?: string;
}

export interface EstimateVsActualSummary {
  /** Number of sessions in this slice that recorded a preflight estimate. */
  sessions: number;
  /** Sum of preflight-estimated minutes across those sessions. */
  estimatedMinutes: number;
  /** Sum of actual billed machine-minutes across those same sessions. */
  actualMinutes: number;
  /** Difference in minutes (`actualMinutes - estimatedMinutes`). */
  deltaMinutes: number;
  /** Sum of preflight-estimated USD across sessions with a preflight USD estimate. */
  estimatedCostUsd?: number;
  /** Sum of actual USD across those same sessions. */
  actualCostUsd?: number;
  /** Difference in USD (`actualCostUsd - estimatedCostUsd`). */
  deltaCostUsd?: number;
}

export interface ProviderUsageSummary {
  provider: string;
  sessions: number;
  reapedSessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
  vcpuHours?: number;
  estimatedUsd?: number;
  preflight?: EstimateVsActualSummary;
  byPurpose: Record<string, PurposeBreakdown>;
  budget?: ProviderBudgetUsage;
  status: BudgetStatus;
  note?: string;
  warning?: string;
}

export interface UsageSummary {
  /** UTC month (`YYYY-MM`) or `"all"` when summarizing across all months. */
  month: string;
  ledgerPath: string;
  totalSessions: number;
  totalDurationMs: number;
  totalMachineMinutes: number;
  totalPhoneHours: number;
  preflight?: EstimateVsActualSummary;
  providers: ProviderUsageSummary[];
  warnings: string[];
  skippedLines: number;
}

/**
 * Built-in monthly free-tier budget defaults for agenthaul's providers.
 * Users can override any field or add custom providers via `usage.budgets` in `agenthaul.config.*`.
 */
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

const usageScope = new AsyncLocalStorage<UsageConfig>();
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** Resolve a project-relative ledger before a tool or preset changes directory. */
export function projectUsagePolicy(config: UsageConfig | undefined, root: string): UsageConfig {
  if (!config?.ledgerPath) return config ?? {};
  return { ...config, ledgerPath: resolve(root, expandTilde(config.ledgerPath)) };
}

/** Scope policy to this invocation, including any detached work it starts. */
export function withUsagePolicy<T>(config: UsageConfig, fn: () => T): T {
  const ledgerPath = scopedLedgerPath();
  return usageScope.run({ ...(ledgerPath && { ledgerPath }), ...config }, fn);
}

/** Run an async callback with a scoped ledger path override (used when `config.usage.ledgerPath` is set). */
export function withUsageLedger<T>(ledgerPath: string | undefined, fn: () => T): T {
  if (!ledgerPath) return fn();
  return usageScope.run({ ...usageScope.getStore(), ledgerPath }, fn);
}

/** Return the currently active scoped ledger path from `withUsageLedger`, if any. */
export function scopedLedgerPath(): string | undefined {
  return usageScope.getStore()?.ledgerPath;
}

/** Default path for the local usage ledger (`~/.agenthaul/agenthaul.db`). */
export function defaultLedgerPath(): string {
  return join(homedir(), ".agenthaul", "agenthaul.db");
}

/**
 * Resolve the active ledger path in priority order:
 * explicit argument -> scoped `config.usage.ledgerPath` -> `AGENTHAUL_USAGE_LEDGER` env -> `~/.agenthaul/agenthaul.db`.
 * Returns `undefined` when explicitly disabled via `AGENTHAUL_USAGE_LEDGER=off|none|0|false`.
 */
export function resolveLedgerPath(explicit?: string): string | undefined {
  const raw = explicit ?? scopedLedgerPath() ?? process.env[USAGE_LEDGER_ENV];
  if (raw !== undefined) {
    if (isEnvDisabled(raw, true)) return undefined;
    return expandTilde(raw.trim());
  }
  return defaultLedgerPath();
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Sanitize an identifier written to the ledger so newlines, control characters,
 * or embedded URL credentials can never enter the JSONL file.
 */
function sanitizeIdentifier(value: string, fallback: string): string {
  const withoutCreds = value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@");
  let cleaned = "";
  for (const ch of withoutCreds) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  const stripped = cleaned.trim().slice(0, 128);
  return stripped || fallback;
}

/**
 * Redact credentials, tokens, and control characters from an error string before persisting it
 * in a local active session marker.
 */
function sanitizeErrorReason(value: string): string {
  let text = value
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@")
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, "$1 [redacted]")
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|AKIA[0-9A-Z]{16}|(?:sk|ak|as)-[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
  let cleaned = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  const collapsed = cleaned.replace(/\s+/g, " ").trim().slice(0, 256);
  return collapsed || "destroy failed";
}

const timingSchema = z.object({
  runId: z.string().min(1), at: z.iso.datetime(), elapsedMs: z.number().nonnegative(),
  stage: z.string(), status: z.enum(["start","ok","failed"]), durationMs: z.number().optional(),
  reason: z.string().optional(), adbMs: z.number().optional(), androidMs: z.number().optional(), networkMs: z.number().optional(), unlockMs: z.number().optional(),
});

/** Reconcile legacy writers on each process start. Originals may still be in use. */
export function openLedger(path: string, source?: string) {
  const legacy = source ?? join(dirname(path), "usage.jsonl");
  const db = database(path);
  if (!migrated.has(db)) {
    if (source || path === defaultLedgerPath() || path.endsWith("/agenthaul.db")) {
      db.transaction(() => {
        const { records, skippedLines } = readUsageLedger(legacy);
        for (const record of records) {
          db.run("INSERT OR IGNORE INTO usage(record) VALUES(?)", JSON.stringify(record));
          if (record.outcome !== "closed") {
            db.run(`DELETE FROM active_sessions WHERE authority='' AND provider=? AND machine=?
              AND json_extract(record,'$.sessionId')=?`, record.provider, record.machineId, record.sessionId);
          }
        }
        db.run("INSERT OR REPLACE INTO imports(source,skipped) VALUES(?,?)", legacy, skippedLines);
        for (const marker of listActiveSessions(legacy)) {
          // A marker consumed in SQLite must not come back from an untouched legacy file.
          if (!db.get("INSERT OR IGNORE INTO imported_sessions VALUES(?) RETURNING session", marker.sessionId)) continue;
          if (db.get("SELECT 1 FROM usage WHERE session=? AND json_extract(record,'$.outcome')!='closed'", marker.sessionId)) continue;
          db.run("INSERT OR IGNORE INTO active_sessions VALUES('',?,?,?)", marker.provider, marker.machineId, JSON.stringify(marker));
        }
      });
      const timings = join(dirname(legacy),"phone-timings.jsonl");
      db.importOnce(timings, () => {
        if (!existsSync(timings)) return 0;
        let skipped = 0;
        for (const line of readFileSync(timings,"utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          let row;
          try { row = timingSchema.parse(JSON.parse(line)); }
          catch { skipped++; continue; }
          db.run("INSERT INTO phone_timings VALUES(?,?,?)",row.runId,row.at,JSON.stringify(row));
        }
        return skipped;
      });
    }
    migrated.add(db);
  }
  return db;
}

const migrated = new WeakSet<Database>();

// Only the worker with this checkout's inventory may retire its session markers.
function inventoryAuthority() {
  return process.env.AGENTHAUL_INVENTORY_ROOT ?? "";
}

function activeSessionFile(ledgerPath: string, provider: string, machineId: string): string {
  const key = createHash("sha256").update(`${provider}\0${machineId}`).digest("hex").slice(0, 24);
  return join(dirname(ledgerPath), "sessions", `${key}.json`);
}

function normalizeBillingMultiplier(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Compute estimated resource units for a single session duration. */
export function estimateUnits(
  provider: string,
  purpose: string,
  durationMs: number,
  budget?: ProviderBudget,
  billingMultiplier = 1,
): UsageUnits {
  const safeMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const hours = safeMs / 3_600_000;
  const effective = budget ?? DEFAULT_PROVIDER_BUDGETS[provider];
  const multiplier = normalizeBillingMultiplier(billingMultiplier) ?? 1;
  const machineMinutes = roundTo((safeMs / 60_000) * multiplier, 4);
  const phoneHours = purpose === "phone" ? roundTo(hours, 6) : 0;
  const vcpuHours = effective?.vcpus !== undefined ? roundTo(hours * effective.vcpus, 6) : undefined;
  const estimatedUsd = effective?.usdPerHour !== undefined ? roundTo(hours * effective.usdPerHour, 6) : undefined;
  return {
    machineMinutes,
    phoneHours,
    ...(vcpuHours !== undefined ? { vcpuHours } : {}),
    ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
  };
}

const RESERVATION_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_CONCURRENT = 8;

interface Estimate {
  provider: string;
  purpose: string;
  estimatedMinutes: number;
  billingMultiplier?: number;
}

interface PendingUsage extends Estimate {
  id: string;
  createdAt: number;
  expiresAt: number;
}

export interface UsageReservation {
  readonly sessionId: string;
  readonly ledgerPath: string;
  release(): void;
}

// JSONL has no cross-process transaction. Keep its read/check/insert synchronous.
const localReservations = new Map<string, Map<string, PendingUsage>>();

function isExecution(purpose: string) {
  return purpose === "check" || purpose === "run";
}

function pruneReservations(db: Database, now: number) {
  db.run("DELETE FROM budget_reservations WHERE expires_at<=?", now);
  for (const { pid } of db.all<{ pid: number }>("SELECT DISTINCT pid FROM budget_reservations")) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      // EPERM and other inconclusive probes must not evict a live owner.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        db.run("DELETE FROM budget_reservations WHERE pid=?", pid);
      }
    }
  }
}

function checkBudget(
  request: Estimate, policy: UsageConfig, now: number, ledgerPath: string,
  active: ActiveSession[], pending: PendingUsage[], db?: Database,
) {
  const { provider } = request;
  const { budget, override } = resolveProviderBudget(provider, policy);
  if (!budget?.unit || budget.limit === undefined) return;
  const { unit, limit } = budget;
  const month = parseMonth(currentUtcMonth(new Date(now)));
  const records = db
    ? db.all<{ record: string }>("SELECT record FROM usage WHERE provider=? AND ended>=?", provider, month.startMs / 1000)
        .map(row => UsageRecordSchema.parse(JSON.parse(row.record)))
    : readUsageLedger(ledgerPath).records.filter(record => record.provider === provider);

  // Compare before rounding for display, especially for short sessions and fractional limits.
  function amount(purpose: string, minutes: number, multiplier = 1, record?: UsageRecord) {
    const ratio = record?.durationMs ? minutes * 60_000 / record.durationMs : 0;
    switch (unit) {
      case "machineMinutes": return minutes * multiplier;
      case "phoneHours": return purpose === "phone" ? minutes / 60 : 0;
      case "vcpuHours": return override?.vcpus === undefined && record?.units.vcpuHours !== undefined
        ? record.units.vcpuHours * ratio : minutes * (budget?.vcpus ?? 1) / 60;
      case "usd": return override?.usdPerHour === undefined && record?.units.estimatedUsd !== undefined
        ? record.units.estimatedUsd * ratio : minutes * (budget?.usdPerHour ?? 0) / 60;
    }
  }

  // Preserve the estimate across promotion. Only the excess over elapsed
  // usage is reserved, and reports keep showing actual elapsed time.
  const estimates = new Map<string, number>();
  for (const session of active) {
    if (session.provider !== provider) continue;
    records.push(activeSessionToUsageRecord(session, now));
    if (session.estimatedMinutes !== undefined) {
      const prior = Math.max(0, month.startMs - Date.parse(session.startedAt)) / 60_000;
      estimates.set(session.sessionId, Math.max(0, session.estimatedMinutes - prior));
    }
  }
  let used = 0;
  for (const record of collapseSessions(records)) {
    const elapsed = overlapDurationMs(record, month);
    if (elapsed === undefined) continue;
    const floor = record.outcome === "closed" ? estimates.get(record.sessionId) ?? 0 : 0;
    used += amount(record.purpose, Math.max(floor, elapsed / 60_000), record.billingMultiplier, floor ? undefined : record);
  }
  for (const row of pending) {
    if (row.provider !== provider) continue;
    const prior = Math.max(0, month.startMs - row.createdAt) / 60_000;
    const elapsed = (now - row.createdAt) / 60_000;
    used += amount(row.purpose, Math.max(row.estimatedMinutes, elapsed) - prior, row.billingMultiplier);
  }
  const projected = used + amount(request.purpose, request.estimatedMinutes, request.billingMultiplier);
  // Allow exact fits even when fractional units accumulate floating-point noise.
  if (used >= limit || projected - limit > Number.EPSILON * limit * 4) {
    const message = `Monthly budget exhausted for ${provider}. Projected ${unit}: ${Number(projected.toPrecision(8))} of ${limit}.`;
    if (policy.enforce !== "warn") throw new Error(message);
    log(`Warning: ${message}`);
  } else if (projected >= limit * (budget.warnAt ?? DEFAULT_WARN_AT)) {
    log(`Warning: ${provider} projected monthly usage is ${formatBudgetProgress(projected, limit, unit)}.`);
  }
}

/** Claim capacity before any provider I/O. Persistent callers hold their own
 * reservation until close, even when several calls share the same machine id. */
export function reserveUsage(input: Estimate & { ledgerPath?: string }): UsageReservation {
  if (!Number.isFinite(input.estimatedMinutes) || input.estimatedMinutes <= 0) {
    throw new Error("Usage estimates must be positive finite minutes.");
  }
  const policy = usageScope.getStore() ?? {};
  const path = resolveLedgerPath(input.ledgerPath);
  const ledgerPath = path ? resolve(path) : "off";
  const db = path && isDatabase(path) ? openLedger(ledgerPath) : undefined;
  const sessionId = randomUUID();
  if (!path && !isExecution(input.purpose)) return { sessionId, ledgerPath, release() {} };
  const local = localReservations.get(ledgerPath) ?? new Map<string, PendingUsage>();
  const provider = sanitizeIdentifier(input.provider, "unknown");
  const purpose = sanitizeIdentifier(input.purpose, "session");
  const billingMultiplier = normalizeBillingMultiplier(input.billingMultiplier) ?? 1;
  function claim() {
    const now = Date.now();
    const row = {
      id: sessionId, provider, purpose, estimatedMinutes: input.estimatedMinutes,
      billingMultiplier, createdAt: now, expiresAt: now + RESERVATION_TTL_MS,
    };
    if (db) {
      pruneReservations(db, now);
    } else {
      for (const [id, r] of local) if (r.expiresAt <= now) local.delete(id);
    }
    const pending = db
      ? db.all<PendingUsage>(`SELECT id,provider,purpose,estimated_minutes AS estimatedMinutes,
          multiplier AS billingMultiplier,created_at AS createdAt,expires_at AS expiresAt
          FROM budget_reservations WHERE provider=? OR purpose IN ('check','run')`, provider)
      : [...local.values()];
    const active = db
      ? db.all<{ record: string }>("SELECT record FROM active_sessions").map(r => ActiveSessionSchema.parse(JSON.parse(r.record)))
      : listActiveSessions(ledgerPath);
    if (isExecution(purpose)) {
      const limit = policy.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
      const count = pending.filter(r => isExecution(r.purpose)).length +
        active.filter(s => isExecution(s.purpose) && (!s.expiresAt || Date.parse(s.expiresAt) > now)).length;
      if (count >= limit) throw new Error(`Concurrent check/run limit reached (${limit}).`);
    }
    if (path) checkBudget(row, policy, now, ledgerPath, active, pending, db);
    if (db) {
      db.run("INSERT INTO budget_reservations VALUES(?,?,?,?,?,?,?,?)",
        sessionId, provider, purpose, row.estimatedMinutes, billingMultiplier, process.pid, now, row.expiresAt);
    } else {
      local.set(sessionId, row);
      localReservations.set(ledgerPath, local);
    }
  }
  if (db) db.transaction(claim);
  else claim();

  const heartbeat = setInterval(() => {
    const now = Date.now();
    const expires = now + RESERVATION_TTL_MS;
    try {
      if (db) {
        db.run("UPDATE budget_reservations SET expires_at=? WHERE id=? AND expires_at>?", expires, sessionId, now);
      } else {
        const row = local.get(sessionId);
        if (row && row.expiresAt > now) row.expiresAt = expires;
      }
    } catch (error) {
      log(`Warning: could not renew usage reservation: ${errorMessage(error)}`);
    }
  }, RESERVATION_TTL_MS / 3).unref();
  let released = false;
  return {
    sessionId, ledgerPath,
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      if (db) db.run("DELETE FROM budget_reservations WHERE id=?", sessionId);
      else {
        local.delete(sessionId);
        if (!local.size) localReservations.delete(ledgerPath);
      }
    },
  };
}

/** Default fallback durations (in minutes) used by cost preflight when no historical ledger data or config override exists. */
export const DEFAULT_ESTIMATED_MINUTES: Readonly<Record<string, number>> = {
  check: 5,
  run: 10,
  phone: 8,
};

const DEFAULT_PREFLIGHT_SAMPLE_LIMIT = 20;

export type CostEstimateSource = "history" | "config" | "default";

export interface CostPreflightEstimate {
  provider: string;
  purpose: string;
  estimatedMinutes: number;
  estimatedCostUsd?: number;
  usdPerHour?: number;
  source: CostEstimateSource;
  sampleCount: number;
  units: UsageUnits;
  confirmAboveUsd?: number;
  requiresApproval: boolean;
  approved: boolean;
}

export interface CostPreflightOptions {
  provider: string;
  purpose: string;
  /** Optional fallback minutes (e.g. bounded by timeout/lifetime) when neither history nor config specifies a duration. */
  fallbackMinutes?: number;
  /** Billing multiplier (e.g. 10 for macOS GitHub Actions). Default 1. */
  billingMultiplier?: number;
  /** Explicit user/caller approval (`--yes`, `--approve-cost`, or `approveCost: true`). */
  approved?: boolean;
  /** Optional usage config (merged with active `withUsagePolicy` scope). */
  config?: UsageConfig;
  /** Optional ledger path override for historical averages. */
  ledgerPath?: string;
  /** Optional pre-loaded usage records (bypasses reading from disk; useful for unit tests). */
  records?: readonly UsageRecord[];
  /** Maximum number of recent historical sessions to average. Default 20. */
  sampleLimit?: number;
  /** Suppress stderr preflight summary line when calling `preflightCost`. Default false. */
  silent?: boolean;
}

function formatUsd(value: number): string {
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/** Error thrown before leasing a machine when estimated cost exceeds `usage.confirmAboveUsd` without explicit approval. */
export class CostApprovalRequiredError extends Error {
  readonly estimate: CostPreflightEstimate;
  constructor(estimate: CostPreflightEstimate) {
    const costLabel = formatUsd(estimate.estimatedCostUsd ?? 0);
    const thresholdLabel = formatUsd(estimate.confirmAboveUsd ?? 0);
    const minutesLabel = `${estimate.estimatedMinutes.toFixed(1)}m`;
    super(
      `Cost preflight blocked: estimated ${estimate.purpose} on ${estimate.provider} is ~${minutesLabel} (${costLabel}), ` +
        `which exceeds usage.confirmAboveUsd (${thresholdLabel}). Re-run with --yes or --approve-cost to proceed.`,
    );
    this.name = "CostApprovalRequiredError";
    this.estimate = estimate;
  }
}

function tighterThreshold(a: number | undefined, b: number | undefined): number | undefined {
  if (a !== undefined && b !== undefined) return Math.min(a, b);
  return a ?? b;
}

function mergeUsagePolicy(explicit?: UsageConfig): UsageConfig {
  const scoped = usageScope.getStore();
  if (!explicit) return scoped ?? {};
  if (!scoped) return explicit;
  // In daemon mode (`AGENTHAUL_RUN_SCOPE`), scoped daemon policy cannot be weakened by checkout config,
  // though a stricter project `confirmAboveUsd` threshold may tighten the approval gate.
  if (process.env.AGENTHAUL_RUN_SCOPE) {
    const confirmAboveUsd = tighterThreshold(scoped.confirmAboveUsd, explicit.confirmAboveUsd);
    return confirmAboveUsd !== scoped.confirmAboveUsd
      ? { ...scoped, ...(confirmAboveUsd !== undefined ? { confirmAboveUsd } : {}) }
      : scoped;
  }
  const budgets =
    scoped.budgets || explicit.budgets
      ? { ...scoped.budgets, ...explicit.budgets }
      : undefined;
  const defaultEstimatedMinutes =
    scoped.defaultEstimatedMinutes || explicit.defaultEstimatedMinutes
      ? { ...scoped.defaultEstimatedMinutes, ...explicit.defaultEstimatedMinutes }
      : undefined;
  return {
    ...scoped,
    ...explicit,
    // Preserve scoped ledgerPath (e.g. resolved project path or `withUsageLedger` test override).
    ...(scoped.ledgerPath !== undefined ? { ledgerPath: scoped.ledgerPath } : {}),
    ...(budgets !== undefined ? { budgets } : {}),
    ...(defaultEstimatedMinutes !== undefined ? { defaultEstimatedMinutes } : {}),
  };
}

/** Scope an explicit `UsageConfig` merged with any active policy without weakening daemon scopes. */
export function withEffectiveUsagePolicy<T>(explicit: UsageConfig | undefined, fn: () => T): T {
  if (!explicit) return fn();
  if (process.env.AGENTHAUL_RUN_SCOPE) {
    const scoped = usageScope.getStore();
    if (!scoped) return fn();
    const merged = mergeUsagePolicy(explicit);
    return merged === scoped ? fn() : usageScope.run(merged, fn);
  }
  return usageScope.run(mergeUsagePolicy(explicit), fn);
}

function loadHistoricalMinutes(
  provider: string,
  purpose: string,
  sampleLimit: number,
  options: { ledgerPath?: string; records?: readonly UsageRecord[] },
): { averageMinutes: number; sampleCount: number } | undefined {
  const limit = Math.max(1, sampleLimit);
  let rawRecords: readonly UsageRecord[];
  if (options.records !== undefined) {
    rawRecords = options.records;
  } else {
    const resolved = resolveLedgerPath(options.ledgerPath);
    if (!resolved || !existsSync(resolved)) return undefined;
    if (isDatabase(resolved)) {
      try {
        const db = openLedger(resolved);
        rawRecords = db
          .all<{ record: string }>(
            `SELECT record FROM usage
             WHERE provider=?
               AND json_extract(record,'$.purpose')=?
             ORDER BY ended DESC, rowid DESC`,
            provider,
            purpose,
          )
          .map((row) => UsageRecordSchema.parse(JSON.parse(row.record)));
      } catch {
        return undefined;
      }
    } else {
      rawRecords = readUsageLedger(resolved).records;
    }
  }

  const collapsed = collapseSessions(rawRecords)
    .filter(
      (r) =>
        r.provider === provider &&
        r.purpose === purpose &&
        r.outcome !== "reaped" &&
        r.durationMs > 0,
    )
    .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));

  const samples = collapsed.slice(0, limit);
  if (samples.length === 0) return undefined;
  const totalMinutes = samples.reduce((sum, r) => sum + r.durationMs / 60_000, 0);
  const averageMinutes = Math.max(0.01, roundTo(totalMinutes / samples.length, 4));
  return { averageMinutes, sampleCount: samples.length };
}

/**
 * Estimate expected minutes and cost for a `(provider, purpose)` run using:
 * 1. Historical average duration from the local usage ledger (up to `sampleLimit` recent sessions),
 * 2. Configured `usage.defaultEstimatedMinutes[purpose]`, or
 * 3. Built-in sensible defaults (`DEFAULT_ESTIMATED_MINUTES` / caller `fallbackMinutes`).
 */
export function estimateCost(options: CostPreflightOptions): CostPreflightEstimate {
  const policy = mergeUsagePolicy(options.config);
  const provider = sanitizeIdentifier(options.provider, "unknown");
  const purpose = sanitizeIdentifier(options.purpose, "session");
  const multiplier = normalizeBillingMultiplier(options.billingMultiplier) ?? 1;
  const sampleLimit = options.sampleLimit ?? DEFAULT_PREFLIGHT_SAMPLE_LIMIT;
  const ledgerPath = options.ledgerPath ?? policy.ledgerPath;

  const history = loadHistoricalMinutes(provider, purpose, sampleLimit, {
    ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    ...(options.records !== undefined ? { records: options.records } : {}),
  });

  let estimatedMinutes: number;
  let source: CostEstimateSource;
  let sampleCount = 0;

  if (history) {
    estimatedMinutes = history.averageMinutes;
    source = "history";
    sampleCount = history.sampleCount;
  } else {
    const configured = policy.defaultEstimatedMinutes?.[purpose];
    if (configured !== undefined && Number.isFinite(configured) && configured > 0) {
      estimatedMinutes = roundTo(configured, 4);
      source = "config";
    } else {
      const fallback =
        options.fallbackMinutes !== undefined && Number.isFinite(options.fallbackMinutes) && options.fallbackMinutes > 0
          ? options.fallbackMinutes
          : (DEFAULT_ESTIMATED_MINUTES[purpose] ?? 10);
      estimatedMinutes = roundTo(fallback, 4);
      source = "default";
    }
  }

  const { budget } = resolveProviderBudget(provider, policy);
  const units = estimateUnits(provider, purpose, estimatedMinutes * 60_000, budget, multiplier);
  const usdPerHour = budget?.usdPerHour;
  const estimatedCostUsd = units.estimatedUsd;
  const confirmAboveUsd = policy.confirmAboveUsd;
  const requiresApproval =
    confirmAboveUsd !== undefined &&
    estimatedCostUsd !== undefined &&
    estimatedCostUsd - confirmAboveUsd > 1e-9;
  const approved = !requiresApproval || options.approved === true;

  return {
    provider,
    purpose,
    estimatedMinutes,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    ...(usdPerHour !== undefined ? { usdPerHour } : {}),
    source,
    sampleCount,
    units,
    ...(confirmAboveUsd !== undefined ? { confirmAboveUsd } : {}),
    requiresApproval,
    approved,
  };
}

/**
 * Run cost preflight before leasing a machine:
 * estimates duration/cost, logs a concise summary to stderr, and throws
 * `CostApprovalRequiredError` when estimated cost exceeds `usage.confirmAboveUsd`
 * unless `approved: true` (`--yes` / `--approve-cost`).
 */
export function preflightCost(options: CostPreflightOptions): CostPreflightEstimate {
  const estimate = estimateCost(options);
  if (estimate.requiresApproval && !estimate.approved) {
    throw new CostApprovalRequiredError(estimate);
  }
  if (!options.silent) {
    const costPart = estimate.estimatedCostUsd !== undefined ? `, ${formatUsd(estimate.estimatedCostUsd)}` : "";
    const sourcePart =
      estimate.source === "history"
        ? `avg of ${estimate.sampleCount} prior ${estimate.sampleCount === 1 ? "run" : "runs"}`
        : estimate.source === "config"
          ? "configured default"
          : "default estimate";
    const approvedPart = estimate.requiresApproval ? "; approved" : "";
    log(
      `Preflight (${estimate.purpose} on ${estimate.provider}): ~${estimate.estimatedMinutes.toFixed(1)}m${costPart} (${sourcePart}${approvedPart})`,
    );
  }
  return estimate;
}

export interface RegisterActiveSessionInput {
  estimatedMinutes?: number;
  preflightMinutes?: number;
  preflightCostUsd?: number;
  preflightUsdPerHour?: number;
  sessionId: string;
  provider: string;
  machineId: string;
  purpose: string;
  mode: UsageSessionMode;
  startedAt: string;
  lifetimeMinutes?: number;
  expiresAt?: string;
  billingMultiplier?: number;
  ledgerPath?: string;
}

/**
 * Persist lightweight metadata for an active ephemeral machine so a separate process
 * (`agenthaul phone down` or `agenthaul reap`) can recover its original start time and sessionId.
 * Never stores secrets, env values, commands, or custom labels. Reserved SQLite
 * sessions must promote atomically. Legacy standalone registration stays best-effort.
 */
export function registerActiveSession(input: RegisterActiveSessionInput, reservation?: UsageReservation): void {
  const ledgerPath = resolveLedgerPath(reservation?.ledgerPath ?? input.ledgerPath);
  if (!ledgerPath) return;
  const billingMultiplier = normalizeBillingMultiplier(input.billingMultiplier);
  const payload: ActiveSession = {
    version: 1,
    sessionId: sanitizeIdentifier(input.sessionId, randomUUID()),
    provider: sanitizeIdentifier(input.provider, "unknown"),
    machineId: sanitizeIdentifier(input.machineId, "unknown"),
    purpose: sanitizeIdentifier(input.purpose, "session"),
    mode: input.mode,
    startedAt: input.startedAt,
    ...(input.estimatedMinutes !== undefined ? { estimatedMinutes: input.estimatedMinutes } : {}),
    ...(input.preflightMinutes !== undefined && Number.isFinite(input.preflightMinutes) && input.preflightMinutes > 0
      ? { preflightMinutes: roundTo(input.preflightMinutes, 4) }
      : {}),
    ...(input.preflightCostUsd !== undefined && Number.isFinite(input.preflightCostUsd) && input.preflightCostUsd >= 0
      ? { preflightCostUsd: roundTo(input.preflightCostUsd, 6) }
      : {}),
    ...(input.preflightUsdPerHour !== undefined && Number.isFinite(input.preflightUsdPerHour) && input.preflightUsdPerHour >= 0
      ? { preflightUsdPerHour: roundTo(input.preflightUsdPerHour, 6) }
      : {}),
    ...(input.lifetimeMinutes !== undefined && Number.isFinite(input.lifetimeMinutes) && input.lifetimeMinutes > 0
      ? { lifetimeMinutes: input.lifetimeMinutes }
      : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(billingMultiplier !== undefined ? { billingMultiplier } : {}),
    identityCorrelated: true,
  };
  try {
    if (isDatabase(ledgerPath)) {
      const db = openLedger(ledgerPath);
      db.transaction(() => {
        if (reservation && (reservation.sessionId !== payload.sessionId ||
          !db.get("SELECT 1 FROM budget_reservations WHERE id=? AND expires_at>?", payload.sessionId, Date.now()))) {
          throw new Error("Usage reservation expired during provisioning.");
        }
        db.run("INSERT OR REPLACE INTO active_sessions VALUES(?,?,?,?)",
          inventoryAuthority(), payload.provider, payload.machineId, JSON.stringify(payload));
        reservation?.release();
      });
      return;
    }
    const file = activeSessionFile(ledgerPath, payload.provider, payload.machineId);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
    reservation?.release();
  } catch (error) {
    if (reservation && isDatabase(ledgerPath)) throw error;
    reservation?.release();
  }
}

/** List all valid active ephemeral session markers stored next to the usage ledger. Best-effort. */
export function listActiveSessions(ledgerPath?: string, localInventory = false): ActiveSession[] {
  const resolved = resolveLedgerPath(ledgerPath);
  if (!resolved) return [];
  if (isDatabase(resolved)) {
    try {
      const db = openLedger(resolved);
      const rows = localInventory
        ? db.all<{ record: string }>("SELECT record FROM active_sessions WHERE authority=?", inventoryAuthority())
        : db.all<{ record: string }>("SELECT record FROM active_sessions");
      const sessions: ActiveSession[] = [];
      for (const r of rows) {
        try {
          const parsed = ActiveSessionSchema.safeParse(JSON.parse(r.record));
          if (parsed.success) sessions.push(parsed.data);
        } catch {
          // Ignore malformed marker rows.
        }
      }
      return sessions;
    } catch {
      return [];
    }
  }
  const dir = join(dirname(resolved), "sessions");
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const sessions: ActiveSession[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = readFileSync(join(dir, name), "utf8");
      const parsed = ActiveSessionSchema.safeParse(JSON.parse(raw));
      if (parsed.success) sessions.push(parsed.data);
    } catch {
      // Ignore unreadable or malformed marker files.
    }
  }
  return sessions;
}

/**
 * Mark an active ephemeral session as needing urgent reaping after a failed `destroy()`, or create
 * a minimal marker when none exists locally. Redacts credentials from `reason`. Never throws.
 */
export function markActiveSessionNeedsReap(
  provider: string,
  machineId: string,
  reason: string,
  ledgerPath?: string,
  sessionId?: string,
): void {
  const resolved = resolveLedgerPath(ledgerPath);
  if (!resolved) return;
  const cleanProvider = sanitizeIdentifier(provider, "unknown");
  const cleanMachineId = sanitizeIdentifier(machineId, "unknown");
  const destroyFailedAt = new Date().toISOString();
  const destroyError = sanitizeErrorReason(reason);
  const explicitSessionId = sessionId ? sanitizeIdentifier(sessionId, "") : "";
  const hasCorrelatedSessionId = explicitSessionId.length > 0;
  const buildUpdated = (existing?: ActiveSession): ActiveSession =>
    existing
      ? {
          ...existing,
          needsReap: true,
          destroyFailedAt,
          destroyError,
        }
      : {
          version: 1,
          sessionId: hasCorrelatedSessionId ? explicitSessionId : randomUUID(),
          provider: cleanProvider,
          machineId: cleanMachineId,
          purpose: "ephemeral",
          mode: "ephemeral",
          startedAt: destroyFailedAt,
          needsReap: true,
          ...(hasCorrelatedSessionId ? { identityCorrelated: true } : {}),
          destroyFailedAt,
          destroyError,
        };
  try {
    if (isDatabase(resolved)) {
      const db = openLedger(resolved);
      const authority = inventoryAuthority();
      db.transaction(() => {
        const row = db.get<{ record: string }>(
          "SELECT record FROM active_sessions WHERE authority=? AND provider=? AND machine=?",
          authority,
          cleanProvider,
          cleanMachineId,
        );
        let existing: ActiveSession | undefined;
        if (row) {
          try {
            const parsed = ActiveSessionSchema.safeParse(JSON.parse(row.record));
            if (parsed.success) existing = parsed.data;
          } catch {
            // Replace malformed row with a minimal marker.
          }
        }
        const payload = buildUpdated(existing);
        db.run(
          "INSERT OR REPLACE INTO active_sessions VALUES(?,?,?,?)",
          authority,
          cleanProvider,
          cleanMachineId,
          JSON.stringify(payload),
        );
      });
      return;
    }
    const file = activeSessionFile(resolved, cleanProvider, cleanMachineId);
    let existing: ActiveSession | undefined;
    if (existsSync(file)) {
      try {
        const parsed = ActiveSessionSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
        if (parsed.success) existing = parsed.data;
      } catch {
        // Replace malformed marker file with a minimal marker.
      }
    }
    const payload = buildUpdated(existing);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Best-effort only: never mask a destroy failure with a local ledger write error.
  }
}

/**
 * List active sessions that are eligible for reaping right now: either marked `needsReap: true`
 * after a failed destroy or past their expiry timestamp.
 */
export function listReapableSessions(ledgerPath?: string, nowMs: number = Date.now()): ActiveSession[] {
  return listActiveSessions(ledgerPath).filter((session) => {
    if (session.needsReap === true) return true;
    const expiresMs = session.expiresAt ? Date.parse(session.expiresAt) : Number.NaN;
    if (Number.isFinite(expiresMs)) return expiresMs <= nowMs;
    if (session.lifetimeMinutes !== undefined && Number.isFinite(session.lifetimeMinutes) && session.lifetimeMinutes > 0) {
      const startedMs = Date.parse(session.startedAt);
      if (Number.isFinite(startedMs)) {
        return startedMs + Math.round(session.lifetimeMinutes * 60_000) <= nowMs;
      }
    }
    return false;
  });
}

function sessionIdSuffix(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
}

export function inventoryAuthorityDigest(authority?: string): string {
  return createHash("sha256").update(authority ?? inventoryAuthority()).digest("hex").slice(0, 16);
}

export function legacySyntheticMarkerAuthorities(provider: string, machineId: string, ledgerPath?: string): string[] {
  const resolved = resolveLedgerPath(ledgerPath);
  if (!resolved) return [];
  const cleanProvider = sanitizeIdentifier(provider, "unknown");
  const cleanMachineId = sanitizeIdentifier(machineId, "unknown");
  if (isDatabase(resolved)) {
    try {
      const db = openLedger(resolved);
      const rows = db.all<{ authority: string; record: string }>(
        "SELECT authority, record FROM active_sessions WHERE provider=? AND machine=?",
        cleanProvider, cleanMachineId,
      );
      const authorities: string[] = [];
      for (const row of rows) {
        try {
          const parsed = ActiveSessionSchema.safeParse(JSON.parse(row.record));
          if (parsed.success && isLegacySyntheticNeedsReapMarker(parsed.data)) {
            authorities.push(row.authority);
          }
        } catch {
          // Ignore malformed rows.
        }
      }
      return authorities;
    } catch {
      return [];
    }
  }
  const file = activeSessionFile(resolved, cleanProvider, cleanMachineId);
  if (!existsSync(file)) return [];
  try {
    const parsed = ActiveSessionSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success && isLegacySyntheticNeedsReapMarker(parsed.data) ? [inventoryAuthority()] : [];
  } catch {
    return [];
  }
}

export function isLegacySyntheticNeedsReapMarker(session: ActiveSession): boolean {
  return (
    session.needsReap === true &&
    session.identityCorrelated !== true &&
    session.purpose === "ephemeral" &&
    session.expiresAt === undefined &&
    session.lifetimeMinutes === undefined &&
    session.estimatedMinutes === undefined &&
    session.preflightMinutes === undefined &&
    session.preflightCostUsd === undefined &&
    session.preflightUsdPerHour === undefined
  );
}

/** Read and remove an active session marker if one exists for `(provider, machineId)`. Best-effort. */
export function consumeActiveSession(
  provider: string,
  machineId: string,
  ledgerPath?: string,
  expectedSession?: string,
  anyAuthority = false,
  authority?: string,
  expectedSessionSuffix?: string,
): ActiveSession | undefined {
  const resolved = resolveLedgerPath(ledgerPath);
  if (!resolved) return undefined;
  const cleanProvider = sanitizeIdentifier(provider, "unknown");
  const cleanMachineId = sanitizeIdentifier(machineId, "unknown");
  const normalizedSuffix = expectedSessionSuffix?.trim().toLowerCase() || undefined;
  const matchesIdentity = (session: ActiveSession): boolean => {
    if (expectedSession) return session.sessionId === expectedSession;
    if (normalizedSuffix) return sessionIdSuffix(session.sessionId) === normalizedSuffix;
    return true;
  };
  if (isDatabase(resolved)) {
    try {
      const db = openLedger(resolved);
      const targetAuthority = authority ?? inventoryAuthority();
      const own = db.transaction(() => {
        const candidate = db.get<{ record: string }>(
          "SELECT record FROM active_sessions WHERE authority=? AND provider=? AND machine=?",
          targetAuthority, cleanProvider, cleanMachineId,
        );
        if (!candidate) return undefined;
        const parsed = ActiveSessionSchema.parse(JSON.parse(candidate.record));
        if (!matchesIdentity(parsed)) return undefined;
        const deleted = db.get<{ record: string }>(
          `DELETE FROM active_sessions WHERE authority=? AND provider=? AND machine=?
            AND json_extract(record,'$.sessionId')=? RETURNING record`,
          targetAuthority, cleanProvider, cleanMachineId, parsed.sessionId,
        );
        return deleted && ActiveSessionSchema.parse(JSON.parse(deleted.record));
      });
      if (own) return own;
      if (anyAuthority) {
        if (expectedSession) {
          const bySession = db.get<{ record: string }>(
            `DELETE FROM active_sessions WHERE provider=? AND machine=?
              AND json_extract(record,'$.sessionId')=? RETURNING record`,
            cleanProvider, cleanMachineId, expectedSession,
          );
          if (bySession) return ActiveSessionSchema.parse(JSON.parse(bySession.record));
        }
        if (normalizedSuffix) {
          const bySuffix = db.transaction(() => {
            const rows = db.all<{ authority: string; record: string }>(
              "SELECT authority, record FROM active_sessions WHERE provider=? AND machine=?",
              cleanProvider, cleanMachineId,
            );
            const matched: Array<{ authority: string; session: ActiveSession }> = [];
            for (const r of rows) {
              const parsed = ActiveSessionSchema.parse(JSON.parse(r.record));
              if (sessionIdSuffix(parsed.sessionId) === normalizedSuffix) {
                matched.push({ authority: r.authority, session: parsed });
              }
            }
            if (matched.length !== 1) return undefined;
            const only = matched[0];
            if (!only) return undefined;
            const deleted = db.get<{ record: string }>(
              `DELETE FROM active_sessions WHERE authority=? AND provider=? AND machine=?
                AND json_extract(record,'$.sessionId')=? RETURNING record`,
              only.authority, cleanProvider, cleanMachineId, only.session.sessionId,
            );
            return deleted && ActiveSessionSchema.parse(JSON.parse(deleted.record));
          });
          if (bySuffix) return bySuffix;
        }
      }
      if ((expectedSession || normalizedSuffix) && (!anyAuthority || authority === undefined)) {
        const ownSynthetic = db.transaction(() => {
          const candidate = db.get<{ record: string }>(
            "SELECT record FROM active_sessions WHERE authority=? AND provider=? AND machine=?",
            targetAuthority, cleanProvider, cleanMachineId,
          );
          if (!candidate) return undefined;
          const parsed = ActiveSessionSchema.parse(JSON.parse(candidate.record));
          if (!isLegacySyntheticNeedsReapMarker(parsed)) return undefined;
          const deleted = db.get<{ record: string }>(
            `DELETE FROM active_sessions WHERE authority=? AND provider=? AND machine=?
              AND json_extract(record,'$.sessionId')=? RETURNING record`,
            targetAuthority, cleanProvider, cleanMachineId, parsed.sessionId,
          );
          return deleted && ActiveSessionSchema.parse(JSON.parse(deleted.record));
        });
        if (ownSynthetic) return ownSynthetic;
      }
      if (anyAuthority && !expectedSession && !normalizedSuffix) {
        const needsReap = db.get<{ record: string }>(
          `DELETE FROM active_sessions WHERE provider=? AND machine=?
            AND json_extract(record,'$.needsReap')=1 RETURNING record`,
          cleanProvider, cleanMachineId,
        );
        if (needsReap) return ActiveSessionSchema.parse(JSON.parse(needsReap.record));
        if (authority === undefined) {
          return db.transaction(() => {
            const matches = db.all<{ authority: string; record: string }>(
              "SELECT authority, record FROM active_sessions WHERE provider=? AND machine=?",
              cleanProvider, cleanMachineId,
            );
            if (matches.length !== 1) return undefined;
            const only = matches[0];
            if (!only) return undefined;
            const deleted = db.get<{ record: string }>(
              "DELETE FROM active_sessions WHERE authority=? AND provider=? AND machine=? RETURNING record",
              only.authority, cleanProvider, cleanMachineId,
            );
            return deleted && ActiveSessionSchema.parse(JSON.parse(deleted.record));
          });
        }
      }
      return undefined;
    } catch { return undefined; }
  }
  const file = activeSessionFile(resolved, cleanProvider, cleanMachineId);
  if (!existsSync(file)) return undefined;
  let session: ActiveSession | undefined;
  try {
    const raw = readFileSync(file, "utf8");
    const parsed = ActiveSessionSchema.safeParse(JSON.parse(raw));
    if (parsed.success) session = parsed.data;
  } catch {
    // Ignore malformed marker files.
  }
  if (session && !matchesIdentity(session) && !isLegacySyntheticNeedsReapMarker(session)) return undefined;
  if (!session && (expectedSession || normalizedSuffix)) return undefined;
  try {
    rmSync(file, { force: true });
  } catch {
    // Best-effort cleanup.
  }
  return session;
}

/** Synthesize an interim `"closed"` usage record for an active session marker, capped at expiry or `nowMs`. */
export function activeSessionToUsageRecord(active: ActiveSession, nowMs: number = Date.now()): UsageRecord {
  const startedMs = Date.parse(active.startedAt);
  let expiresMs = active.expiresAt ? Date.parse(active.expiresAt) : Number.NaN;
  if (
    !Number.isFinite(expiresMs) &&
    Number.isFinite(startedMs) &&
    active.lifetimeMinutes !== undefined &&
    Number.isFinite(active.lifetimeMinutes) &&
    active.lifetimeMinutes > 0
  ) {
    expiresMs = startedMs + Math.round(active.lifetimeMinutes * 60_000);
  }
  const cappedMs = Number.isFinite(expiresMs) ? Math.min(nowMs, expiresMs) : nowMs;
  const endedMs = Number.isFinite(startedMs) ? Math.max(startedMs, cappedMs) : cappedMs;
  const durationMs = Number.isFinite(startedMs) ? Math.max(0, Math.round(endedMs - startedMs)) : 0;
  const billingMultiplier = normalizeBillingMultiplier(active.billingMultiplier);
  const { budget: scopedBudget, override: scopedOverride } = resolveProviderBudget(active.provider, usageScope.getStore());
  const savedUsdPerHour =
    active.preflightUsdPerHour !== undefined && Number.isFinite(active.preflightUsdPerHour) && active.preflightUsdPerHour >= 0
      ? roundTo(active.preflightUsdPerHour, 6)
      : undefined;
  const effectiveBudget: ProviderBudget | undefined =
    scopedOverride?.usdPerHour !== undefined || savedUsdPerHour === undefined
      ? scopedBudget
      : { ...DEFAULT_PROVIDER_BUDGETS[active.provider], ...scopedBudget, usdPerHour: savedUsdPerHour };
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
    ...(billingMultiplier !== undefined ? { billingMultiplier } : {}),
    ...(active.preflightMinutes !== undefined ? { estimatedMinutes: active.preflightMinutes } : {}),
    ...(active.preflightCostUsd !== undefined ? { estimatedCostUsd: active.preflightCostUsd } : {}),
    units: estimateUnits(active.provider, active.purpose, durationMs, effectiveBudget, billingMultiplier),
  };
}

export interface RecordUsageInput {
  sessionId?: string;
  provider: string;
  machineId: string;
  purpose: string;
  mode: UsageSessionMode;
  outcome: UsageSessionOutcome;
  startedAt: Date | string;
  endedAt?: Date | string;
  billingMultiplier?: number;
  estimatedMinutes?: number;
  estimatedCostUsd?: number;
  unmatchedReapScopes?: string[];
  usdPerHour?: number;
  ledgerPath?: string;
}

function toIsoDate(value: Date | string): Date {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : new Date();
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : new Date();
}

/**
 * Append a completed (or handed-off) machine session record to the local usage ledger.
 * Never stores secrets, env vars, commands, or custom labels. Best-effort: never throws.
 */
export function recordUsageSession(input: RecordUsageInput, reservation?: UsageReservation): UsageRecord | undefined {
  const ledgerPath = resolveLedgerPath(reservation?.ledgerPath ?? input.ledgerPath);
  if (!ledgerPath) {
    reservation?.release();
    return undefined;
  }

  const startDate = toIsoDate(input.startedAt);
  const endDate = toIsoDate(input.endedAt ?? new Date());
  const durationMs = Math.max(0, Math.round(endDate.getTime() - startDate.getTime()));
  const provider = sanitizeIdentifier(input.provider, "unknown");
  const machineId = sanitizeIdentifier(input.machineId, "unknown");
  const purpose = sanitizeIdentifier(input.purpose, "session");
  const sessionId = sanitizeIdentifier(input.sessionId ?? randomUUID(), randomUUID());
  const billingMultiplier = normalizeBillingMultiplier(input.billingMultiplier);
  const estimatedMinutes =
    input.estimatedMinutes !== undefined && Number.isFinite(input.estimatedMinutes) && input.estimatedMinutes > 0
      ? roundTo(input.estimatedMinutes, 4)
      : undefined;
  const estimatedCostUsd =
    input.estimatedCostUsd !== undefined && Number.isFinite(input.estimatedCostUsd) && input.estimatedCostUsd >= 0
      ? roundTo(input.estimatedCostUsd, 6)
      : undefined;
  const { budget: scopedBudget, override: scopedOverride } = resolveProviderBudget(provider, usageScope.getStore());
  const fallbackUsdPerHour =
    input.usdPerHour !== undefined && Number.isFinite(input.usdPerHour) && input.usdPerHour >= 0
      ? roundTo(input.usdPerHour, 6)
      : undefined;
  const effectiveBudget: ProviderBudget | undefined =
    scopedOverride?.usdPerHour !== undefined || fallbackUsdPerHour === undefined
      ? scopedBudget
      : { ...DEFAULT_PROVIDER_BUDGETS[provider], ...scopedBudget, usdPerHour: fallbackUsdPerHour };

  const record: UsageRecord = {
    version: 1,
    sessionId,
    provider,
    machineId,
    purpose,
    mode: input.mode,
    outcome: input.outcome,
    startedAt: startDate.toISOString(),
    endedAt: endDate.toISOString(),
    durationMs,
    ...(billingMultiplier !== undefined ? { billingMultiplier } : {}),
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    ...(input.unmatchedReapScopes?.length ? { unmatchedReapScopes: [...new Set(input.unmatchedReapScopes)] } : {}),
    units: estimateUnits(provider, purpose, durationMs, effectiveBudget, billingMultiplier),
  };

  try {
    if (isDatabase(ledgerPath)) {
      const db = openLedger(ledgerPath);
      db.transaction(() => {
        db.run("INSERT OR IGNORE INTO usage(record) VALUES(?)", JSON.stringify(record));
        if (reservation && record.outcome !== "closed") {
          db.run(`DELETE FROM active_sessions WHERE authority=? AND provider=? AND machine=?
            AND json_extract(record,'$.sessionId')=?`, inventoryAuthority(), provider, machineId, sessionId);
        }
        reservation?.release();
      });
      return record;
    }
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    if (reservation && record.outcome !== "closed") consumeActiveSession(provider, machineId, ledgerPath, sessionId);
    appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    return record;
  } catch (error) {
    log(`Warning: could not write usage ledger (${ledgerPath}): ${errorMessage(error)}`);
    return undefined;
  } finally {
    reservation?.release();
  }
}

/** Read and validate records from a usage ledger, skipping blank or malformed lines. */
export function readUsageLedger(ledgerPath?: string): { records: UsageRecord[]; skippedLines: number; ledgerPath: string } {
  const resolved = resolveLedgerPath(ledgerPath);
  if (!resolved) return { records: [], skippedLines: 0, ledgerPath: "off" };
  if (isDatabase(resolved)) {
    const db = openLedger(resolved);
    const records = db.all<{record:string}>("SELECT record FROM usage ORDER BY rowid").map(r=>UsageRecordSchema.parse(JSON.parse(r.record)));
    const skippedLines = db.get<{skipped:number}>("SELECT sum(skipped) AS skipped FROM imports WHERE source LIKE '%.jsonl' AND source NOT LIKE '%phone-timings.jsonl'")?.skipped ?? 0;
    return { records,skippedLines,ledgerPath:resolved };
  }
  if (!existsSync(resolved)) {
    return { records: [], skippedLines: 0, ledgerPath: resolved };
  }
  const content = readFileSync(resolved, "utf8");
  const records: UsageRecord[] = [];
  let skippedLines = 0;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = UsageRecordSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) {
        records.push(parsed.data);
      } else {
        skippedLines += 1;
      }
    } catch {
      skippedLines += 1;
    }
  }
  return { records, skippedLines, ledgerPath: resolved };
}

function outcomePriority(outcome: UsageSessionOutcome): number {
  return outcome === "closed" ? 1 : 2;
}

function shouldReplaceRecord(existing: UsageRecord, candidate: UsageRecord): boolean {
  const existingPrio = outcomePriority(existing.outcome);
  const candidatePrio = outcomePriority(candidate.outcome);
  if (candidatePrio !== existingPrio) return candidatePrio > existingPrio;
  const existingEnd = Date.parse(existing.endedAt);
  const candidateEnd = Date.parse(candidate.endedAt);
  if (Number.isFinite(existingEnd) && Number.isFinite(candidateEnd) && candidateEnd !== existingEnd) {
    return candidateEnd > existingEnd;
  }
  return candidate.durationMs >= existing.durationMs;
}

/**
 * Collapse duplicate/superseded session records:
 * 1. Multiple entries sharing a `sessionId` (e.g. interim `phone up` `closed` followed by `phone down` `destroyed` or `reaped`)
 *    collapse to the terminal / latest entry.
 * 2. Ephemeral `closed` entries whose `(provider, machineId)` and `startedAt` (within 5s) are covered by a later ephemeral
 *    `destroyed` or `reaped` entry (e.g. reaped from another checkout without the local active marker) are superseded.
 */
export function collapseSessions(records: readonly UsageRecord[]): UsageRecord[] {
  const bySessionId = new Map<string, UsageRecord>();
  for (const record of records) {
    const existing = bySessionId.get(record.sessionId);
    if (!existing || shouldReplaceRecord(existing, record)) {
      bySessionId.set(record.sessionId, record);
    }
  }

  const deduped = [...bySessionId.values()];
  const terminalEphemeral = deduped.filter((r) => r.mode === "ephemeral" && (r.outcome === "destroyed" || r.outcome === "reaped"));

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

/** Return the UTC calendar month (`YYYY-MM`) for `now`. */
export function currentUtcMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/** Parse and validate a `YYYY-MM` UTC month string into its half-open `[startMs, endMs)` bounds. */
export function parseMonth(month: string): { year: number; month: number; startMs: number; endMs: number } {
  const match = MONTH_RE.exec(month.trim());
  if (!match) {
    throw new Error(`Invalid --month "${month}" (expected YYYY-MM, e.g. 2026-12).`);
  }
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  const startMs = Date.UTC(year, monthNum - 1, 1);
  const endMs = Date.UTC(year, monthNum, 1);
  return { year, month: monthNum, startMs, endMs };
}

function resolveProviderBudget(provider: string, config?: UsageConfig): { budget: ProviderBudget | undefined; override: ProviderBudget | undefined } {
  const defaults = DEFAULT_PROVIDER_BUDGETS[provider];
  const override = config?.budgets?.[provider];
  if (!defaults && !override) return { budget: undefined, override: undefined };
  const merged: ProviderBudget = {
    ...defaults,
    ...override,
    warnAt: override?.warnAt ?? config?.warnAt ?? defaults?.warnAt ?? DEFAULT_WARN_AT,
  };
  return { budget: merged, override };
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

export function formatBudgetAmount(value: number, unit: BudgetUnit): string {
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

export interface SummarizeUsageOptions {
  ledgerPath?: string;
  /** UTC month (`YYYY-MM`). Ignored when `all` is true. Defaults to current UTC month. */
  month?: string;
  /** Summarize all recorded sessions across all months instead of a single month. */
  all?: boolean;
  /** Filter summary to a single provider name. */
  provider?: string;
  /** Optional usage config (budget overrides and warning threshold). */
  config?: UsageConfig;
  /** Reference clock for defaulting the current month. */
  now?: Date;
  /** Optional pre-loaded records (bypasses reading from disk; useful for unit tests). */
  records?: readonly UsageRecord[];
  /** Include in-flight active session markers when reading from disk. Default `true` when `records` is omitted. */
  includeActive?: boolean;
}

/** Roll up ledger records per provider and evaluate against default or configured free-tier budgets. */
export function summarizeUsage(options: SummarizeUsageOptions = {}): UsageSummary {
  const all = options.all === true;
  const monthLabel = all ? "all" : (options.month ?? currentUtcMonth(options.now));
  const window = all ? undefined : parseMonth(monthLabel);

  let rawRecords: readonly UsageRecord[];
  let skippedLines = 0;
  let ledgerPath: string;
  if (options.records !== undefined) {
    rawRecords = options.records;
    ledgerPath = options.ledgerPath ?? resolveLedgerPath(options.config?.ledgerPath) ?? defaultLedgerPath();
  } else {
    const explicitLedger = options.ledgerPath ?? options.config?.ledgerPath;
    const loaded = readUsageLedger(explicitLedger);
    skippedLines = loaded.skippedLines;
    ledgerPath = loaded.ledgerPath;
    if (options.includeActive !== false) {
      const nowMs = (options.now ?? new Date()).getTime();
      const activeRecords = listActiveSessions(explicitLedger).map((active) => activeSessionToUsageRecord(active, nowMs));
      rawRecords = activeRecords.length > 0 ? [...loaded.records, ...activeRecords] : loaded.records;
    } else {
      rawRecords = loaded.records;
    }
  }

  const collapsed = collapseSessions(rawRecords);
  const filterProvider = options.provider?.trim();

  interface ProviderAccumulator {
    provider: string;
    sessions: number;
    reapedSessions: number;
    durationMs: number;
    billedDurationMs: number;
    phoneDurationMs: number;
    vcpuHoursSum: number;
    hasVcpuHours: boolean;
    estimatedUsdSum: number;
    hasEstimatedUsd: boolean;
    preflightSessions: number;
    preflightEstimatedMinutesSum: number;
    preflightActualMinutesSum: number;
    preflightHasCost: boolean;
    preflightEstimatedCostUsdSum: number;
    preflightActualCostUsdSum: number;
    byPurpose: Map<string, { sessions: number; durationMs: number; billedDurationMs: number; phoneDurationMs: number }>;
  }

  const byProvider = new Map<string, ProviderAccumulator>();

  for (const record of collapsed) {
    if (filterProvider && record.provider !== filterProvider) continue;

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

    const { budget, override } = resolveProviderBudget(record.provider, options.config);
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
        hasVcpuHours: false,
        estimatedUsdSum: 0,
        hasEstimatedUsd: false,
        preflightSessions: 0,
        preflightEstimatedMinutesSum: 0,
        preflightActualMinutesSum: 0,
        preflightHasCost: false,
        preflightEstimatedCostUsdSum: 0,
        preflightActualCostUsdSum: 0,
        byPurpose: new Map(),
      };
      byProvider.set(record.provider, acc);
    }

    const multiplier = normalizeBillingMultiplier(record.billingMultiplier) ?? 1;
    const billedDurationMs = effectiveDurationMs * multiplier;

    acc.sessions += 1;
    if (record.outcome === "reaped") acc.reapedSessions += 1;
    acc.durationMs += effectiveDurationMs;
    acc.billedDurationMs += billedDurationMs;
    const isPhone = record.purpose === "phone";
    if (isPhone) acc.phoneDurationMs += effectiveDurationMs;

    const hours = effectiveDurationMs / 3_600_000;
    const vcpuValue =
      override?.vcpus !== undefined
        ? hours * override.vcpus
        : record.units.vcpuHours !== undefined
          ? record.units.vcpuHours * ratio
          : budget?.vcpus !== undefined
            ? hours * budget.vcpus
            : undefined;
    if (vcpuValue !== undefined) {
      acc.vcpuHoursSum += vcpuValue;
      acc.hasVcpuHours = true;
    }

    const usdValue =
      override?.usdPerHour !== undefined
        ? hours * override.usdPerHour
        : record.units.estimatedUsd !== undefined
          ? record.units.estimatedUsd * ratio
          : budget?.usdPerHour !== undefined
            ? hours * budget.usdPerHour
            : undefined;
    if (usdValue !== undefined) {
      acc.estimatedUsdSum += usdValue;
      acc.hasEstimatedUsd = true;
    }

    if (record.estimatedMinutes !== undefined) {
      acc.preflightSessions += 1;
      acc.preflightEstimatedMinutesSum += record.estimatedMinutes * ratio;
      acc.preflightActualMinutesSum += billedDurationMs / 60_000;
      if (record.estimatedCostUsd !== undefined && usdValue !== undefined) {
        acc.preflightHasCost = true;
        acc.preflightEstimatedCostUsdSum += record.estimatedCostUsd * ratio;
        acc.preflightActualCostUsdSum += usdValue;
      }
    }

    const pEntry = acc.byPurpose.get(record.purpose) ?? {
      sessions: 0,
      durationMs: 0,
      billedDurationMs: 0,
      phoneDurationMs: 0,
    };
    pEntry.sessions += 1;
    pEntry.durationMs += effectiveDurationMs;
    pEntry.billedDurationMs += billedDurationMs;
    if (isPhone) pEntry.phoneDurationMs += effectiveDurationMs;
    acc.byPurpose.set(record.purpose, pEntry);
  }

  const providers: ProviderUsageSummary[] = [];
  let totalSessions = 0;
  let totalDurationMs = 0;
  let totalBilledDurationMs = 0;
  let totalPhoneDurationMs = 0;
  let totalPreflightSessions = 0;
  let totalPreflightEstimatedMinutes = 0;
  let totalPreflightActualMinutes = 0;
  let totalPreflightHasCost = false;
  let totalPreflightEstimatedCostUsd = 0;
  let totalPreflightActualCostUsd = 0;

  for (const acc of byProvider.values()) {
    totalSessions += acc.sessions;
    totalDurationMs += acc.durationMs;
    totalBilledDurationMs += acc.billedDurationMs;
    totalPhoneDurationMs += acc.phoneDurationMs;
    totalPreflightSessions += acc.preflightSessions;
    totalPreflightEstimatedMinutes += acc.preflightEstimatedMinutesSum;
    totalPreflightActualMinutes += acc.preflightActualMinutesSum;
    if (acc.preflightHasCost) {
      totalPreflightHasCost = true;
      totalPreflightEstimatedCostUsd += acc.preflightEstimatedCostUsdSum;
      totalPreflightActualCostUsd += acc.preflightActualCostUsdSum;
    }

    const machineMinutes = roundTo(acc.billedDurationMs / 60_000, 2);
    const phoneHours = roundTo(acc.phoneDurationMs / 3_600_000, 3);
    const vcpuHours = acc.hasVcpuHours ? roundTo(acc.vcpuHoursSum, 3) : undefined;
    const estimatedUsd = acc.hasEstimatedUsd ? roundTo(acc.estimatedUsdSum, 4) : undefined;

    const byPurpose: Record<string, PurposeBreakdown> = {};
    for (const [purpose, entry] of [...acc.byPurpose.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      byPurpose[purpose] = {
        sessions: entry.sessions,
        durationMs: entry.durationMs,
        machineMinutes: roundTo(entry.billedDurationMs / 60_000, 2),
        phoneHours: roundTo(entry.phoneDurationMs / 3_600_000, 3),
      };
    }

    const { budget: resolvedBudget } = resolveProviderBudget(acc.provider, options.config);
    let budgetUsage: ProviderBudgetUsage | undefined;
    let status: BudgetStatus = "unmetered";
    let warning: string | undefined;

    if (!all && resolvedBudget?.limit !== undefined && resolvedBudget.limit > 0 && resolvedBudget.unit) {
      const unit = resolvedBudget.unit;
      const used =
        unit === "vcpuHours"
          ? (vcpuHours ?? roundTo((acc.durationMs / 3_600_000) * (resolvedBudget.vcpus ?? 1), 3))
          : unit === "usd"
            ? (estimatedUsd ?? roundTo((acc.durationMs / 3_600_000) * (resolvedBudget.usdPerHour ?? 0), 4))
            : unit === "phoneHours"
              ? phoneHours
              : machineMinutes;
      const limit = resolvedBudget.limit;
      const remaining = roundTo(Math.max(0, limit - used), 3);
      const percentUsed = roundTo((used / limit) * 100, 1);
      const warnAt = resolvedBudget.warnAt ?? DEFAULT_WARN_AT;
      const budgetStatus: Exclude<BudgetStatus, "unmetered"> =
        used >= limit ? "exceeded" : used / limit >= warnAt ? "warning" : "ok";
      status = budgetStatus;

      budgetUsage = {
        ...(resolvedBudget.label ? { label: resolvedBudget.label } : {}),
        unit,
        used: roundTo(used, unit === "usd" ? 4 : 3),
        limit,
        remaining,
        percentUsed,
        warnAt,
        status: budgetStatus,
        ...(resolvedBudget.note ? { note: resolvedBudget.note } : {}),
      };

      const tierName = resolvedBudget.label ?? "free-tier";
      const progress = formatBudgetProgress(used, limit, unit);
      if (budgetStatus === "exceeded") {
        warning = `${acc.provider}: ${progress} (${percentUsed.toFixed(1)}%) — exceeded ${tierName} limit`;
      } else if (budgetStatus === "warning") {
        warning = `${acc.provider}: ${progress} (${percentUsed.toFixed(1)}%) — approaching ${tierName} limit (${formatBudgetAmount(remaining, unit)} remaining)`;
      }
    }

    let providerPreflight: EstimateVsActualSummary | undefined;
    if (acc.preflightSessions > 0) {
      const estMin = roundTo(acc.preflightEstimatedMinutesSum, 2);
      const actMin = roundTo(acc.preflightActualMinutesSum, 2);
      const estCost = acc.preflightHasCost ? roundTo(acc.preflightEstimatedCostUsdSum, 4) : undefined;
      const actCost = acc.preflightHasCost ? roundTo(acc.preflightActualCostUsdSum, 4) : undefined;
      providerPreflight = {
        sessions: acc.preflightSessions,
        estimatedMinutes: estMin,
        actualMinutes: actMin,
        deltaMinutes: roundTo(actMin - estMin, 2),
        ...(estCost !== undefined && actCost !== undefined
          ? {
              estimatedCostUsd: estCost,
              actualCostUsd: actCost,
              deltaCostUsd: roundTo(actCost - estCost, 4),
            }
          : {}),
      };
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
      ...(providerPreflight !== undefined ? { preflight: providerPreflight } : {}),
      byPurpose,
      ...(budgetUsage ? { budget: budgetUsage } : {}),
      status,
      ...(resolvedBudget?.note ? { note: resolvedBudget.note } : {}),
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

  const warnings = providers.map((p) => p.warning).filter((w): w is string => w !== undefined);

  let totalPreflight: EstimateVsActualSummary | undefined;
  if (totalPreflightSessions > 0) {
    const estMin = roundTo(totalPreflightEstimatedMinutes, 2);
    const actMin = roundTo(totalPreflightActualMinutes, 2);
    const estCost = totalPreflightHasCost ? roundTo(totalPreflightEstimatedCostUsd, 4) : undefined;
    const actCost = totalPreflightHasCost ? roundTo(totalPreflightActualCostUsd, 4) : undefined;
    totalPreflight = {
      sessions: totalPreflightSessions,
      estimatedMinutes: estMin,
      actualMinutes: actMin,
      deltaMinutes: roundTo(actMin - estMin, 2),
      ...(estCost !== undefined && actCost !== undefined
        ? {
            estimatedCostUsd: estCost,
            actualCostUsd: actCost,
            deltaCostUsd: roundTo(actCost - estCost, 4),
          }
        : {}),
    };
  }

  return {
    month: monthLabel,
    ledgerPath,
    totalSessions,
    totalDurationMs,
    totalMachineMinutes: roundTo(totalBilledDurationMs / 60_000, 2),
    totalPhoneHours: roundTo(totalPhoneDurationMs / 3_600_000, 3),
    ...(totalPreflight !== undefined ? { preflight: totalPreflight } : {}),
    providers,
    warnings,
    skippedLines,
  };
}

function formatPurposes(byPurpose: Record<string, PurposeBreakdown>): string {
  const entries = Object.entries(byPurpose);
  if (!entries.length) return "-";
  return entries.map(([name, info]) => `${name}:${info.sessions}`).join(", ");
}

function formatBudgetCell(p: ProviderUsageSummary): string {
  if (p.budget) {
    return `${formatBudgetProgress(p.budget.used, p.budget.limit, p.budget.unit)} (${p.budget.percentUsed.toFixed(1)}%)`;
  }
  if (p.vcpuHours !== undefined && p.vcpuHours > 0) {
    return `${p.vcpuHours.toFixed(1)} vCPU-h (unmetered)`;
  }
  if (p.estimatedUsd !== undefined && p.estimatedUsd > 0) {
    return `$${p.estimatedUsd.toFixed(2)} (unmetered)`;
  }
  return "unmetered";
}

function formatStatusCell(p: ProviderUsageSummary): string {
  if (p.budget?.status === "exceeded") return `EXCEEDED (${Math.round(p.budget.percentUsed)}%)`;
  if (p.budget?.status === "warning") return `WARN (${Math.round(p.budget.percentUsed)}%)`;
  return "ok";
}

/** Format the per-provider rows as an aligned terminal table (empty string when no providers). */
export function formatUsageTable(summary: UsageSummary): string {
  if (!summary.providers.length) return "";
  const rows: string[][] = [
    ["PROVIDER", "SESSIONS", "PURPOSES", "MACHINE-MIN", "PHONE-H", "BUDGET", "STATUS"],
    ...summary.providers.map((p) => [
      p.provider,
      p.reapedSessions > 0 ? `${p.sessions} (${p.reapedSessions} reaped)` : String(p.sessions),
      formatPurposes(p.byPurpose),
      `${p.machineMinutes.toFixed(1)}m`,
      p.phoneHours > 0 ? `${p.phoneHours.toFixed(2)}h` : "-",
      formatBudgetCell(p),
      formatStatusCell(p),
    ]),
  ];
  return formatTable(rows);
}

function formatSignedDelta(value: number, decimals: number, prefix = "", suffix = ""): string {
  const sign = value >= 0 ? "+" : "-";
  return `${sign}${prefix}${Math.abs(value).toFixed(decimals)}${suffix}`;
}

/** Format a complete human-readable usage report (header + table, or an empty-state message). */
export function formatUsageReport(summary: UsageSummary): string {
  const period = summary.month === "all" ? "all time" : summary.month;
  if (!summary.providers.length) {
    return `Usage (${period}): no sessions recorded.`;
  }
  const phonePart = summary.totalPhoneHours > 0 ? `, ${summary.totalPhoneHours.toFixed(2)} phone-h` : "";
  const header = `Usage (${period}): ${summary.totalSessions} session${summary.totalSessions === 1 ? "" : "s"}, ${summary.totalMachineMinutes.toFixed(1)} machine-min${phonePart}`;
  let out = `${header}\n\n${formatUsageTable(summary)}`;
  if (summary.preflight) {
    const lines = [
      `Preflight estimate vs actual (${summary.preflight.sessions} session${summary.preflight.sessions === 1 ? "" : "s"}):`,
    ];
    for (const p of summary.providers) {
      if (!p.preflight) continue;
      const pf = p.preflight;
      const minPart = `est ${pf.estimatedMinutes.toFixed(1)}m / act ${pf.actualMinutes.toFixed(1)}m (${formatSignedDelta(pf.deltaMinutes, 1, "", "m")})`;
      const costPart =
        pf.estimatedCostUsd !== undefined && pf.actualCostUsd !== undefined && pf.deltaCostUsd !== undefined
          ? `  est $${pf.estimatedCostUsd.toFixed(4)} / act $${pf.actualCostUsd.toFixed(4)} (${formatSignedDelta(pf.deltaCostUsd, 4, "$")})`
          : "";
      lines.push(`  ${p.provider}  ${minPart}${costPart}`);
    }
    out += `\n\n${lines.join("\n")}`;
  }
  return out;
}
