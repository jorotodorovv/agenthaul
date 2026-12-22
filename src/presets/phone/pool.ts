import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Ctx, PhoneConfig } from "../../config.js";
import { isDatabase } from "../../core/database.js";
import { errorMessage } from "../../core/json.js";
import { log } from "../../core/log.js";
import { attach } from "../../core/machine.js";
import { runLocal } from "../../core/proc.js";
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

const memoryPool = new Map<string, PooledPhone>();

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

/** Build the compatibility fingerprint for pooling reusable phones. */
export function poolCriteria(config: PhoneConfig, ctx: Ctx, scope = "default"): PoolCriteria {
  const { avd } = phoneDefaults(config);
  const expo = normalizeExpoSdk(config.expoGo?.sdk(ctx));
  return {
    projectKey: projectIsolationKey(ctx.root),
    scope: scope.trim() || "default",
    provider: config.machine.provider.name,
    avd,
    snapshotSlug: config.image?.snapshot ?? ("from" in config.machine ? (config.machine.from ?? "") : ""),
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

function storeTarget(ledgerOverride?: string): { kind: "db"; path: string } | { kind: "json"; path: string } | { kind: "memory" } {
  const ledger = ledgerOverride !== undefined ? ledgerOverride : resolveLedgerPath();
  if (!ledger) return { kind: "memory" };
  if (isDatabase(ledger)) return { kind: "db", path: ledger };
  return { kind: "json", path: join(dirname(ledger), "phone-pool.json") };
}

function ensureTable(path: string) {
  const db = openLedger(path);
  db.exec(`CREATE TABLE IF NOT EXISTS reusable_phones (
    machine_id TEXT PRIMARY KEY,
    record TEXT NOT NULL
  )`);
  return db;
}

function withJsonLock<T>(path: string, fn: (map: Record<string, PooledPhone>) => { result: T; changed: boolean }): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockDir = `${path}.lock`;
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(join(lockDir, "pid"), String(process.pid), { mode: 0o600 });
      break;
    } catch {
      let pid = 0;
      try {
        pid = Number(readFileSync(join(lockDir, "pid"), "utf8"));
      } catch {
        // Being written.
      }
      const mtime = statSync(lockDir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
      if ((pid > 0 && !isProcessAlive(pid)) || Date.now() - mtime > 30_000) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for local phone pool lock.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    let map: Record<string, PooledPhone> = {};
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (typeof parsed === "object" && parsed !== null) map = parsed as Record<string, PooledPhone>;
      } catch {
        map = {};
      }
    }
    const { result, changed } = fn(map);
    if (changed) {
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
      renameSync(tmp, path);
    }
    return result;
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

function mutatePool<T>(
  options: PoolStoreOptions,
  fn: (entries: Map<string, PooledPhone>) => { result: T; changed: boolean },
): T {
  const target = storeTarget(options.ledgerPath);
  if (target.kind === "memory") {
    return fn(memoryPool).result;
  }
  if (target.kind === "db") {
    const db = ensureTable(target.path);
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
  return withJsonLock(target.path, (raw) => {
    const entries = new Map<string, PooledPhone>(Object.entries(raw));
    const { result, changed } = fn(entries);
    if (changed) {
      for (const key of Object.keys(raw)) delete raw[key];
      for (const [id, entry] of entries) raw[id] = entry;
    }
    return { result, changed };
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
      }
      changed = true;
    }
  }
  return changed;
}

function matchesCriteria(entry: PooledPhone, criteria: PoolCriteria): boolean {
  return (
    entry.managed &&
    entry.projectKey === criteria.projectKey &&
    entry.scope === criteria.scope &&
    entry.provider === criteria.provider &&
    entry.avd === criteria.avd &&
    entry.snapshotSlug === criteria.snapshotSlug &&
    entry.expoSdk === criteria.expoSdk
  );
}

/**
 * Atomically claim an idle reusable phone matching `criteria`, while also returning any expired or
 * idle-timed-out phones in this project/provider so the caller can destroy them cleanly.
 */
export function claimPooledPhone(
  criteria: PoolCriteria,
  options: PoolStoreOptions = {},
): { claimed?: { entry: PooledPhone; leaseId: string }; retired: PooledPhone[] } {
  const nowMs = (options.now ?? Date.now)();
  return mutatePool<{ claimed?: { entry: PooledPhone; leaseId: string }; retired: PooledPhone[] }>(options, (entries) => {
    let changed = reclaimDeadLeases(entries);
    const retired: PooledPhone[] = [];
    const candidates: PooledPhone[] = [];

    for (const [id, entry] of [...entries.entries()]) {
      if (entry.projectKey !== criteria.projectKey || entry.provider !== criteria.provider) continue;
      if (entry.leaseId) continue;
      if (isExpiredEntry(entry, nowMs)) {
        entries.delete(id);
        if (entry.managed) retired.push(entry);
        changed = true;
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
 * Atomically acquire an exclusive lease on a specific explicit `machineId` within `criteria.projectKey`.
 * Rejects phones belonging to another project or currently leased by another live process.
 */
export function claimExplicitPhone(
  machineId: string,
  criteria: PoolCriteria,
  options: PoolStoreOptions = {},
): { entry: PooledPhone; leaseId: string } {
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  return mutatePool(options, (entries) => {
    let changed = reclaimDeadLeases(entries);
    const existing = entries.get(machineId);
    if (existing) {
      if (existing.projectKey !== criteria.projectKey) {
        throw new Error(`Phone ${machineId} belongs to a different project and cannot be reused here.`);
      }
      if (existing.leaseId) {
        throw new Error(`Phone ${machineId} is currently in use by another verification (pid ${existing.leasePid ?? "unknown"}).`);
      }
      const leaseId = randomUUID();
      existing.leaseId = leaseId;
      existing.leasePid = process.pid;
      existing.leaseAcquiredAt = nowIso;
      changed = true;
      return { result: { entry: { ...existing }, leaseId }, changed };
    }

    const leaseId = randomUUID();
    const created: PooledPhone = {
      machineId,
      ...criteria,
      createdAt: nowIso,
      expiresAt: new Date(nowMs + DEFAULT_REUSE_MAX_LIFETIME_MINUTES * 60_000).toISOString(),
      lastUsedAt: nowIso,
      idleTimeoutMs: DEFAULT_REUSE_IDLE_TIMEOUT_MINUTES * 60_000,
      maxReuses: DEFAULT_REUSE_MAX_REUSES,
      reuseCount: 0,
      managed: false,
      leaseId,
      leasePid: process.pid,
      leaseAcquiredAt: nowIso,
    };
    entries.set(machineId, created);
    return { result: { entry: { ...created }, leaseId }, changed: true };
  });
}

/** Register a newly booted phone in the reusable pool, already exclusively leased by this process. */
export function registerPooledPhone(
  machineId: string,
  criteria: PoolCriteria,
  bounds: { lifetimeMinutes: number; idleTimeoutMs: number; maxReuses: number },
  options: PoolStoreOptions = {},
): { entry: PooledPhone; leaseId: string } {
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const leaseId = randomUUID();
  const entry: PooledPhone = {
    machineId,
    ...criteria,
    createdAt: nowIso,
    expiresAt: new Date(nowMs + Math.round(bounds.lifetimeMinutes * 60_000)).toISOString(),
    lastUsedAt: nowIso,
    idleTimeoutMs: bounds.idleTimeoutMs,
    maxReuses: bounds.maxReuses,
    reuseCount: 0,
    managed: true,
    leaseId,
    leasePid: process.pid,
    leaseAcquiredAt: nowIso,
  };
  mutatePool(options, (entries) => {
    reclaimDeadLeases(entries);
    entries.set(machineId, entry);
    return { result: undefined, changed: true };
  });
  return { entry: { ...entry }, leaseId };
}

/**
 * Release an exclusive lease on `machineId`. Returns `{ shouldDestroy: true }` when the phone has
 * reached its reuse limit or remaining lifetime threshold and should be retired immediately.
 */
export function releasePooledPhone(
  machineId: string,
  leaseId: string,
  releaseOptions: { incrementReuse?: boolean; retire?: boolean } & PoolStoreOptions = {},
): { shouldDestroy: boolean; entry?: PooledPhone } {
  const nowMs = (releaseOptions.now ?? Date.now)();
  return mutatePool<{ shouldDestroy: boolean; entry?: PooledPhone }>(releaseOptions, (entries) => {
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
    if (shouldDestroy) {
      entries.delete(machineId);
    }
    return { result: { shouldDestroy, entry: { ...entry } }, changed: true };
  });
}

/** Remove a phone from the reuse pool (e.g. when destroyed by `phone down`, `reap`, or failure cleanup). */
export function removePooledPhone(machineId: string, options: PoolStoreOptions = {}): boolean {
  return mutatePool(options, (entries) => {
    const existed = entries.delete(machineId);
    return { result: existed, changed: existed };
  });
}

/** List pooled reusable phones (optionally filtered by project/provider/scope). */
export function listPooledPhones(
  filter: Partial<Pick<PoolCriteria, "projectKey" | "provider" | "scope">> = {},
  options: PoolStoreOptions = {},
): Array<PooledPhone & { status: "idle" | "in-use" | "expired" }> {
  const nowMs = (options.now ?? Date.now)();
  return mutatePool(options, (entries) => {
    const changed = reclaimDeadLeases(entries);
    const list: Array<PooledPhone & { status: "idle" | "in-use" | "expired" }> = [];
    for (const entry of entries.values()) {
      if (!entry.managed) continue;
      if (filter.projectKey && entry.projectKey !== filter.projectKey) continue;
      if (filter.provider && entry.provider !== filter.provider) continue;
      if (filter.scope && entry.scope !== filter.scope) continue;
      const status = entry.leaseId ? "in-use" : isExpiredEntry(entry, nowMs) ? "expired" : "idle";
      list.push({ ...entry, status });
    }
    list.sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
    return { result: list, changed };
  });
}

/** Destroy retired/expired pooled VMs best-effort without failing the current verification. */
export async function destroyRetiredPhones(config: PhoneConfig, retired: readonly PooledPhone[]): Promise<string[]> {
  const destroyed: string[] = [];
  for (const entry of retired) {
    try {
      const machine = await attach(config.machine.provider, entry.machineId, { purpose: "phone" });
      await machine.destroy();
      destroyed.push(entry.machineId);
    } catch (error) {
      log(`Could not destroy expired pooled phone ${entry.machineId}: ${errorMessage(error)}`);
    }
  }
  return destroyed;
}

/** Destroy all idle (or with `force: true`, all) pooled phones for this project. */
export async function clearPooledPhones(
  config: PhoneConfig,
  ctx: Ctx,
  options: { scope?: string; force?: boolean } & PoolStoreOptions = {},
): Promise<{ destroyed: string[]; skippedBusy: string[]; errors: string[] }> {
  const projectKey = projectIsolationKey(ctx.root);
  const items = listPooledPhones(
    {
      projectKey,
      provider: config.machine.provider.name,
      ...(options.scope ? { scope: options.scope } : {}),
    },
    options,
  );
  const destroyed: string[] = [];
  const skippedBusy: string[] = [];
  const errors: string[] = [];
  for (const item of items) {
    if (item.status === "in-use" && !options.force) {
      skippedBusy.push(item.machineId);
      continue;
    }
    try {
      const machine = await attach(config.machine.provider, item.machineId, { purpose: "phone" });
      await machine.destroy();
      removePooledPhone(item.machineId, options);
      destroyed.push(item.machineId);
    } catch (error) {
      removePooledPhone(item.machineId, options);
      errors.push(`${item.machineId}: ${errorMessage(error)}`);
    }
  }
  return { destroyed, skippedBusy, errors };
}
