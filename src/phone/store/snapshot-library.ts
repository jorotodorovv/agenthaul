import { existsSync } from "node:fs";
import { openLedger, resolvePhoneDbPath } from "./ledger.js";

export type NamedSnapshotHealthStatus = "healthy" | "quarantined" | "unverified";

export interface NamedSnapshotRecord {
  projectKey: string;
  provider: string;
  name: string;
  version: number;
  snapshotId: string;
  createdAt: string;
  sizeBytes?: number;
  avd: string;
  apiLevel?: string;
  deviceProfile?: string;
  locale?: string;
  appPackage?: string;
  expoSdk?: string;
  quickBoot?: string;
  description?: string;
  labels?: Record<string, string>;
  healthStatus: NamedSnapshotHealthStatus;
  quarantinedAt?: string;
  quarantineReason?: string;
}

export interface NamedSnapshotStoreFilter {
  projectKey?: string;
  provider?: string;
  name?: string;
  includeQuarantined?: boolean;
}

export interface NamedSnapshotKey {
  projectKey: string;
  provider: string;
  name: string;
  version: number;
  snapshotId?: string;
}

const memoryStore = new Map<string, NamedSnapshotRecord>();
const memorySequenceStore = new Map<string, number>();

function compositeKey(key: Omit<NamedSnapshotKey, "snapshotId">): string {
  return `${key.projectKey}\0${key.provider}\0${key.name}\0${key.version}`;
}

function sequenceKey(key: { projectKey: string; provider: string; name: string }): string {
  return `${key.projectKey}\0${key.provider}\0${key.name}`;
}

function storeTarget(ledgerOverride?: string): { kind: "db"; path: string } | { kind: "memory" } {
  const path = resolvePhoneDbPath(ledgerOverride);
  return path ? { kind: "db", path } : { kind: "memory" };
}

function ensureTable(path: string) {
  const db = openLedger(path);
  db.exec(`CREATE TABLE IF NOT EXISTS phone_snapshots (
    project_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    snapshot_id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY(project_key, provider, name, version)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS phone_snapshot_sequences (
    project_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    last_version INTEGER NOT NULL,
    PRIMARY KEY(project_key, provider, name)
  )`);
  return db;
}

function sortRecords(records: NamedSnapshotRecord[]): NamedSnapshotRecord[] {
  return records.sort((a, b) => {
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    return b.version - a.version;
  });
}

function matchesFilter(record: NamedSnapshotRecord, filter: NamedSnapshotStoreFilter): boolean {
  if (filter.projectKey !== undefined && record.projectKey !== filter.projectKey) return false;
  if (filter.provider !== undefined && record.provider !== filter.provider) return false;
  if (filter.name !== undefined && record.name !== filter.name) return false;
  if (!filter.includeQuarantined && record.healthStatus === "quarantined") return false;
  return true;
}

/**
 * Atomically allocate the next monotonic version for `(projectKey, provider, name)`, insert the
 * snapshot record, and return both the inserted record and all versions currently stored for that name.
 */
export function insertNamedSnapshotRecord(
  input: Omit<NamedSnapshotRecord, "version">,
  ledgerOverride?: string,
): { record: NamedSnapshotRecord; versions: NamedSnapshotRecord[] } {
  const target = storeTarget(ledgerOverride);
  if (target.kind === "memory") {
    const seqKey = sequenceKey(input);
    let maxVersion = memorySequenceStore.get(seqKey) ?? 0;
    const existing: NamedSnapshotRecord[] = [];
    for (const rec of memoryStore.values()) {
      if (rec.projectKey === input.projectKey && rec.provider === input.provider && rec.name === input.name) {
        if (rec.version > maxVersion) maxVersion = rec.version;
        existing.push(rec);
      }
    }
    const nextVersion = maxVersion + 1;
    memorySequenceStore.set(seqKey, nextVersion);
    const record: NamedSnapshotRecord = { ...input, version: nextVersion };
    memoryStore.set(compositeKey(record), record);
    return { record, versions: sortRecords([...existing, record]) };
  }

  const db = ensureTable(target.path);
  return db.transaction(() => {
    const seqRow = db.get<{ last_version: number }>(
      "SELECT last_version FROM phone_snapshot_sequences WHERE project_key=? AND provider=? AND name=?",
      input.projectKey,
      input.provider,
      input.name,
    );
    const maxRow = db.get<{ max_version: number | null }>(
      "SELECT MAX(version) AS max_version FROM phone_snapshots WHERE project_key=? AND provider=? AND name=?",
      input.projectKey,
      input.provider,
      input.name,
    );
    const nextVersion = Math.max(seqRow?.last_version ?? 0, maxRow?.max_version ?? 0) + 1;
    db.run(
      "INSERT OR REPLACE INTO phone_snapshot_sequences(project_key, provider, name, last_version) VALUES(?,?,?,?)",
      input.projectKey,
      input.provider,
      input.name,
      nextVersion,
    );
    const record: NamedSnapshotRecord = { ...input, version: nextVersion };
    db.run(
      "INSERT INTO phone_snapshots(project_key, provider, name, version, snapshot_id, record) VALUES(?,?,?,?,?,?)",
      record.projectKey,
      record.provider,
      record.name,
      record.version,
      record.snapshotId,
      JSON.stringify(record),
    );
    const rows = db.all<{ record: string }>(
      "SELECT record FROM phone_snapshots WHERE project_key=? AND provider=? AND name=? ORDER BY version DESC",
      input.projectKey,
      input.provider,
      input.name,
    );
    const versions = rows.map((r) => JSON.parse(r.record) as NamedSnapshotRecord);
    return { record, versions };
  });
}

/** List named snapshot records matching `filter`, ordered by `name` ascending and `version` descending. */
export function listNamedSnapshotRecords(
  filter: NamedSnapshotStoreFilter = {},
  ledgerOverride?: string,
): NamedSnapshotRecord[] {
  const target = storeTarget(ledgerOverride);
  if (target.kind === "memory") {
    const out: NamedSnapshotRecord[] = [];
    for (const rec of memoryStore.values()) {
      if (matchesFilter(rec, filter)) out.push({ ...rec });
    }
    return sortRecords(out);
  }
  if (!existsSync(target.path)) return [];
  const db = ensureTable(target.path);
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.projectKey !== undefined) {
    clauses.push("project_key=?");
    params.push(filter.projectKey);
  }
  if (filter.provider !== undefined) {
    clauses.push("provider=?");
    params.push(filter.provider);
  }
  if (filter.name !== undefined) {
    clauses.push("name=?");
    params.push(filter.name);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.all<{ record: string }>(`SELECT record FROM phone_snapshots ${where}`, ...params);
  const parsed: NamedSnapshotRecord[] = [];
  for (const row of rows) {
    try {
      const rec = JSON.parse(row.record) as NamedSnapshotRecord;
      if (matchesFilter(rec, filter)) parsed.push(rec);
    } catch {
      // Ignore malformed rows.
    }
  }
  return sortRecords(parsed);
}

/** Read a specific snapshot version, or the latest version for `(projectKey, provider, name)`. */
export function getNamedSnapshotRecord(
  key: { projectKey: string; provider: string; name: string; version?: number },
  options: { includeQuarantined?: boolean; ledgerPath?: string } = {},
): NamedSnapshotRecord | undefined {
  const records = listNamedSnapshotRecords(
    {
      projectKey: key.projectKey,
      provider: key.provider,
      name: key.name,
      includeQuarantined: options.includeQuarantined ?? key.version !== undefined,
    },
    options.ledgerPath,
  );
  if (key.version !== undefined) {
    return records.find((r) => r.version === key.version);
  }
  return records[0];
}

/** Update health fields on an existing named snapshot record. */
export function updateNamedSnapshotHealthRecord(
  key: NamedSnapshotKey,
  health: {
    healthStatus: NamedSnapshotHealthStatus;
    quarantinedAt?: string;
    quarantineReason?: string;
  },
  ledgerOverride?: string,
): NamedSnapshotRecord | undefined {
  const target = storeTarget(ledgerOverride);
  if (target.kind === "memory") {
    const existing = memoryStore.get(compositeKey(key));
    if (!existing) return undefined;
    if (key.snapshotId !== undefined && existing.snapshotId !== key.snapshotId) return undefined;
    const next: NamedSnapshotRecord = {
      ...existing,
      healthStatus: health.healthStatus,
      ...(health.quarantinedAt !== undefined ? { quarantinedAt: health.quarantinedAt } : {}),
      ...(health.quarantineReason !== undefined ? { quarantineReason: health.quarantineReason } : {}),
    };
    if (health.healthStatus !== "quarantined") {
      delete next.quarantinedAt;
      delete next.quarantineReason;
    }
    memoryStore.set(compositeKey(key), next);
    return next;
  }
  if (!existsSync(target.path)) return undefined;
  const db = ensureTable(target.path);
  return db.transaction(() => {
    const row = key.snapshotId !== undefined
      ? db.get<{ record: string }>(
          "SELECT record FROM phone_snapshots WHERE project_key=? AND provider=? AND name=? AND version=? AND snapshot_id=?",
          key.projectKey,
          key.provider,
          key.name,
          key.version,
          key.snapshotId,
        )
      : db.get<{ record: string }>(
          "SELECT record FROM phone_snapshots WHERE project_key=? AND provider=? AND name=? AND version=?",
          key.projectKey,
          key.provider,
          key.name,
          key.version,
        );
    if (!row) return undefined;
    const existing = JSON.parse(row.record) as NamedSnapshotRecord;
    const next: NamedSnapshotRecord = {
      ...existing,
      healthStatus: health.healthStatus,
      ...(health.quarantinedAt !== undefined ? { quarantinedAt: health.quarantinedAt } : {}),
      ...(health.quarantineReason !== undefined ? { quarantineReason: health.quarantineReason } : {}),
    };
    if (health.healthStatus !== "quarantined") {
      delete next.quarantinedAt;
      delete next.quarantineReason;
    }
    if (key.snapshotId !== undefined) {
      db.run(
        "UPDATE phone_snapshots SET record=? WHERE project_key=? AND provider=? AND name=? AND version=? AND snapshot_id=?",
        JSON.stringify(next),
        key.projectKey,
        key.provider,
        key.name,
        key.version,
        key.snapshotId,
      );
    } else {
      db.run(
        "UPDATE phone_snapshots SET record=? WHERE project_key=? AND provider=? AND name=? AND version=?",
        JSON.stringify(next),
        key.projectKey,
        key.provider,
        key.name,
        key.version,
      );
    }
    return next;
  });
}

/** Remove a specific named snapshot version from the ledger. */
export function deleteNamedSnapshotRecord(key: NamedSnapshotKey, ledgerOverride?: string): void {
  const target = storeTarget(ledgerOverride);
  if (target.kind === "memory") {
    const existing = memoryStore.get(compositeKey(key));
    if (!existing) return;
    if (key.snapshotId !== undefined && existing.snapshotId !== key.snapshotId) return;
    memoryStore.delete(compositeKey(key));
    return;
  }
  if (!existsSync(target.path)) return;
  const db = ensureTable(target.path);
  if (key.snapshotId !== undefined) {
    db.run(
      "DELETE FROM phone_snapshots WHERE project_key=? AND provider=? AND name=? AND version=? AND snapshot_id=?",
      key.projectKey,
      key.provider,
      key.name,
      key.version,
      key.snapshotId,
    );
  } else {
    db.run(
      "DELETE FROM phone_snapshots WHERE project_key=? AND provider=? AND name=? AND version=?",
      key.projectKey,
      key.provider,
      key.name,
      key.version,
    );
  }
}


