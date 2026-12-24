import { existsSync } from "node:fs";
import type { SnapshotHealthKey, SnapshotHealthRecord } from "../lifecycle/snapshot-health.js";
import { openLedger, resolvePhoneDbPath } from "./ledger.js";

const memoryStore = new Map<string, SnapshotHealthRecord>();

function compositeKey(key: SnapshotHealthKey): string {
  return `${key.provider}\0${key.snapshot}\0${key.snapshotId}`;
}

export function defaultRecord(key: SnapshotHealthKey): SnapshotHealthRecord {
  return {
    provider: key.provider,
    snapshot: key.snapshot,
    snapshotId: key.snapshotId,
    consecutiveFailures: 0,
    rebuildAttempts: 0,
  };
}

function storeTarget(ledgerOverride?: string): { kind: "db"; path: string } | { kind: "memory" } {
  const path = resolvePhoneDbPath(ledgerOverride);
  return path ? { kind: "db", path } : { kind: "memory" };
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

export function readRecord(key: SnapshotHealthKey, ledgerOverride?: string): SnapshotHealthRecord | undefined {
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
export function mutateRecord<T>(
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
