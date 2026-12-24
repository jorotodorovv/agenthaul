import { existsSync } from "node:fs";
import { isDatabase } from "../../core/database.js";
import { openLedger, resolveLedgerPath } from "../../core/usage.js";

export interface SnapshotHealthKey {
  provider: string;
  snapshot: string;
  snapshotId: string;
}

export interface SnapshotRecoveryOptions {
  /** Consecutive Quick Boot failures on the same snapshot ID before quarantining it. Default `2`. */
  quarantineThreshold?: number;
  /** Maximum automatic recovery rebuild attempts per failing snapshot ID. Default `2`. */
  maxAutoRebuilds?: number;
  /** Initial cooldown in minutes between failed automatic recovery rebuilds (doubles on failure, capped at 60m). Default `15`. */
  rebuildCooldownMinutes?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional ledger path override for tests. */
  ledgerPath?: string;
}

export interface SnapshotHealthRecord {
  provider: string;
  snapshot: string;
  snapshotId: string;
  consecutiveFailures: number;
  quarantinedAt?: string;
  quarantineReason?: string;
  lastFailureAt?: string;
  lastFailureReason?: string;
  lastSuccessAt?: string;
  rebuildAttempts: number;
  lastRebuildAttemptAt?: string;
  lastRebuildFailedAt?: string;
  cooldownUntil?: string;
}

const DEFAULT_QUARANTINE_THRESHOLD = 2;
const DEFAULT_MAX_AUTO_REBUILDS = 2;
const DEFAULT_REBUILD_COOLDOWN_MINUTES = 15;
const MAX_COOLDOWN_MINUTES = 60;

const memoryStore = new Map<string, SnapshotHealthRecord>();

function compositeKey(key: SnapshotHealthKey): string {
  return `${key.provider}\0${key.snapshot}\0${key.snapshotId}`;
}

function defaultRecord(key: SnapshotHealthKey): SnapshotHealthRecord {
  return {
    provider: key.provider,
    snapshot: key.snapshot,
    snapshotId: key.snapshotId,
    consecutiveFailures: 0,
    rebuildAttempts: 0,
  };
}

/**
 * Resolve the persistent SQLite database backing snapshot health state.
 * JSONL usage ledgers share `<ledger>.db` (matching HTTP MCP daemon workers) so all processes
 * coordinate via SQLite `BEGIN IMMEDIATE` transactions with OS-enforced locking.
 */
function storeTarget(ledgerOverride?: string): { kind: "db"; path: string } | { kind: "memory" } {
  const ledger = ledgerOverride !== undefined ? ledgerOverride : resolveLedgerPath();
  if (!ledger) return { kind: "memory" };
  return { kind: "db", path: isDatabase(ledger) ? ledger : `${ledger}.db` };
}

function ensureTable(path: string) {
  const db = openLedger(path);
  db.exec(`CREATE TABLE IF NOT EXISTS phone_snapshot_health (
    provider TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY(provider, snapshot, snapshot_id)
  )`);
  return db;
}

function readRecord(key: SnapshotHealthKey, ledgerOverride?: string): SnapshotHealthRecord | undefined {
  const target = storeTarget(ledgerOverride);
  try {
    if (target.kind === "memory") return memoryStore.get(compositeKey(key));
    if (!existsSync(target.path)) return undefined;
    const db = ensureTable(target.path);
    const row = db.get<{ record: string }>(
      "SELECT record FROM phone_snapshot_health WHERE provider=? AND snapshot=? AND snapshot_id=?",
      key.provider,
      key.snapshot,
      key.snapshotId,
    );
    return row ? (JSON.parse(row.record) as SnapshotHealthRecord) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Atomically read, modify, and persist a snapshot health record within a single SQLite
 * `BEGIN IMMEDIATE` transaction so concurrent boots cannot overwrite newer state.
 */
function mutateRecord<T>(
  key: SnapshotHealthKey,
  ledgerOverride: string | undefined,
  fn: (prev: SnapshotHealthRecord) => { record: SnapshotHealthRecord; value: T },
): { value: T; persisted: boolean } {
  const target = storeTarget(ledgerOverride);
  if (target.kind === "memory") {
    const prev = memoryStore.get(compositeKey(key)) ?? defaultRecord(key);
    const { record, value } = fn(prev);
    memoryStore.set(compositeKey(key), record);
    return { value, persisted: true };
  }
  try {
    const db = ensureTable(target.path);
    const result = db.transaction(() => {
      const row = db.get<{ record: string }>(
        "SELECT record FROM phone_snapshot_health WHERE provider=? AND snapshot=? AND snapshot_id=?",
        key.provider,
        key.snapshot,
        key.snapshotId,
      );
      let prev = defaultRecord(key);
      if (row) {
        try {
          prev = JSON.parse(row.record) as SnapshotHealthRecord;
        } catch {
          prev = defaultRecord(key);
        }
      }
      const { record, value } = fn(prev);
      db.run(
        "INSERT OR REPLACE INTO phone_snapshot_health(provider, snapshot, snapshot_id, record) VALUES(?,?,?,?)",
        record.provider,
        record.snapshot,
        record.snapshotId,
        JSON.stringify(record),
      );
      return value;
    });
    return { value: result, persisted: true };
  } catch {
    const fallbackPrev = readRecord(key, ledgerOverride) ?? defaultRecord(key);
    const { value } = fn(fallbackPrev);
    return { value, persisted: false };
  }
}

/** Read current health state for a specific snapshot ID. */
export function getSnapshotHealth(key: SnapshotHealthKey, options: Pick<SnapshotRecoveryOptions, "ledgerPath"> = {}): SnapshotHealthRecord | undefined {
  return readRecord(key, options.ledgerPath);
}

/** Whether Quick Boot should be skipped because this snapshot ID has been quarantined. */
export function isSnapshotQuarantined(key: SnapshotHealthKey, options: Pick<SnapshotRecoveryOptions, "ledgerPath"> = {}): boolean {
  return Boolean(readRecord(key, options.ledgerPath)?.quarantinedAt);
}

/** Record a successful Quick Boot restore, resetting failure counters and clearing quarantine. */
export function recordQuickBootSuccess(
  key: SnapshotHealthKey,
  options: Pick<SnapshotRecoveryOptions, "now" | "ledgerPath"> = {},
): SnapshotHealthRecord {
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  return mutateRecord(key, options.ledgerPath, () => {
    const next: SnapshotHealthRecord = {
      ...defaultRecord(key),
      lastSuccessAt: nowIso,
    };
    return { record: next, value: next };
  }).value;
}

/**
 * Record a Quick Boot failure on `key`. Once `consecutiveFailures` reaches `quarantineThreshold`,
 * the snapshot ID is quarantined so subsequent runs skip bad restores immediately.
 */
export function recordQuickBootFailure(
  key: SnapshotHealthKey,
  reason: string,
  options: SnapshotRecoveryOptions = {},
): { record: SnapshotHealthRecord; newlyQuarantined: boolean } {
  const threshold = Math.max(1, options.quarantineThreshold ?? DEFAULT_QUARANTINE_THRESHOLD);
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  return mutateRecord(key, options.ledgerPath, (prev) => {
    const consecutiveFailures = prev.consecutiveFailures + 1;
    const wasQuarantined = Boolean(prev.quarantinedAt);
    const shouldQuarantine = wasQuarantined || consecutiveFailures >= threshold;
    const next: SnapshotHealthRecord = {
      ...prev,
      consecutiveFailures,
      lastFailureAt: nowIso,
      lastFailureReason: reason,
      ...(shouldQuarantine
        ? {
            quarantinedAt: prev.quarantinedAt ?? nowIso,
            quarantineReason: prev.quarantineReason ?? reason,
          }
        : {}),
    };
    return { record: next, value: { record: next, newlyQuarantined: !wasQuarantined && shouldQuarantine } };
  }).value;
}

/** Decide whether a quarantined snapshot is eligible for a bounded automatic recovery rebuild. */
export function canAttemptAutoRecovery(
  key: SnapshotHealthKey,
  options: SnapshotRecoveryOptions = {},
): { allowed: boolean; reason?: "not-quarantined" | "max-rebuilds" | "cooldown"; retryAfterMs?: number; record?: SnapshotHealthRecord } {
  const record = readRecord(key, options.ledgerPath);
  if (!record?.quarantinedAt) return { allowed: false, reason: "not-quarantined", ...(record ? { record } : {}) };

  const maxRebuilds = Math.max(0, options.maxAutoRebuilds ?? DEFAULT_MAX_AUTO_REBUILDS);
  if (record.rebuildAttempts >= maxRebuilds) {
    return { allowed: false, reason: "max-rebuilds", record };
  }

  const nowMs = (options.now ?? Date.now)();
  const cooldownMs = record.cooldownUntil ? Date.parse(record.cooldownUntil) : Number.NaN;
  if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
    return { allowed: false, reason: "cooldown", retryAfterMs: cooldownMs - nowMs, record };
  }

  return { allowed: true, record };
}

/**
 * Record the start of an automatic recovery rebuild attempt, applying an immediate cooldown guard
 * against rebuild storms. `persisted` is false when the guard could not be saved to durable storage.
 */
export function recordRecoveryAttempt(
  key: SnapshotHealthKey,
  options: SnapshotRecoveryOptions = {},
): SnapshotHealthRecord & { persisted: boolean } {
  const nowMs = (options.now ?? Date.now)();
  const baseMinutes = options.rebuildCooldownMinutes ?? DEFAULT_REBUILD_COOLDOWN_MINUTES;
  const { value, persisted } = mutateRecord(key, options.ledgerPath, (prev) => {
    const attempts = prev.rebuildAttempts + 1;
    const backoffMinutes = Math.min(MAX_COOLDOWN_MINUTES, baseMinutes * 2 ** (attempts - 1));
    const next: SnapshotHealthRecord = {
      ...prev,
      rebuildAttempts: attempts,
      lastRebuildAttemptAt: new Date(nowMs).toISOString(),
      cooldownUntil: new Date(nowMs + Math.round(backoffMinutes * 60_000)).toISOString(),
    };
    return { record: next, value: next };
  });
  return { ...value, persisted };
}

/** Record a failed automatic recovery rebuild so cooldown/retry limits stay enforced. */
export function recordRecoveryFailure(
  key: SnapshotHealthKey,
  options: SnapshotRecoveryOptions = {},
): SnapshotHealthRecord {
  const nowMs = (options.now ?? Date.now)();
  const baseMinutes = options.rebuildCooldownMinutes ?? DEFAULT_REBUILD_COOLDOWN_MINUTES;
  return mutateRecord(key, options.ledgerPath, (prev) => {
    const attempts = Math.max(1, prev.rebuildAttempts);
    const backoffMinutes = Math.min(MAX_COOLDOWN_MINUTES, baseMinutes * 2 ** (attempts - 1));
    const next: SnapshotHealthRecord = {
      ...prev,
      lastRebuildFailedAt: new Date(nowMs).toISOString(),
      cooldownUntil: new Date(nowMs + Math.round(backoffMinutes * 60_000)).toISOString(),
    };
    return { record: next, value: next };
  }).value;
}

/** Clear any quarantine state for a newly promoted snapshot ID. */
export function clearSnapshotHealth(key: SnapshotHealthKey, options: Pick<SnapshotRecoveryOptions, "now" | "ledgerPath"> = {}): void {
  recordQuickBootSuccess(key, options);
}
