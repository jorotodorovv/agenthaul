import { dashboardHost } from "../src/mcp/dashboard.js";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  consumeActiveSession,
  listActiveSessions,
  openLedger,
  readUsageLedger,
  recordUsageSession,
  registerActiveSession,
  summarizeUsage,
} from "../src/core/usage.js";
import { RunStore, appendLog, insertRun } from "../dashboard/src/store.js";
import { startPool } from "../src/mcp/slots.js";
import { tempDir } from "./helpers.js";

test("the legacy ledger, markers and phone traces migrate once without changing the source", () => {
  const dir = tempDir(),
    legacy = join(dir, "usage.jsonl"),
    dbPath = join(dir, "agenthaul.db");
  const startedAt = new Date(Date.now() - 60000).toISOString();
  const base = {
    provider: "test",
    machineId: "vm",
    sessionId: "session",
    mode: "ephemeral" as const,
    purpose: "phone",
    startedAt,
  };
  registerActiveSession({ ...base, ledgerPath: legacy });
  recordUsageSession({ ...base, ledgerPath: legacy, outcome: "closed" });
  const source = readFileSync(legacy, "utf8") + "garbled\n";
  writeFileSync(legacy, source);
  const trace = { runId: "trace", stage: "verify", at: startedAt, status: "start", elapsedMs: 0 };
  const end = { ...trace, at: new Date().toISOString(), status: "failed", durationMs: 60000, elapsedMs: 60000 };
  writeFileSync(join(dir, "phone-timings.jsonl"), JSON.stringify(trace) + "\n" + JSON.stringify(end) + "\n");
  const db = openLedger(dbPath);
  const store = new RunStore(db, "a", dashboardHost);
  store.migrate(dir);
  store.migrate(dir);
  expect(readUsageLedger(dbPath)).toMatchObject({ skippedLines: 1, records: [{ sessionId: "session" }] });
  expect(store.list()).toMatchObject([
    { status: "failed", tool: "phone_verify", root: "", stages: [{ status: "start" }, { durationMs: 60000 }] },
  ]);
  expect(store.search("verify failed")).toHaveLength(1);
  expect(statSync(dbPath).mode & 0o777).toBe(0o600);
  expect(db.get("PRAGMA journal_mode")).toMatchObject({ journal_mode: "wal" });
  expect(listActiveSessions(dbPath)).toHaveLength(1);
  expect(consumeActiveSession("test", "vm", dbPath)?.sessionId).toBe("session");
  expect(consumeActiveSession("test", "vm", dbPath)).toBeUndefined();
  expect(listActiveSessions(legacy)).toHaveLength(1);
  recordUsageSession({ ...base, ledgerPath: dbPath, outcome: "destroyed" });
  expect(summarizeUsage({ ledgerPath: dbPath, all: true }).totalSessions).toBe(1);
  expect(readFileSync(legacy, "utf8")).toBe(source);
});

test("FTS handles punctuation, short terms and UTF-8 byte offsets without crossing project scopes", () => {
  const db = openLedger(join(tempDir(), "test.db"));
  const a = new RunStore(db, "scope-a", dashboardHost),
    b = new RunStore(db, "scope-b", dashboardHost);
  const id = "job-abc";
  insertRun(db, "scope-a", {
    id,
    root: "/path",
    project: "/path",
    branch: "main",
    sha: "abc",
    pid: process.pid,
    cancellable: false,
    started: 1,
    status: "running",
    stages: [],
    tool: "test",
    provider: "local",
  });
  const offset = appendLog(db, id, "stdout", "first", 0, "✓ Hello\n");
  appendLog(db, id, "stderr", "second", offset, 'α "quoted" OR\n');
  expect(a.search("ll")).toEqual([id]);
  expect(a.search('"quoted" OR')).toEqual([id]);
  expect(a.search("HELLO")).toEqual([id]);
  expect(a.search("hello OR other")).toEqual([]);
  expect(b.search("Hello")).toEqual([]);
  expect([...b.logs(id, 0)]).toHaveLength(0);
  expect(Buffer.concat([...a.logs(id, offset)]).toString()).toBe('α "quoted" OR\n');
  expect(a.list(new URLSearchParams("provider=local&from=1"))).toHaveLength(1);
  expect(a.list(new URLSearchParams("provider=none"))).toHaveLength(0);
  expect(() =>
    db.transaction(() => {
      db.run("DELETE FROM runs");
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(a.search("hello")).toEqual([id]);
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
});

test("workers competing for one SQLite reservation cannot both boot", async () => {
  const path = join(tempDir(), "pool.db"),
    db = openLedger(path);
  const pool = startPool(db, "test", {});
  expect(db.all("SELECT name FROM sqlite_schema WHERE name IN ('runs','logs','log_search')")).toEqual([]);
  const script = `import {reserve} from "./src/mcp/slots.ts";
    const slot=reserve("${pool}",1);
    process.stdout.write(slot?"held":"full");
    await Bun.stdin.text();slot?.release();`;
  const children = Array.from({ length: 3 }, () =>
    Bun.spawn([process.execPath, "-e", script], {
      stdin: "pipe",
      stdout: "pipe",
      env: { ...process.env, AGENTHAUL_USAGE_LEDGER: path },
    }),
  );
  try {
    const responses = await Promise.all(
      children.map(async (child) => new TextDecoder().decode((await child.stdout.getReader().read()).value)),
    );
    expect(responses.sort()).toEqual(["full", "full", "held"]);
  } finally {
    for (const child of children) child.stdin.end();
    await Promise.all(children.map((child) => child.exited));
  }
  expect(db.all("SELECT * FROM phones")).toHaveLength(0);
});

test("unrelated and malformed files cannot become runs", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "other"));
  writeFileSync(join(dir, "job-a.json"), '{"id":"job-b"}');
  writeFileSync(join(dir, "job-b.json"), "malformed");
  const store = new RunStore(openLedger(join(dir, "db.sqlite")), "test", dashboardHost);
  store.migrate(dir);
  expect(store.list()).toEqual([]);
});

test("restarting imports late legacy writes without resurrecting consumed sessions", () => {
  const dir = tempDir(), legacy = join(dir, "usage.jsonl"), path = join(dir, "agenthaul.db");
  const session = {
    ledgerPath: legacy, startedAt: new Date().toISOString(), sessionId: "before",
    provider: "test", machineId: "vm", mode: "ephemeral" as const, purpose: "phone",
  };
  registerActiveSession(session);
  registerActiveSession({ ...session, sessionId: "consumed", machineId: "second" });
  expect(listActiveSessions(path)).toHaveLength(2);
  consumeActiveSession("test", "second", path);
  consumeActiveSession("test", "vm", legacy);
  recordUsageSession({ ...session, outcome: "destroyed" });
  registerActiveSession({ ...session, sessionId: "later" });
  const script = `import {openLedger} from "./src/core/usage.ts"; openLedger(${JSON.stringify(path)});`;
  for (let i = 0; i < 2; i++) {
    expect(Bun.spawnSync([process.execPath, "-e", script]).exitCode).toBe(0);
    expect(readUsageLedger(path).records).toMatchObject([{ sessionId: "before", outcome: "destroyed" }]);
    expect(listActiveSessions(path)).toMatchObject([{ sessionId: "later" }]);
  }
});
