import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isDatabase, type Database } from "./database.js";
import {
  activeSessionToUsageRecord,
  ActiveSessionSchema,
  currentUtcMonth,
  estimateUnits,
  listActiveSessions,
  openLedger,
  parseMonth,
  readUsageLedger,
  resolveActiveUsageConfig,
  resolveLedgerPath,
  resolveProviderBudget,
  sanitizeIdentifier,
  summarizeUsage,
  UsageRecordSchema,
  type BudgetUnit,
  type ProviderBudget,
  type UsageConfig,
  type UsageRecord,
} from "./usage.js";

/** Default concurrent ephemeral machine cap applied to `check` and `run` when unconfigured. */
export const DEFAULT_MAX_CONCURRENT_EPHEMERAL = 4;

const DEFAULT_ESTIMATED_MINUTES = 60;
const DISABLED_LEDGER_KEY = "\0disabled";
const CAPPED_EPHEMERAL_PURPOSES = new Set(["check", "run"]);

class ReservationRejectedError extends Error {}

const RESERVATIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS budget_reservations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  purpose TEXT NOT NULL,
  pid INTEGER NOT NULL,
  machine_id TEXT,
  session_id TEXT,
  estimated_minutes REAL NOT NULL,
  billing_multiplier REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS budget_reservations_provider ON budget_reservations(provider, expires_at);
`;

interface ReservationRow {
  id: string;
  provider: string;
  purpose: string;
  pid: number;
  machine_id: string | null;
  session_id: string | null;
  estimated_minutes: number;
  billing_multiplier: number;
  created_at: number;
  expires_at: number;
}

export interface ReserveCapacityInput {
  provider: string;
  purpose: string;
  estimatedMinutes: number;
  billingMultiplier?: number;
  ledgerPath?: string;
  config?: UsageConfig;
  maxConcurrent?: number;
  pid?: number;
  now?: () => Date;
}

export interface ReservationHandle {
  readonly id: string;
  bind(machineId: string, sessionId?: string): void;
  release(): void;
}

const memoryBuckets = new Map<string, Map<string, ReservationRow>>();

function memoryKey(resolved: string | undefined): string {
  return resolved !== undefined ? resolve(resolved) : DISABLED_LEDGER_KEY;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function ensureReservationsTable(db: Database): void {
  db.exec(RESERVATIONS_SCHEMA);
}

function hasReservationsTable(db: Database): boolean {
  return Boolean(db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='budget_reservations'"));
}

function resolveConcurrencyCap(
  provider: string,
  purpose: string,
  explicit: number | undefined,
  config: UsageConfig | undefined,
): { cap: number; scope: "provider" | "provider_purpose" } | undefined {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return { cap: Math.floor(explicit), scope: "provider_purpose" };
  }
  const configured = config?.maxConcurrent;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return { cap: Math.floor(configured), scope: "provider_purpose" };
  }
  if (configured && typeof configured === "object") {
    const perProvider = configured[provider];
    if (perProvider !== undefined && Number.isFinite(perProvider) && perProvider > 0) {
      return { cap: Math.floor(perProvider), scope: "provider" };
    }
  }
  if (CAPPED_EPHEMERAL_PURPOSES.has(purpose)) {
    return { cap: DEFAULT_MAX_CONCURRENT_EPHEMERAL, scope: "provider_purpose" };
  }
  return undefined;
}

function reservationUnits(
  provider: string,
  purpose: string,
  estimatedMinutes: number,
  billingMultiplier: number,
  budget: ProviderBudget,
  unit: BudgetUnit,
): number {
  const estimated = estimateUnits(provider, purpose, estimatedMinutes * 60_000, budget, billingMultiplier);
  switch (unit) {
    case "machineMinutes":
      return estimated.machineMinutes;
    case "phoneHours":
      return estimated.phoneHours;
    case "vcpuHours":
      return estimated.vcpuHours ?? roundTo((estimatedMinutes / 60) * (budget.vcpus ?? 1), 6);
    case "usd":
      return estimated.estimatedUsd ?? roundTo((estimatedMinutes / 60) * (budget.usdPerHour ?? 0), 6);
  }
}

function loadSqliteProviderRecords(
  db: Database,
  provider: string,
  monthStartMs: number,
  nowMs: number,
  reservedSessionIds: ReadonlySet<string>,
  reservedMachineIds: ReadonlySet<string>,
): UsageRecord[] {
  const records: UsageRecord[] = [];
  const usageRows = db.all<{ record: string }>(
    "SELECT record FROM usage WHERE provider=? AND ended>=?",
    provider,
    Math.floor(monthStartMs / 1000),
  );
  for (const row of usageRows) {
    try {
      const parsed = UsageRecordSchema.safeParse(JSON.parse(row.record));
      if (parsed.success) records.push(parsed.data);
    } catch {
      // Ignore malformed usage rows.
    }
  }
  const activeRows = db.all<{ record: string }>(
    "SELECT record FROM active_sessions WHERE provider=?",
    provider,
  );
  for (const row of activeRows) {
    try {
      const parsed = ActiveSessionSchema.safeParse(JSON.parse(row.record));
      if (!parsed.success) continue;
      if (reservedSessionIds.has(parsed.data.sessionId) || reservedMachineIds.has(parsed.data.machineId)) continue;
      records.push(activeSessionToUsageRecord(parsed.data, nowMs));
    } catch {
      // Ignore malformed active session rows.
    }
  }
  return records;
}

function loadJsonlProviderRecords(
  resolved: string | undefined,
  provider: string,
  nowMs: number,
  reservedSessionIds: ReadonlySet<string>,
  reservedMachineIds: ReadonlySet<string>,
): UsageRecord[] {
  if (resolved === undefined) return [];
  const records: UsageRecord[] = readUsageLedger(resolved).records.filter((r) => r.provider === provider);
  for (const active of listActiveSessions(resolved)) {
    if (active.provider !== provider) continue;
    if (reservedSessionIds.has(active.sessionId) || reservedMachineIds.has(active.machineId)) continue;
    records.push(activeSessionToUsageRecord(active, nowMs));
  }
  return records;
}

function checkAdmission(
  liveRows: readonly ReservationRow[],
  params: {
    provider: string;
    purpose: string;
    estimatedMinutes: number;
    billingMultiplier: number;
    config: UsageConfig | undefined;
    maxConcurrent: number | undefined;
    nowDate: Date;
  },
  loadRecords: (reservedSessionIds: ReadonlySet<string>, reservedMachineIds: ReadonlySet<string>, monthStartMs: number) => UsageRecord[],
): void {
  const { provider, purpose, estimatedMinutes, billingMultiplier, config, maxConcurrent, nowDate } = params;
  const capInfo = resolveConcurrencyCap(provider, purpose, maxConcurrent, config);
  if (capInfo) {
    const activeCount = liveRows.filter((row) =>
      capInfo.scope === "provider" ? row.provider === provider : row.provider === provider && row.purpose === purpose,
    ).length;
    if (activeCount >= capInfo.cap) {
      const scopeLabel = capInfo.scope === "provider"
        ? `${activeCount}/${capInfo.cap} active`
        : `${purpose}: ${activeCount}/${capInfo.cap} active`;
      throw new ReservationRejectedError(
        `Concurrency limit reached for ${provider} (${scopeLabel}). Wait for an active machine to finish, run \`agenthaul reap\`, or raise \`usage.maxConcurrent\` / \`--max-machines\`.`,
      );
    }
  }

  const { budget: resolvedBudget } = resolveProviderBudget(provider, config);
  if (
    config?.enforce === false ||
    resolvedBudget?.limit === undefined ||
    resolvedBudget.limit <= 0 ||
    !resolvedBudget.unit
  ) {
    return;
  }

  const unit = resolvedBudget.unit;
  const limit = resolvedBudget.limit;
  const month = currentUtcMonth(nowDate);
  const window = parseMonth(month);

  let existingReserved = 0;
  const reservedSessionIds = new Set<string>();
  const reservedMachineIds = new Set<string>();
  for (const row of liveRows) {
    if (row.provider !== provider) continue;
    existingReserved += reservationUnits(
      row.provider,
      row.purpose,
      row.estimated_minutes,
      row.billing_multiplier,
      resolvedBudget,
      unit,
    );
    if (row.session_id) reservedSessionIds.add(row.session_id);
    if (row.machine_id) reservedMachineIds.add(row.machine_id);
  }

  const providerRecords = loadRecords(reservedSessionIds, reservedMachineIds, window.startMs);
  const used =
    summarizeUsage({
      records: providerRecords,
      month,
      provider,
      ...(config ? { config } : {}),
      now: nowDate,
    }).providers.find((p) => p.provider === provider)?.budget?.used ?? 0;

  const candidateUnits = reservationUnits(provider, purpose, estimatedMinutes, billingMultiplier, resolvedBudget, unit);
  if (used + existingReserved >= limit || (existingReserved > 0 && used + existingReserved + candidateUnits > limit)) {
    throw new ReservationRejectedError(
      `Monthly budget exhausted for ${provider} (${used.toFixed(2)} used, ${existingReserved.toFixed(2)} reserved, ${candidateUnits.toFixed(2)} requested, limit ${limit} ${unit}).`,
    );
  }
}

/**
 * Atomically check concurrency caps and monthly provider budgets and record an in-flight reservation.
 * Uses a single SQLite `BEGIN IMMEDIATE` transaction for `.db`/`.sqlite`/`.sqlite3` ledgers, or an
 * in-process Map keyed by resolved ledger path for JSONL / disabled ledgers.
 */
export function reserveCapacity(input: ReserveCapacityInput): ReservationHandle {
  const provider = sanitizeIdentifier(input.provider, "unknown");
  const purpose = sanitizeIdentifier(input.purpose, "session");
  const estimatedMinutes =
    Number.isFinite(input.estimatedMinutes) && input.estimatedMinutes > 0
      ? input.estimatedMinutes
      : DEFAULT_ESTIMATED_MINUTES;
  const billingMultiplier =
    input.billingMultiplier !== undefined && Number.isFinite(input.billingMultiplier) && input.billingMultiplier > 0
      ? input.billingMultiplier
      : 1;
  const nowDate = input.now?.() ?? new Date();
  const nowMs = Math.round(nowDate.getTime());
  const expiresAt = nowMs + Math.max(1, Math.round(estimatedMinutes * 60_000));
  const pid = input.pid ?? process.pid;
  const id = randomUUID();
  const config = resolveActiveUsageConfig(input.config);
  const resolved = resolveLedgerPath(input.ledgerPath);
  const row: ReservationRow = {
    id,
    provider,
    purpose,
    pid,
    machine_id: null,
    session_id: null,
    estimated_minutes: estimatedMinutes,
    billing_multiplier: billingMultiplier,
    created_at: nowMs,
    expires_at: expiresAt,
  };

  const capInfo = resolveConcurrencyCap(provider, purpose, input.maxConcurrent, config);
  const { budget: resolvedBudget } = resolveProviderBudget(provider, config);
  const hasEnforcedBudget =
    config?.enforce !== false &&
    resolvedBudget?.limit !== undefined &&
    resolvedBudget.limit > 0 &&
    Boolean(resolvedBudget.unit);
  const mustPersist = Boolean(capInfo) || hasEnforcedBudget;

  if (resolved !== undefined && isDatabase(resolved)) {
    try {
      const db = openLedger(resolved);
      db.transaction(() => {
        ensureReservationsTable(db);
        db.run("DELETE FROM budget_reservations WHERE expires_at <= ?", nowMs);
        const unbound = db.all<{ id: string; pid: number }>(
          "SELECT id, pid FROM budget_reservations WHERE machine_id IS NULL",
        );
        for (const stale of unbound) {
          if (!isProcessAlive(stale.pid)) {
            db.run("DELETE FROM budget_reservations WHERE id = ?", stale.id);
          }
        }
        const liveRows = db.all<ReservationRow>(
          "SELECT id, provider, purpose, pid, machine_id, session_id, estimated_minutes, billing_multiplier, created_at, expires_at FROM budget_reservations WHERE provider = ?",
          provider,
        );
        checkAdmission(
          liveRows,
          {
            provider,
            purpose,
            estimatedMinutes,
            billingMultiplier,
            config,
            maxConcurrent: input.maxConcurrent,
            nowDate,
          },
          (reservedSessionIds, reservedMachineIds, monthStartMs) =>
            loadSqliteProviderRecords(db, provider, monthStartMs, nowMs, reservedSessionIds, reservedMachineIds),
        );
        db.run(
          `INSERT INTO budget_reservations(
            id, provider, purpose, pid, machine_id, session_id, estimated_minutes, billing_multiplier, created_at, expires_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
          row.id,
          row.provider,
          row.purpose,
          row.pid,
          null,
          null,
          row.estimated_minutes,
          row.billing_multiplier,
          row.created_at,
          row.expires_at,
        );
      });

      let released = false;
      return {
        id,
        bind(machineId: string, sessionId?: string): void {
          if (released) return;
          const cleanMachine = sanitizeIdentifier(machineId, machineId);
          const cleanSession = sessionId !== undefined ? sanitizeIdentifier(sessionId, sessionId) : null;
          try {
            db.run(
              "UPDATE budget_reservations SET machine_id = ?, session_id = ? WHERE id = ?",
              cleanMachine,
              cleanSession,
              id,
            );
          } catch {
            // Best-effort only: never break or leak an already-created machine on ledger errors.
          }
        },
        release(): void {
          if (released) return;
          released = true;
          try {
            db.run("DELETE FROM budget_reservations WHERE id = ?", id);
          } catch {
            // Best-effort cleanup.
          }
        },
      };
    } catch (error) {
      if (error instanceof ReservationRejectedError || mustPersist) {
        throw error;
      }
      // Unmetered and uncapped runs fall back to the in-memory bucket if SQLite is read-only or unwritable.
    }
  }

  const key = memoryKey(resolved);
  let bucket = memoryBuckets.get(key);
  if (!bucket) {
    bucket = new Map();
    memoryBuckets.set(key, bucket);
  }
  for (const [entryId, entry] of bucket) {
    if (entry.expires_at <= nowMs || (entry.machine_id === null && !isProcessAlive(entry.pid))) {
      bucket.delete(entryId);
    }
  }
  const liveRows = [...bucket.values()].filter((entry) => entry.provider === provider);
  try {
    checkAdmission(
      liveRows,
      {
        provider,
        purpose,
        estimatedMinutes,
        billingMultiplier,
        config,
        maxConcurrent: input.maxConcurrent,
        nowDate,
      },
      (reservedSessionIds, reservedMachineIds) =>
        loadJsonlProviderRecords(resolved, provider, nowMs, reservedSessionIds, reservedMachineIds),
    );
  } catch (error) {
    if (bucket.size === 0) memoryBuckets.delete(key);
    throw error;
  }
  bucket.set(id, row);

  let released = false;
  return {
    id,
    bind(machineId: string, sessionId?: string): void {
      if (released) return;
      const entry = memoryBuckets.get(key)?.get(id);
      if (!entry) return;
      entry.machine_id = sanitizeIdentifier(machineId, machineId);
      entry.session_id = sessionId !== undefined ? sanitizeIdentifier(sessionId, sessionId) : null;
    },
    release(): void {
      if (released) return;
      released = true;
      const currentBucket = memoryBuckets.get(key);
      if (!currentBucket) return;
      currentBucket.delete(id);
      if (currentBucket.size === 0) memoryBuckets.delete(key);
    },
  };
}

/** Release any budget reservations bound to `(provider, machineId)`. Best-effort: never throws. */
export function releaseReservationByMachine(provider: string, machineId: string, ledgerPath?: string): void {
  const cleanProvider = sanitizeIdentifier(provider, "unknown");
  const cleanMachine = sanitizeIdentifier(machineId, "unknown");
  const resolved = resolveLedgerPath(ledgerPath);
  if (resolved !== undefined && isDatabase(resolved)) {
    try {
      if (existsSync(resolved)) {
        const db = openLedger(resolved);
        if (hasReservationsTable(db)) {
          db.run("DELETE FROM budget_reservations WHERE provider = ? AND machine_id = ?", cleanProvider, cleanMachine);
        }
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  const key = memoryKey(resolved);
  const bucket = memoryBuckets.get(key);
  if (!bucket) return;
  for (const [entryId, entry] of bucket) {
    if (entry.provider === cleanProvider && entry.machine_id === cleanMachine) {
      bucket.delete(entryId);
    }
  }
  if (bucket.size === 0) memoryBuckets.delete(key);
}

/** Release any budget reservations bound to `sessionId`. Best-effort: never throws. */
export function releaseReservationBySession(sessionId: string, ledgerPath?: string): void {
  const cleanSession = sanitizeIdentifier(sessionId, "unknown");
  const resolved = resolveLedgerPath(ledgerPath);
  if (resolved !== undefined && isDatabase(resolved)) {
    try {
      if (existsSync(resolved)) {
        const db = openLedger(resolved);
        if (hasReservationsTable(db)) {
          db.run("DELETE FROM budget_reservations WHERE session_id = ?", cleanSession);
        }
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  const key = memoryKey(resolved);
  const bucket = memoryBuckets.get(key);
  if (!bucket) return;
  for (const [entryId, entry] of bucket) {
    if (entry.session_id === cleanSession) {
      bucket.delete(entryId);
    }
  }
  if (bucket.size === 0) memoryBuckets.delete(key);
}
