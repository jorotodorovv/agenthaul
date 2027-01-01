import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const AGENTHAUL_APP_ID = 1095257164;
const CURRENT_SCHEMA_VERSION = 5;

// Both native drivers support these synchronous methods. Keep driver-specific APIs here.
type Value = string | number | null;
interface Connection {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: Value[]): unknown;
    get(...args: Value[]): unknown;
    all(...args: Value[]): unknown[];
  };
  close(): void;
}

const schema = `
CREATE TABLE imports (source TEXT PRIMARY KEY, skipped INTEGER NOT NULL DEFAULT 0);
CREATE TABLE usage (
  record TEXT NOT NULL UNIQUE,
  session TEXT GENERATED ALWAYS AS (json_extract(record,'$.sessionId')),
  provider TEXT GENERATED ALWAYS AS (json_extract(record,'$.provider')),
  started INTEGER GENERATED ALWAYS AS (unixepoch(json_extract(record,'$.startedAt'))),
  ended INTEGER GENERATED ALWAYS AS (unixepoch(json_extract(record,'$.endedAt')))
);
CREATE INDEX usage_provider ON usage(provider,ended);
CREATE INDEX usage_ended ON usage(ended);
CREATE INDEX usage_session ON usage(session);
CREATE TABLE active_sessions (provider TEXT, machine TEXT, record TEXT NOT NULL, PRIMARY KEY(provider,machine));
CREATE TABLE phone_timings (trace TEXT, at TEXT, record TEXT NOT NULL);
CREATE INDEX phone_trace ON phone_timings(trace,at);

CREATE TABLE daemons (id TEXT PRIMARY KEY, pid INTEGER, scope TEXT);
CREATE TABLE phones (reservation TEXT PRIMARY KEY, daemon TEXT REFERENCES daemons(id) ON DELETE CASCADE,
  pid INTEGER, root TEXT, id TEXT);
CREATE INDEX phone_pool ON phones(daemon);
CREATE TABLE budgets (daemon TEXT REFERENCES daemons(id) ON DELETE CASCADE, provider TEXT, policy TEXT, PRIMARY KEY(daemon,provider));
PRAGMA application_id=1095257164;
PRAGMA user_version=1;`;

// Version 1 markers have no checkout attribution. Keep them separate from daemon inventories.
const scopeMarkers = `
ALTER TABLE active_sessions RENAME TO old_sessions;
CREATE TABLE active_sessions (
  authority TEXT NOT NULL, provider TEXT, machine TEXT, record TEXT NOT NULL,
  PRIMARY KEY(authority,provider,machine)
);
INSERT INTO active_sessions SELECT '',provider,machine,record FROM old_sessions;
DROP TABLE old_sessions;
CREATE TABLE imported_sessions (session TEXT PRIMARY KEY);
PRAGMA user_version=2;`;

const jobStoreSchema = `
CREATE TABLE job_units (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  queue TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending', 'claimed', 'done', 'failed')),
  payload TEXT NOT NULL,
  result TEXT,
  error TEXT,
  cost TEXT,
  claim_token TEXT,
  claim_owner TEXT,
  claim_meta TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  expires_at INTEGER,
  finished_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX job_units_queue_state_seq ON job_units(queue, state, seq);
CREATE INDEX job_units_state_expires ON job_units(state, expires_at);
CREATE TABLE job_cleanups (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  queue TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  claim_owner TEXT,
  claim_meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX job_cleanups_queue ON job_cleanups(queue, created_at);
PRAGMA user_version=3;`;

// Cost admission is independent of queued work and its retry/cleanup lifecycle.
const budgetSchema = `
CREATE TABLE budget_reservations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  purpose TEXT NOT NULL,
  estimated_minutes REAL NOT NULL CHECK(estimated_minutes > 0),
  multiplier REAL NOT NULL CHECK(multiplier > 0),
  pid INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX budget_reservations_expiry ON budget_reservations(expires_at);
CREATE INDEX budget_reservations_provider ON budget_reservations(provider);
PRAGMA user_version=4;`;

const SQLITE_BUSY = 5;
const OPEN_BUSY_RETRY_MS = 10_000;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; errno?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof err.errno === "number" && (err.errno & 0xff) === SQLITE_BUSY) return true;
  if (typeof err.errcode === "number" && (err.errcode & 0xff) === SQLITE_BUSY) return true;
  if (typeof err.code === "string" && err.code.startsWith("SQLITE_BUSY")) return true;
  if (typeof err.errstr === "string" && /database is locked/i.test(err.errstr)) return true;
  if (typeof err.message === "string" && /database is locked/i.test(err.message)) return true;
  return false;
}

function retryOnBusy<T>(fn: () => T, timeoutMs = OPEN_BUSY_RETRY_MS): T {
  const deadline = performance.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    try {
      return fn();
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!isSqliteBusyError(error) || remaining <= 0) throw error;
      const backoff = Math.min(50, 5 * 2 ** Math.min(attempt, 4));
      const jitter = Math.floor(Math.random() * 15);
      const delay = Math.min(remaining, backoff + jitter);
      Atomics.wait(sleepBuffer, 0, 0, Math.max(1, Math.floor(delay)));
      attempt += 1;
    }
  }
}

function loadSqliteDriver(): new (path: string, options?: Record<string, unknown>) => Connection {
  const load = createRequire(import.meta.url);
  return process.versions.bun ? load("bun:sqlite").Database : load("node:sqlite").DatabaseSync;
}

export class Database {
  private readonly connection: Connection;
  private readonly statements = new Map<string, ReturnType<Connection["prepare"]>>();
  constructor(path: string) {
    const Driver = loadSqliteDriver();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Pre-create with private permissions before SQLite creates the WAL and shared memory files.
    closeSync(openSync(path, "a", 0o600));
    this.connection = new Driver(path);
    try {
      this.connection.exec("PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;");
      retryOnBusy(() => {
        this.transaction(() => {
          const app = this.get<{ application_id: number }>("PRAGMA application_id")?.application_id;
          if (app !== AGENTHAUL_APP_ID && (app !== 0 || this.get("SELECT 1 FROM sqlite_schema LIMIT 1"))) {
            throw new Error("The selected file is not an Agenthaul database.");
          }
          const version = this.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
          if (version === undefined || version < 0 || version > CURRENT_SCHEMA_VERSION) throw new Error("Unsupported Agenthaul database version.");
          if (version < 1) this.connection.exec(schema);
          if (version < 2) this.connection.exec(scopeMarkers);
          if (version < 3) this.connection.exec(jobStoreSchema);
          if (version < 4) this.connection.exec(budgetSchema);
          if (version < 5) {
            const cols = new Set(this.all<{ name: string }>("PRAGMA table_xinfo(usage)").map((c) => c.name));
            if (!cols.has("estimated_minutes")) {
              this.connection.exec("ALTER TABLE usage ADD COLUMN estimated_minutes REAL GENERATED ALWAYS AS (json_extract(record,'$.estimatedMinutes'));");
            }
            if (!cols.has("estimated_cost_usd")) {
              this.connection.exec("ALTER TABLE usage ADD COLUMN estimated_cost_usd REAL GENERATED ALWAYS AS (json_extract(record,'$.estimatedCostUsd'));");
            }
            this.connection.exec("PRAGMA user_version=5;");
          }
        });
      });
      retryOnBusy(() => {
        const current = (this.connection.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined)
          ?.journal_mode;
        if (current?.toLowerCase() !== "wal") {
          const mode = (
            this.connection.prepare("PRAGMA journal_mode=WAL").get() as { journal_mode?: string } | undefined
          )?.journal_mode;
          if (mode?.toLowerCase() !== "wal") {
            const err = new Error(`database is locked (journal_mode=${mode ?? "unknown"})`) as Error & { code: string };
            err.code = "SQLITE_BUSY";
            throw err;
          }
        }
      });
      this.connection.exec("PRAGMA synchronous=NORMAL;");
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }

  exec(sql: string) {
    this.connection.exec(sql);
  }

  private statement(sql: string) {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      prepared = this.connection.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }
  run(sql: string, ...args: Value[]) {
    this.statement(sql).run(...args);
  }
  get<T>(sql: string, ...args: Value[]): T | undefined {
    return (this.statement(sql).get(...args) ?? undefined) as T | undefined;
  }
  all<T>(sql: string, ...args: Value[]): T[] {
    return this.statement(sql).all(...args) as T[];
  }
  transaction<T>(fn: () => T): T {
    this.connection.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.connection.exec("COMMIT");
      return result;
    } catch (error) {
      this.connection.exec("ROLLBACK");
      throw error;
    }
  }

  /** Claim and import in one commit so a crash can safely retry the entire source. */
  importOnce(source: string, load: () => number) {
    if (this.get("SELECT 1 FROM imports WHERE source=?", source)) return;
    this.transaction(() => {
      if (!this.get("SELECT 1 FROM imports WHERE source=?", source)) {
        const skipped = load();
        this.run("INSERT INTO imports VALUES(?,?)", source, skipped);
      }
    });
  }
}

const connections = new Map<string, Database>();
export function database(path: string) {
  const key = resolve(path);
  let db = connections.get(key);
  if (!db) {
    db = new Database(key);
    connections.set(key, db);
  }
  return db;
}

export function isDatabase(path: string) {
  return /\.(db|sqlite|sqlite3)$/i.test(path);
}

type DatabaseInspectionErrorKind = "corrupt" | "locked" | "permission" | "invalid_path" | "other";

export interface DatabaseInspection {
  exists: boolean;
  readable: boolean;
  applicationId?: number;
  validApplicationId: boolean;
  schemaVersion?: number;
  expectedSchemaVersion: number;
  journalMode?: string;
  tables: string[];
  integrityOk: boolean;
  integrityMessages: string[];
  error?: string;
  errorKind?: DatabaseInspectionErrorKind;
}

export interface InspectDatabaseOptions {
  busyTimeoutMs?: number;
}

function classifyInspectionError(error: unknown): DatabaseInspectionErrorKind {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code.toUpperCase()
    : "";
  if (code === "EACCES" || code === "EPERM" || code === "SQLITE_PERM" || code === "SQLITE_AUTH") return "permission";
  if (code === "EISDIR" || code === "ENOTDIR") return "invalid_path";
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return "locked";
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB" || code === "SQLITE_FORMAT") return "corrupt";

  const msg = error instanceof Error ? error.message : String(error);
  if (/database(?: table| schema)? is locked|sqlite_busy|sqlite_locked|\bbusy\b/i.test(msg)) return "locked";
  if (/permission denied|access denied|eacces|eperm|not readable|sqlite_perm|sqlite_auth/i.test(msg)) return "permission";
  if (/file is not a database|not a database|database disk image is malformed|malformed|corrupt|sqlite_corrupt|sqlite_notadb/i.test(msg)) return "corrupt";
  return "other";
}

/**
 * Inspect an existing SQLite database file in read-only mode without running migrations or modifying its schema.
 * Always closes its short-lived connection before returning.
 */
export function inspectDatabase(path: string, options: InspectDatabaseOptions = {}): DatabaseInspection {
  const resolved = resolve(path);
  const empty = (exists: boolean, error?: string, errorKind?: DatabaseInspectionErrorKind): DatabaseInspection => ({
    exists,
    readable: false,
    validApplicationId: false,
    expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
    tables: [],
    integrityOk: false,
    integrityMessages: [],
    ...(error !== undefined ? { error } : {}),
    ...(errorKind !== undefined ? { errorKind } : {}),
  });

  if (!existsSync(resolved)) return empty(false);

  let connection: Connection | undefined;
  try {
    if (!statSync(resolved).isFile()) {
      return empty(true, `Expected a SQLite file, found a non-file entry at ${resolved}.`, "invalid_path");
    }
    accessSync(resolved, constants.R_OK);
    const Driver = loadSqliteDriver();
    connection = process.versions.bun
      ? new Driver(resolved, { readonly: true })
      : new Driver(resolved, { readOnly: true });
    const busyTimeoutMs = Math.max(0, Math.floor(options.busyTimeoutMs ?? 500));
    connection.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`);
    const pragmaNum = (name: string) => {
      const row = connection?.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
      const val = row?.[name];
      return typeof val === "number" ? val : undefined;
    };
    const applicationId = pragmaNum("application_id");
    const schemaVersion = pragmaNum("user_version");
    const journalRow = connection.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined;
    const journalMode = typeof journalRow?.journal_mode === "string" ? journalRow.journal_mode : undefined;
    const tables = (connection.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name?: unknown }[])
      .map((r) => r.name)
      .filter((name): name is string => typeof name === "string");
    const integrityMessages = (connection.prepare("PRAGMA integrity_check(5)").all() as Record<string, unknown>[])
      .map((row) => String(row.integrity_check ?? Object.values(row)[0] ?? ""))
      .filter(Boolean);

    return {
      exists: true,
      readable: true,
      ...(applicationId !== undefined ? { applicationId } : {}),
      validApplicationId: applicationId === AGENTHAUL_APP_ID,
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
      ...(journalMode !== undefined ? { journalMode } : {}),
      tables,
      integrityOk: integrityMessages.length === 1 && integrityMessages[0]?.toLowerCase() === "ok",
      integrityMessages,
    };
  } catch (error) {
    return empty(true, error instanceof Error ? error.message : String(error), classifyInspectionError(error));
  } finally {
    try {
      connection?.close();
    } catch {
      // Ignore close failures during diagnostic inspection.
    }
  }
}
