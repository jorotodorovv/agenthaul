import { existsSync } from "node:fs";
import type { PooledPhone, PoolStoreOptions } from "../pool/types.js";
import { openLedger, resolvePhoneDbPath } from "./ledger.js";

function requirePoolDbPath(ledgerOverride?: string): string {
  const path = resolvePhoneDbPath(ledgerOverride);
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

export function mutatePool<T>(
  options: PoolStoreOptions,
  fn: (entries: Map<string, PooledPhone>) => { result: T; changed: boolean; registeredId?: string },
  requirePersistent = true,
): T {
  const dbPath = requirePersistent ? requirePoolDbPath(options.ledgerPath) : resolvePhoneDbPath(options.ledgerPath);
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
    const { result, changed, registeredId } = fn(entries);
    if (changed) {
      for (const id of beforeIds) {
        if (!entries.has(id)) db.run("DELETE FROM reusable_phones WHERE machine_id=?", id);
      }
      for (const [id, entry] of entries) {
        db.run("INSERT OR REPLACE INTO reusable_phones(machine_id, record) VALUES(?,?)", id, JSON.stringify(entry));
      }
    }
    if (registeredId !== undefined) {
      db.run("DELETE FROM deleted_phones WHERE machine_id=?", registeredId);
    }
    return result;
  });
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
  const dbPath = resolvePhoneDbPath(options.ledgerPath);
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
  const dbPath = resolvePhoneDbPath(options.ledgerPath);
  if (!dbPath || !existsSync(dbPath)) return false;
  const db = ensureTable(dbPath);
  return db.transaction(() => {
    const live = db.get<{ machine_id: string }>("SELECT machine_id FROM reusable_phones WHERE machine_id=?", machineId);
    if (live) return false;
    const tombstone = db.get<{ machine_id: string }>("SELECT machine_id FROM deleted_phones WHERE machine_id=?", machineId);
    return Boolean(tombstone);
  });
}
