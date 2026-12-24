import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Ctx, PhoneConfig } from "../../config.js";
import { isDatabase } from "../../core/database.js";
import { errorMessage } from "../../core/json.js";
import { log } from "../../core/log.js";
import { attach } from "../../core/machine.js";
import { runLocal } from "../../core/proc.js";
import { isNotFound } from "../../core/provider.js";
import { openLedger, resolveLedgerPath } from "../../core/usage.js";
import { normalizeExpoSdk } from "./expo.js";
import { phoneDefaults } from "./index.js";

const DEFAULT_REUSE_MAX_LIFETIME_MINUTES = 45;
const DEFAULT_REUSE_IDLE_TIMEOUT_MINUTES = 15;
const DEFAULT_REUSE_MAX_REUSES = 10;
const MIN_REMAINING_LIFETIME_MS = 5 * 60_000;
export const PROJECT_LABEL = "agenthaul_project";
export const REUSABLE_LABEL = "agenthaul_reusable";

export interface PooledPhone {
  machineId: string;
  projectKey: string;
  scope: string;
  provider: string;
  avd: string;
  snapshotSlug: string;
  expoSdk: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
  idleTimeoutMs: number;
  maxReuses: number;
  reuseCount: number;
  managed: boolean;
  /** Unique ID for this specific pool registration (guards against machineId reuse across claims). */
  instanceId?: string;
  /** True once marked for retirement; excluded from reuse and kept discoverable until destruction is confirmed. */
  retiring?: boolean;
  /** Exclusive destruction claim token held while a cleanup operation is destroying this retired phone. */
  retiringOwnerId?: string;
  /** OS PID of the active destruction owner (reclaimed if that process dies before finishing). */
  retiringOwnerPid?: number;
  leaseId?: string;
  leasePid?: number;
  leaseAcquiredAt?: string;
}

export interface PoolCriteria {
  projectKey: string;
  scope: string;
  provider: string;
  avd: string;
  snapshotSlug: string;
  expoSdk: string;
}

export interface PoolStoreOptions {
  ledgerPath?: string;
  now?: () => number;
}

function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Compute a stable, non-sensitive project isolation key for a checkout (shared across linked
 * worktrees of the same Git repository, distinct across unrelated repositories).
 */
export function projectIsolationKey(root: string): string {
  const canonicalRoot = (() => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  })();
  let basis = canonicalRoot;
  if (existsSync(canonicalRoot)) {
    try {
      const gitCommon = runLocal("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: canonicalRoot });
      const dir = gitCommon.code === 0 ? gitCommon.stdout.toString("utf8").trim() : "";
      if (dir) {
        try {
          basis = realpathSync(dir);
        } catch {
          basis = resolve(canonicalRoot, dir);
        }
      }
    } catch {
      // Fall back to canonicalRoot when git is unavailable or cwd is unreadable.
    }
  }
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

/** Build the compatibility fingerprint for pooling reusable phones, matching `phoneUp`'s source precedence. */
export function poolCriteria(config: PhoneConfig, ctx: Ctx, scope = "default"): PoolCriteria {
  const { avd } = phoneDefaults(config);
  const expo = normalizeExpoSdk(config.expoGo?.sdk(ctx));
  const explicitFrom = "from" in config.machine ? config.machine.from : undefined;
  return {
    projectKey: projectIsolationKey(ctx.root),
    scope: scope.trim() || "default",
    provider: config.machine.provider.name,
    avd,
    snapshotSlug: explicitFrom ?? config.image?.snapshot ?? "",
    expoSdk: expo?.major ?? "",
  };
}

/** Bounded reuse limits derived from `phone` config with safe caps. */
export function reuseBounds(config: PhoneConfig): {
  lifetimeMinutes: number;
  idleTimeoutMs: number;
  maxReuses: number;
} {
  const configuredMachineLife = "lifetimeMinutes" in config.machine ? config.machine.lifetimeMinutes : undefined;
  const maxLife = config.reuse?.maxLifetimeMinutes ?? DEFAULT_REUSE_MAX_LIFETIME_MINUTES;
  const lifetimeMinutes = configuredMachineLife !== undefined ? Math.min(configuredMachineLife, maxLife) : maxLife;
  const idleTimeoutMs = Math.round((config.reuse?.idleTimeoutMinutes ?? DEFAULT_REUSE_IDLE_TIMEOUT_MINUTES) * 60_000);
  const maxReuses = config.reuse?.maxReuses ?? DEFAULT_REUSE_MAX_REUSES;
  return { lifetimeMinutes, idleTimeoutMs, maxReuses };
}

/**
 * Resolve the shared SQLite database path backing reusable phone leases.
 * JSONL usage ledgers map to `<ledger>.db` (matching HTTP MCP daemon workers) so all processes
 * share one kernel-locked SQLite database with `BEGIN IMMEDIATE` transactions.
 */
function resolvePoolDbPath(ledgerOverride?: string): string | undefined {
  const ledger = ledgerOverride !== undefined ? ledgerOverride : resolveLedgerPath();
  if (!ledger) return undefined;
  return isDatabase(ledger) ? ledger : `${ledger}.db`;
}

function requirePoolDbPath(ledgerOverride?: string): string {
  const path = resolvePoolDbPath(ledgerOverride);
  if (!path) {
    throw new Error(
      "Phone reuse requires a persistent local ledger for cross-process exclusion. Re-enable AGENTHAUL_USAGE_LEDGER or omit --reuse-phone / --phone.",
    );
  }
  return path;
}

function ensureTable(path: string) {
  const db = openLedger(path);
  db.exec(`CREATE TABLE IF NOT EXISTS reusable_phones (
    machine_id TEXT PRIMARY KEY,
    record TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS deleted_phones (
    machine_id TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
  )`);
  return db;
}

function mutatePool<T>(
  options: PoolStoreOptions,
  fn: (entries: Map<string, PooledPhone>) => { result: T; changed: boolean },
  requirePersistent = true,
): T {
  const dbPath = requirePersistent ? requirePoolDbPath(options.ledgerPath) : resolvePoolDbPath(options.ledgerPath);
  if (!dbPath) {
    return fn(new Map<string, PooledPhone>()).result;
  }
  const db = ensureTable(dbPath);
  return db.transaction(() => {
    const entries = new Map<string, PooledPhone>();
    for (const row of db.all<{ machine_id: string; record: string }>("SELECT machine_id, record FROM reusable_phones")) {
      try {
        entries.set(row.machine_id, JSON.parse(row.record) as PooledPhone);
      } catch {
        db.run("DELETE FROM reusable_phones WHERE machine_id=?", row.machine_id);
      }
    }
    const beforeIds = new Set(entries.keys());
    const { result, changed } = fn(entries);
    if (changed) {
      for (const id of beforeIds) {
        if (!entries.has(id)) db.run("DELETE FROM reusable_phones WHERE machine_id=?", id);
      }
      for (const [id, entry] of entries) {
        db.run("INSERT OR REPLACE INTO reusable_phones(machine_id, record) VALUES(?,?)", id, JSON.stringify(entry));
      }
    }
    return result;
  });
}

function isExpiredEntry(entry: PooledPhone, nowMs: number): boolean {
  const expiresMs = Date.parse(entry.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs - nowMs < MIN_REMAINING_LIFETIME_MS) return true;
  const lastUsedMs = Date.parse(entry.lastUsedAt);
  if (entry.managed && Number.isFinite(lastUsedMs) && nowMs - lastUsedMs >= entry.idleTimeoutMs) return true;
  if (entry.managed && entry.reuseCount >= entry.maxReuses) return true;
  return false;
}

function reclaimDeadLeases(entries: Map<string, PooledPhone>): boolean {
  let changed = false;
  for (const [id, entry] of entries) {
    if (entry.leaseId && !isProcessAlive(entry.leasePid)) {
      if (!entry.managed) {
        entries.delete(id);
      } else {
        delete entry.leaseId;
        delete entry.leasePid;
        delete entry.leaseAcquiredAt;
        // A dead owner may have left a detached Maestro job running on the emulator; retire rather than reuse.
        entry.retiring = true;
      }
      changed = true;
    }
    if (entry.retiringOwnerId && !isProcessAlive(entry.retiringOwnerPid)) {
      delete entry.retiringOwnerId;
      delete entry.retiringOwnerPid;
      changed = true;
    }
  }
  return changed;
}

function claimForDestruction(entry: PooledPhone, ownerId: string): boolean {
  if (entry.retiringOwnerId) return false;
  entry.retiring = true;
  entry.retiringOwnerId = ownerId;
  entry.retiringOwnerPid = process.pid;
  return true;
}

function matchesCriteria(entry: PooledPhone, criteria: PoolCriteria): boolean {
  return (
    entry.managed &&
    !entry.retiring &&
    entry.projectKey === criteria.projectKey &&
    entry.scope === criteria.scope &&
    entry.provider === criteria.provider &&
    entry.avd === criteria.avd &&
    entry.snapshotSlug === criteria.snapshotSlug &&
    entry.expoSdk === criteria.expoSdk
  );
}

/**
 * Atomically claim an idle reusable phone matching `criteria`, while also marking expired phones
 * as `retiring` and taking exclusive destruction ownership (`retiringOwnerId`) of retiring/expired
 * phones in this project/provider so the caller can destroy them without racing concurrent cleanups.
 */
export function claimPooledPhone(
  criteria: PoolCriteria,
  options: PoolStoreOptions = {},
): { claimed?: { entry: PooledPhone; leaseId: string }; retired: PooledPhone[] } {
  const nowMs = (options.now ?? Date.now)();
  const retireOwnerId = randomUUID();
  return mutatePool<{ claimed?: { entry: PooledPhone; leaseId: string }; retired: PooledPhone[] }>(options, (entries) => {
    let changed = reclaimDeadLeases(entries);
    const retired: PooledPhone[] = [];
    const candidates: PooledPhone[] = [];

    for (const [id, entry] of [...entries.entries()]) {
      if (entry.projectKey !== criteria.projectKey || entry.provider !== criteria.provider) continue;
      if (entry.leaseId) continue;
      if (entry.retiring) {
        if (entry.managed && claimForDestruction(entry, retireOwnerId)) {
          retired.push({ ...entry });
          changed = true;
        }
        continue;
      }
      if (isExpiredEntry(entry, nowMs)) {
        if (!entry.managed) {
          entries.delete(id);
          changed = true;
        } else {
          if (claimForDestruction(entry, retireOwnerId)) {
            retired.push({ ...entry });
          } else {
            entry.retiring = true;
          }
          changed = true;
        }
        continue;
      }
      if (matchesCriteria(entry, criteria)) {
        candidates.push(entry);
      }
    }

    candidates.sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
    const chosen = candidates[0];
    if (!chosen) return { result: { retired }, changed };

    const leaseId = randomUUID();
    chosen.leaseId = leaseId;
    chosen.leasePid = process.pid;
    chosen.leaseAcquiredAt = new Date(nowMs).toISOString();
    changed = true;
    return { result: { claimed: { entry: { ...chosen }, leaseId }, retired }, changed };
  });
}

/**
 * Atomically acquire an exclusive lease on a specific managed `machineId` in the shared reuse pool.
 * Rejects phones not registered in this ledger's pool (preventing cross-ledger double leases and
 * hijacking of disposable or interactive VMs), and enforces project isolation, retirement state,
 * active lease exclusion, compatibility (provider, scope, AVD, snapshot, Expo SDK), and expiry.
 */
export function claimExplicitPhone(
  machineId: string,
  criteria: PoolCriteria,
  options: PoolStoreOptions = {},
): { entry: PooledPhone; leaseId: string } {
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const outcome = mutatePool<
    { ok: true; entry: PooledPhone; leaseId: string } | { ok: false; error: string }
  >(options, (entries) => {
    let changed = reclaimDeadLeases(entries);
    const existing = entries.get(machineId);
    if (!existing || !existing.managed) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} is not in this project's reuse pool (only phones started with --reuse-phone / --keep-phone in the same shared ledger can be reused with --phone).`,
        },
        changed,
      };
    }
    if (existing.projectKey !== criteria.projectKey) {
      return {
        result: { ok: false, error: `Phone ${machineId} belongs to a different project and cannot be reused here.` },
        changed,
      };
    }
    if (existing.retiring) {
      return {
        result: { ok: false, error: `Phone ${machineId} is being retired and cannot be reused.` },
        changed,
      };
    }
    if (existing.leaseId) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} is currently in use by another verification (pid ${existing.leasePid ?? "unknown"}).`,
        },
        changed,
      };
    }
    if (existing.provider !== criteria.provider) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} belongs to provider "${existing.provider}" (requested "${criteria.provider}") and cannot be reused here.`,
        },
        changed,
      };
    }
    if (existing.scope !== criteria.scope) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} belongs to reuse scope "${existing.scope}" (requested "${criteria.scope}") and cannot be reused here.`,
        },
        changed,
      };
    }
    if (existing.avd !== criteria.avd) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} uses AVD "${existing.avd}" (requested "${criteria.avd}") and cannot be reused here.`,
        },
        changed,
      };
    }
    if (existing.snapshotSlug !== criteria.snapshotSlug) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} uses snapshot "${existing.snapshotSlug}" (requested "${criteria.snapshotSlug}") and cannot be reused here.`,
        },
        changed,
      };
    }
    if (existing.expoSdk !== criteria.expoSdk) {
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} uses Expo SDK "${existing.expoSdk || "none"}" (requested "${criteria.expoSdk || "none"}") and cannot be reused here.`,
        },
        changed,
      };
    }
    if (isExpiredEntry(existing, nowMs)) {
      existing.retiring = true;
      changed = true;
      return {
        result: {
          ok: false,
          error: `Phone ${machineId} has expired or reached its reuse limit and cannot be reused.`,
        },
        changed,
      };
    }
    const leaseId = randomUUID();
    existing.leaseId = leaseId;
    existing.leasePid = process.pid;
    existing.leaseAcquiredAt = nowIso;
    changed = true;
    return { result: { ok: true, entry: { ...existing }, leaseId }, changed };
  });

  if (!outcome.ok) throw new Error(outcome.error);
  return { entry: outcome.entry, leaseId: outcome.leaseId };
}

/**
 * Register a newly booted phone in the reusable pool, already exclusively leased by this process.
 * Bases `createdAt` and `expiresAt` on `options.createdAt` (the VM's acquisition timestamp) when
 * provided so startup latency does not extend the recorded expiry beyond the provider TTL.
 */
export function registerPooledPhone(
  machineId: string,
  criteria: PoolCriteria,
  bounds: { lifetimeMinutes: number; idleTimeoutMs: number; maxReuses: number },
  options: PoolStoreOptions & { createdAt?: Date | number } = {},
): { entry: PooledPhone; leaseId: string } {
  const nowMs = (options.now ?? Date.now)();
  const acquiredMs =
    options.createdAt instanceof Date
      ? options.createdAt.getTime()
      : typeof options.createdAt === "number"
        ? options.createdAt
        : nowMs;
  const nowIso = new Date(nowMs).toISOString();
  const createdIso = new Date(acquiredMs).toISOString();
  const leaseId = randomUUID();
  const entry: PooledPhone = {
    machineId,
    ...criteria,
    createdAt: createdIso,
    expiresAt: new Date(acquiredMs + Math.round(bounds.lifetimeMinutes * 60_000)).toISOString(),
    lastUsedAt: nowIso,
    idleTimeoutMs: bounds.idleTimeoutMs,
    maxReuses: bounds.maxReuses,
    reuseCount: 0,
    managed: true,
    instanceId: randomUUID(),
    leaseId,
    leasePid: process.pid,
    leaseAcquiredAt: nowIso,
  };
  const dbPath = requirePoolDbPath(options.ledgerPath);
  const db = ensureTable(dbPath);
  db.transaction(() => {
    const entries = new Map<string, PooledPhone>();
    for (const row of db.all<{ machine_id: string; record: string }>("SELECT machine_id, record FROM reusable_phones")) {
      try {
        entries.set(row.machine_id, JSON.parse(row.record) as PooledPhone);
      } catch {
        db.run("DELETE FROM reusable_phones WHERE machine_id=?", row.machine_id);
      }
    }
    const beforeIds = new Set(entries.keys());
    reclaimDeadLeases(entries);
    entries.set(machineId, entry);
    for (const id of beforeIds) {
      if (!entries.has(id)) db.run("DELETE FROM reusable_phones WHERE machine_id=?", id);
    }
    for (const [id, item] of entries) {
      db.run("INSERT OR REPLACE INTO reusable_phones(machine_id, record) VALUES(?,?)", id, JSON.stringify(item));
    }
    db.run("DELETE FROM deleted_phones WHERE machine_id=?", machineId);
  });
  return { entry: { ...entry }, leaseId };
}

/**
 * Release an exclusive lease on `machineId`. Returns `{ shouldDestroy: true, retiringOwnerId }`
 * when the managed phone must be retired, taking exclusive destruction ownership (excluded from
 * reuse and concurrent cleanups until confirmed via `removePooledPhone` or released on error).
 */
export function releasePooledPhone(
  machineId: string,
  leaseId: string,
  releaseOptions: { incrementReuse?: boolean; retire?: boolean } & PoolStoreOptions = {},
): { shouldDestroy: boolean; entry?: PooledPhone; retiringOwnerId?: string } {
  const nowMs = (releaseOptions.now ?? Date.now)();
  return mutatePool<{ shouldDestroy: boolean; entry?: PooledPhone; retiringOwnerId?: string }>(releaseOptions, (entries) => {
    const entry = entries.get(machineId);
    if (!entry || entry.leaseId !== leaseId) return { result: { shouldDestroy: false }, changed: false };

    if (releaseOptions.incrementReuse) entry.reuseCount += 1;
    entry.lastUsedAt = new Date(nowMs).toISOString();
    delete entry.leaseId;
    delete entry.leasePid;
    delete entry.leaseAcquiredAt;

    if (!entry.managed) {
      entries.delete(machineId);
      return { result: { shouldDestroy: false, entry: { ...entry } }, changed: true };
    }

    const shouldDestroy = Boolean(releaseOptions.retire) || isExpiredEntry(entry, nowMs);
    let retiringOwnerId: string | undefined;
    if (shouldDestroy) {
      const ownerId = randomUUID();
      if (claimForDestruction(entry, ownerId)) {
        retiringOwnerId = ownerId;
      } else {
        entry.retiring = true;
      }
    }
    return {
      result: {
        shouldDestroy: Boolean(retiringOwnerId),
        entry: { ...entry },
        ...(retiringOwnerId !== undefined ? { retiringOwnerId } : {}),
      },
      changed: true,
    };
  }, false);
}

/** Release an exclusive destruction claim after a transient destroy error so retirement can be retried later. */
export function releaseRetirementClaim(
  machineId: string,
  retiringOwnerId: string,
  options: PoolStoreOptions = {},
): void {
  const dbPath = resolvePoolDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) return;
  mutatePool(options, (entries) => {
    const entry = entries.get(machineId);
    if (!entry || entry.retiringOwnerId !== retiringOwnerId) return { result: undefined, changed: false };
    delete entry.retiringOwnerId;
    delete entry.retiringOwnerPid;
    return { result: undefined, changed: true };
  }, false);
}

/**
 * Atomically claim an idle or already-retiring pooled phone for exclusive destruction (e.g. during
 * MCP server shutdown). Returns `{ claimed: false }` if another live process holds its lease, if
 * another live cleanup owns its destruction, or when `requireExisting: true` and the pool row was
 * already removed externally (for example kept via `--keep-on-failure` or already deleted).
 */
export function claimIdleForRetirement(
  machineId: string,
  options: PoolStoreOptions & { requireExisting?: boolean } = {},
): { claimed: boolean; wasPooled: boolean; retiringOwnerId?: string } {
  const dbPath = resolvePoolDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) return { claimed: !options.requireExisting, wasPooled: false };
  const ownerId = randomUUID();
  return mutatePool<{ claimed: boolean; wasPooled: boolean; retiringOwnerId?: string }>(options, (entries) => {
    let changed = reclaimDeadLeases(entries);
    const entry = entries.get(machineId);
    if (!entry) return { result: { claimed: !options.requireExisting, wasPooled: false }, changed };
    if (entry.leaseId) return { result: { claimed: false, wasPooled: true }, changed };
    if (!claimForDestruction(entry, ownerId)) return { result: { claimed: false, wasPooled: true }, changed };
    changed = true;
    return { result: { claimed: true, wasPooled: true, retiringOwnerId: ownerId }, changed };
  }, false);
}

/**
 * Remove a phone from the reuse pool. When `retiringOwnerId` is provided, only deletes the row if
 * that owner still holds the destruction claim (preventing a delayed cleanup from removing a
 * replacement acquisition). Records a deletion tombstone unless `deleted: false` (e.g. `--keep-on-failure`).
 */
export function removePooledPhone(
  machineId: string,
  options: PoolStoreOptions & { retiringOwnerId?: string; deleted?: boolean } = {},
): boolean {
  const dbPath = resolvePoolDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) return false;
  const nowMs = (options.now ?? Date.now)();
  const db = ensureTable(dbPath);
  return db.transaction(() => {
    const row = db.get<{ record: string }>("SELECT record FROM reusable_phones WHERE machine_id=?", machineId);
    let existed = false;
    if (row) {
      let allowDelete = true;
      if (options.retiringOwnerId !== undefined) {
        try {
          const parsed = JSON.parse(row.record) as PooledPhone;
          if (parsed.retiringOwnerId !== options.retiringOwnerId) allowDelete = false;
        } catch {
          allowDelete = true;
        }
      }
      if (!allowDelete) return false;
      db.run("DELETE FROM reusable_phones WHERE machine_id=?", machineId);
      existed = true;
    }
    if (options.deleted !== false) {
      // Retain deletion tombstones until the same machine_id is re-registered so idle workers can
      // reconcile external deletions regardless of how long they remained idle or how many later
      // deletions occurred.
      db.run("INSERT OR REPLACE INTO deleted_phones(machine_id, deleted_at) VALUES(?,?)", machineId, nowMs);
    }
    return existed;
  });
}

/** True when `machineId` is absent from the pool and has a confirmed deletion tombstone in the shared ledger. */
export function wasPooledPhoneDeleted(machineId: string, options: PoolStoreOptions = {}): boolean {
  const dbPath = resolvePoolDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) return false;
  const db = ensureTable(dbPath);
  return db.transaction(() => {
    const live = db.get<{ machine_id: string }>("SELECT machine_id FROM reusable_phones WHERE machine_id=?", machineId);
    if (live) return false;
    const tombstone = db.get<{ machine_id: string }>("SELECT machine_id FROM deleted_phones WHERE machine_id=?", machineId);
    return Boolean(tombstone);
  });
}

/** List pooled reusable phones (optionally filtered by project/provider/scope). */
export function listPooledPhones(
  filter: Partial<Pick<PoolCriteria, "projectKey" | "provider" | "scope">> = {},
  options: PoolStoreOptions = {},
): Array<PooledPhone & { status: "idle" | "in-use" | "expired" | "retiring" }> {
  const dbPath = resolvePoolDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) return [];
  const nowMs = (options.now ?? Date.now)();
  return mutatePool(options, (entries) => {
    const changed = reclaimDeadLeases(entries);
    const list: Array<PooledPhone & { status: "idle" | "in-use" | "expired" | "retiring" }> = [];
    for (const entry of entries.values()) {
      if (!entry.managed) continue;
      if (filter.projectKey && entry.projectKey !== filter.projectKey) continue;
      if (filter.provider && entry.provider !== filter.provider) continue;
      if (filter.scope && entry.scope !== filter.scope) continue;
      const status = entry.retiring
        ? "retiring"
        : entry.leaseId
          ? "in-use"
          : isExpiredEntry(entry, nowMs)
            ? "expired"
            : "idle";
      list.push({ ...entry, status });
    }
    list.sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
    return { result: list, changed };
  }, false);
}

/**
 * Destroy retired/expired pooled VMs best-effort without failing the current verification.
 * Only removes a pool entry once destruction is confirmed (or the provider reports `not_found`),
 * and releases its destruction claim on failure so future cleanups can retry safely.
 */
export async function destroyRetiredPhones(
  config: PhoneConfig,
  retired: readonly PooledPhone[],
  options: PoolStoreOptions = {},
): Promise<string[]> {
  const destroyed: string[] = [];
  for (const entry of retired) {
    const removeOpts = {
      ...options,
      ...(entry.retiringOwnerId !== undefined ? { retiringOwnerId: entry.retiringOwnerId } : {}),
    };
    try {
      const machine = await attach(config.machine.provider, entry.machineId, { purpose: "phone" });
      await machine.destroy();
      removePooledPhone(entry.machineId, removeOpts);
      destroyed.push(entry.machineId);
    } catch (error) {
      if (isNotFound(error)) {
        removePooledPhone(entry.machineId, removeOpts);
        destroyed.push(entry.machineId);
      } else {
        if (entry.retiringOwnerId !== undefined) {
          releaseRetirementClaim(entry.machineId, entry.retiringOwnerId, options);
        }
        log(`Could not destroy expired pooled phone ${entry.machineId}: ${errorMessage(error)}`);
      }
    }
  }
  return destroyed;
}

/**
 * Atomically claim idle/retiring (or with `force: true`, all) pooled phones for this project with an
 * exclusive destruction owner and destroy them. Leased phones are never destroyed without `force: true`,
 * concurrent cleanups never double-destroy the same acquisition, and failed deletions release their
 * destruction claim while staying `retiring` so a subsequent `phone pool clear` can retry them.
 */
export async function clearPooledPhones(
  config: PhoneConfig,
  ctx: Ctx,
  options: { scope?: string; force?: boolean } & PoolStoreOptions = {},
): Promise<{ destroyed: string[]; skippedBusy: string[]; errors: string[] }> {
  const projectKey = projectIsolationKey(ctx.root);
  const providerName = config.machine.provider.name;
  const dbPath = resolvePoolDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) {
    return { destroyed: [], skippedBusy: [], errors: [] };
  }

  const ownerId = randomUUID();
  const { toDestroy, skippedBusy } = mutatePool(options, (entries) => {
    let changed = reclaimDeadLeases(entries);
    const claimed: PooledPhone[] = [];
    const busy: string[] = [];
    for (const entry of entries.values()) {
      if (!entry.managed) continue;
      if (entry.projectKey !== projectKey || entry.provider !== providerName) continue;
      if (options.scope && entry.scope !== options.scope) continue;
      if (entry.leaseId && !options.force) {
        busy.push(entry.machineId);
        continue;
      }
      if (entry.retiringOwnerId) {
        busy.push(entry.machineId);
        continue;
      }
      if (entry.leaseId && options.force) {
        delete entry.leaseId;
        delete entry.leasePid;
        delete entry.leaseAcquiredAt;
        changed = true;
      }
      if (claimForDestruction(entry, ownerId)) {
        changed = true;
        claimed.push({ ...entry });
      }
    }
    claimed.sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
    return { result: { toDestroy: claimed, skippedBusy: busy }, changed };
  }, false);

  const destroyed: string[] = [];
  const errors: string[] = [];
  for (const item of toDestroy) {
    try {
      const machine = await attach(config.machine.provider, item.machineId, { purpose: "phone" });
      await machine.destroy();
      removePooledPhone(item.machineId, { ...options, retiringOwnerId: ownerId });
      destroyed.push(item.machineId);
    } catch (error) {
      if (isNotFound(error)) {
        removePooledPhone(item.machineId, { ...options, retiringOwnerId: ownerId });
        destroyed.push(item.machineId);
      } else {
        // Release destruction ownership while keeping `retiring: true` so a subsequent `phone pool clear` can retry.
        releaseRetirementClaim(item.machineId, ownerId, options);
        errors.push(`${item.machineId}: ${errorMessage(error)}`);
      }
    }
  }
  return { destroyed, skippedBusy, errors };
}
