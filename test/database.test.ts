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
import { track } from "../dashboard/src/history.js";
import { RunStore, appendLog, insertRun } from "../dashboard/src/store.js";
import { records } from "../src/mcp/history.js";
import { startPool } from "../src/mcp/slots.js";
import { gitRepo, tempDir } from "./helpers.js";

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
  const end = {
    ...trace,
    at: new Date().toISOString(),
    status: "failed",
    durationMs: 60000,
    elapsedMs: 60000,
    unlockMs: 1234,
  };
  writeFileSync(join(dir, "phone-timings.jsonl"), JSON.stringify(trace) + "\n" + JSON.stringify(end) + "\n");
  const db = openLedger(dbPath);
  const store = new RunStore(db, "a", dashboardHost);
  store.migrate(dir);
  store.migrate(dir);
  expect(readUsageLedger(dbPath)).toMatchObject({ skippedLines: 1, records: [{ sessionId: "session" }] });
  const timingRows = db.all<{ record: string }>("SELECT record FROM phone_timings ORDER BY at,rowid").map((r) => JSON.parse(r.record));
  expect(timingRows[1]).toMatchObject({ unlockMs: 1234 });
  expect(store.list()).toEqual([]);
  expect(store.search("verify failed")).toEqual([]);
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

test("legacy-scoped runs are hidden from queries and pruned without removing usage records", () => {
  const dbPath = join(tempDir(), "agenthaul.db");
  const db = openLedger(dbPath);
  const store = new RunStore(db, "scope-a", dashboardHost);
  recordUsageSession({
    provider: "test",
    machineId: "vm-usage",
    sessionId: "usage-only",
    mode: "ephemeral",
    purpose: "phone",
    outcome: "destroyed",
    startedAt: new Date(Date.now() - 60000).toISOString(),
    ledgerPath: dbPath,
  });
  db.run(
    "INSERT INTO phone_timings VALUES(?,?,?)",
    "trace-1",
    new Date().toISOString(),
    JSON.stringify({ runId: "trace-1", stage: "verify", at: new Date().toISOString(), status: "ok", elapsedMs: 10 }),
  );
  insertRun(db, "legacy", {
    id: "job-legacy-row",
    root: "",
    project: "",
    branch: "",
    sha: "",
    pid: 0,
    cancellable: false,
    started: Date.now() - 5000,
    ended: Date.now() - 1000,
    status: "unknown",
    tool: "phone",
    provider: "test",
    stages: [],
  });
  appendLog(db, "job-legacy-row", "timing", "verify", 0, "legacy-only-token\n");
  insertRun(db, "scope-a", {
    id: "job-real-row",
    root: "/repo",
    project: "/repo",
    branch: "main",
    sha: "abc1234",
    pid: process.pid,
    cancellable: false,
    started: Date.now() - 4000,
    ended: Date.now() - 1000,
    status: "done",
    tool: "agenthaul_check",
    provider: "test",
    stages: [],
  });
  appendLog(db, "job-real-row", "stdout", "check", 0, "real-token\n");

  expect(store.list().map((r) => r.id)).toEqual(["job-real-row"]);
  expect(store.search("legacy-only-token")).toEqual([]);
  expect(store.search("real-token")).toEqual(["job-real-row"]);
  expect([...store.logs("job-legacy-row", 0)]).toEqual([]);

  store.prune(30);
  expect(db.get("SELECT id FROM runs WHERE id='job-legacy-row'")).toBeUndefined();
  expect(db.get("SELECT id FROM runs WHERE id='job-real-row'")).toMatchObject({ id: "job-real-row" });
  expect(db.all("SELECT * FROM usage")).toHaveLength(1);
  expect(db.all("SELECT * FROM phone_timings")).toHaveLength(1);
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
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
  const pool = startPool(db, "test");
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

test("malformed stage entries are skipped without aborting run import", () => {
  const dir = tempDir();
  const base = { root: dir, project: dir, tool: "check", status: "done", started: Date.now(), pid: process.pid };
  writeFileSync(join(dir, "job-a.json"), JSON.stringify({ ...base, id: "job-a", stages: [null] }));
  writeFileSync(join(dir, "job-b.json"), JSON.stringify({ ...base, id: "job-b", stages: [{ at: "bad", name: "x" }] }));
  writeFileSync(join(dir, "job-c.json"), JSON.stringify({ ...base, id: "job-c", stages: [{ at: 1, name: "ok" }] }));
  const db = openLedger(join(dir, "db.sqlite"));
  const store = new RunStore(db, "test", dashboardHost);
  store.migrate(dir);
  expect(store.list().map((r) => r.id)).toEqual(["job-c"]);
  expect(db.get<{ skipped: number }>("SELECT skipped FROM imports WHERE source=?", dir)?.skipped).toBe(2);
});

test("short and full searches fold uppercase non-ASCII in logs and details", () => {
  const db = openLedger(join(tempDir(), "unicode.db"));
  const store = new RunStore(db, "scope", dashboardHost);
  insertRun(db, "scope", {
    id: "job-1",
    root: "/p",
    project: "/p",
    branch: "main",
    sha: "1",
    pid: process.pid,
    cancellable: false,
    started: 10,
    status: "done",
    stages: [],
    tool: "test",
    details: { error: "ΔΕΖ failure" },
  });
  insertRun(db, "scope", {
    id: "job-2",
    root: "/p",
    project: "/p",
    branch: "main",
    sha: "2",
    pid: process.pid,
    cancellable: false,
    started: 20,
    status: "done",
    stages: [],
    tool: "test",
  });
  appendLog(db, "job-2", "stdout", "s", 0, "ΑΒΓ output\n");
  expect(store.search("αβ")).toEqual(["job-2"]);
  expect(store.search("ΑΒ")).toEqual(["job-2"]);
  expect(store.search("αβγ")).toEqual(["job-2"]);
  expect(store.search("δε")).toEqual(["job-1"]);
  expect(store.search("δεζ")).toEqual(["job-1"]);
});

test("concurrent first-time database opens serialize validation, schema initialization and WAL mode", async () => {
  const dir = tempDir();
  for (let trial = 0; trial < 10; trial++) {
    const path = join(dir, `race-${trial}.db`);
    const script = `import { Database } from "./src/core/database.ts";
      const db = new Database(${JSON.stringify(path)});
      const mode = db.get("PRAGMA journal_mode")?.journal_mode;
      if (mode !== "wal") throw new Error("expected wal, got " + mode);`;
    const procs = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, "-e", script], { stderr: "pipe" }));
    const results = await Promise.all(
      procs.map(async (p) => ({ code: await p.exited, stderr: await new Response(p.stderr).text() })),
    );
    const failures = results.filter((r) => r.code !== 0);
    if (failures.length > 0) {
      throw new Error(
        `Trial ${trial + 1} failed (${failures.length}/6 non-zero):\n` +
          failures.map((f, idx) => `[${idx}] exit=${f.code}\n${f.stderr}`).join("\n"),
      );
    }
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0]);
  }
}, 60_000);

test("invalid and foreign SQLite files fail fast without busy-retrying", () => {
  const dir = tempDir();
  const corrupt = join(dir, "corrupt.db");
  writeFileSync(corrupt, "not a sqlite file");
  const start = performance.now();
  expect(() => openLedger(corrupt)).toThrow();
  expect(performance.now() - start).toBeLessThan(1_000);
});

test("listActiveSessions returns empty array on unreadable or invalid SQLite database", () => {
  const dir = tempDir();
  const notADir = join(dir, "blocker");
  writeFileSync(notADir, "file");
  expect(listActiveSessions(join(notADir, "agenthaul.db"))).toEqual([]);
  const corrupt = join(dir, "corrupt.db");
  writeFileSync(corrupt, "not a sqlite file");
  expect(listActiveSessions(corrupt)).toEqual([]);
});

test("history records retain accrued usage for expired active sessions until superseded", () => {
  const dir = tempDir();
  const dbPath = join(dir, "agenthaul.db");
  const now = Date.now();
  const startedAt = new Date(now - 90 * 60_000).toISOString();
  const expiresAt = new Date(now - 30 * 60_000).toISOString();
  registerActiveSession({
    sessionId: "expired-1",
    provider: "freestyle",
    machineId: "vm-exp",
    purpose: "check",
    mode: "ephemeral",
    startedAt,
    expiresAt,
    ledgerPath: dbPath,
  });
  const live = records(dbPath, "freestyle");
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({ sessionId: "expired-1", durationMs: 60 * 60_000, endedAt: expiresAt });
  expect(live[0]!.units.machineMinutes).toBeCloseTo(60, 2);

  // Terminal record supersedes the active estimate.
  recordUsageSession({
    sessionId: "expired-1",
    provider: "freestyle",
    machineId: "vm-exp",
    purpose: "check",
    mode: "ephemeral",
    outcome: "reaped",
    startedAt,
    endedAt: expiresAt,
    ledgerPath: dbPath,
  });
  const collapsed = summarizeUsage({ records: records(dbPath, "freestyle"), all: true });
  expect(collapsed.totalSessions).toBe(1);
  expect(collapsed.totalMachineMinutes).toBeCloseTo(60, 2);
});

test("dashboard tracker redacts multiline secrets split across streamed lines", async () => {
  const repo = gitRepo(
    { "index.ts": "export {};\n" },
    {
      ".env.local":
        'PEM_KEY="-----BEGIN PRIVATE KEY-----\\nMIIE-sensitive-body-line-1\\nMIIE-sensitive-body-line-2\\n-----END PRIVATE KEY-----"\nSINGLE="top-secret-token-99"\n',
    },
  );
  const db = openLedger(join(tempDir(), "redact.db"));
  const store = new RunStore(db, "scope", dashboardHost);
  const prevCwd = process.cwd();
  process.chdir(repo);
  try {
    await track(
      dashboardHost,
      db,
      "scope",
      "job-redact",
      "agenthaul_run",
      new AbortController().signal,
      false,
      () => {},
      async () => {
        const obs = dashboardHost.observer.getStore()!;
        obs.line?.("stdout", "before key", "cmd");
        obs.line?.("stdout", "prefix -----BEGIN PRIVATE KEY-----", "cmd");
        obs.line?.("stdout", "MIIE-sensitive-body-line-1", "cmd");
        obs.line?.("stdout", "MIIE-sensitive-body-line-2", "cmd");
        obs.line?.("stdout", "-----END PRIVATE KEY----- suffix", "cmd");
        obs.line?.("stdout", "single top-secret-token-99 here", "cmd");
        obs.line?.("stdout", "after key", "cmd");
        return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      },
    );
  } finally {
    process.chdir(prevCwd);
  }
  const output = Buffer.concat([...store.logs("job-redact", 0)]).toString("utf8");
  expect(output).toContain("before key");
  expect(output).toContain("prefix [redacted] suffix");
  expect(output).toContain("single [redacted] here");
  expect(output).toContain("after key");
  expect(output).not.toContain("MIIE-sensitive-body-line-1");
  expect(output).not.toContain("MIIE-sensitive-body-line-2");
  expect(output).not.toContain("top-secret-token-99");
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
