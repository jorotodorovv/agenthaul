import { closeSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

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

CREATE TABLE projects (path TEXT PRIMARY KEY);
CREATE TABLE worktrees (root TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(path));
CREATE TABLE runs (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, root TEXT REFERENCES worktrees(root),
  started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL, tool TEXT NOT NULL,
  provider TEXT, pid INTEGER, metadata TEXT NOT NULL
);
CREATE INDEX run_history ON runs(scope,started DESC);
CREATE INDEX run_filter ON runs(scope,provider,tool,status);
CREATE INDEX run_expiry ON runs(scope,ended);
CREATE TABLE steps (run TEXT REFERENCES runs(id) ON DELETE CASCADE, at INTEGER, name TEXT, duration INTEGER, status TEXT);
CREATE INDEX step_run ON steps(run,at);
CREATE TABLE logs (
  id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stream TEXT, step TEXT, offset INTEGER NOT NULL, text TEXT NOT NULL
);
CREATE INDEX log_run ON logs(run,offset);
CREATE VIRTUAL TABLE log_search USING fts5(text,content='logs',content_rowid='id',tokenize='trigram');
CREATE TRIGGER log_add AFTER INSERT ON logs BEGIN
  INSERT INTO log_search(rowid,text) VALUES(new.id,new.text);
END;
CREATE TRIGGER log_remove AFTER DELETE ON logs BEGIN
  INSERT INTO log_search(log_search,rowid,text) VALUES('delete',old.id,old.text);
END;
CREATE TABLE machines (run TEXT REFERENCES runs(id) ON DELETE CASCADE, provider TEXT, machine TEXT, owned INTEGER,
  PRIMARY KEY(run,provider,machine));
CREATE TABLE leases (run TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, state TEXT, ahead INTEGER, updated INTEGER);
CREATE TABLE snapshots (root TEXT REFERENCES worktrees(root), name TEXT, label TEXT, observed INTEGER, PRIMARY KEY(root,name));
CREATE TABLE daemons (id TEXT PRIMARY KEY, pid INTEGER, scope TEXT);
CREATE TABLE phones (reservation TEXT PRIMARY KEY, daemon TEXT REFERENCES daemons(id) ON DELETE CASCADE,
  pid INTEGER, root TEXT, id TEXT);
CREATE INDEX phone_pool ON phones(daemon);
CREATE TABLE budgets (daemon TEXT REFERENCES daemons(id) ON DELETE CASCADE, provider TEXT, policy TEXT, PRIMARY KEY(daemon,provider));
PRAGMA application_id=1095257164;
PRAGMA user_version=1;`;

export class Database {
  private readonly connection: Connection;
  private readonly statements = new Map<string, ReturnType<Connection["prepare"]>>();
  constructor(path: string) {
    const load = createRequire(import.meta.url);
    const Driver: new (path: string) => Connection = process.versions.bun
      ? load("bun:sqlite").Database
      : load("node:sqlite").DatabaseSync;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Pre-create with private permissions before SQLite creates the WAL and shared memory files.
    closeSync(openSync(path, "a", 0o600));
    this.connection = new Driver(path);
    try {
      this.connection.exec("PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;");
      const app = this.get<{ application_id: number }>("PRAGMA application_id")?.application_id;
      if (app !== 1095257164 && (app !== 0 || this.get("SELECT 1 FROM sqlite_schema LIMIT 1"))) {
        throw new Error("The selected file is not an Agenthaul database.");
      }
      this.connection.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      this.transaction(() => {
        const version = this.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
        if (version === 0) this.connection.exec(schema);
        else if (version !== 1) throw new Error("Unsupported Agenthaul database version.");
      });
    } catch (error) {
      this.connection.close();
      throw error;
    }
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
