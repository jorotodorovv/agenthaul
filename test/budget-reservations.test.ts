import { expect, test } from "bun:test";
import { join } from "node:path";
import { validateConfig } from "../src/config.js";
import { Database } from "../src/core/database.js";
import { acquire } from "../src/core/machine.js";
import {
  listActiveSessions, openLedger, readUsageLedger, recordUsageSession,
  registerActiveSession, reserveUsage, withUsagePolicy, type UsageConfig,
} from "../src/core/usage.js";
import { localProvider, tempDir } from "./helpers.js";

function policy(ledgerPath: string, limit = 2): UsageConfig {
  return { ledgerPath, budgets: { local: { unit: "machineMinutes", limit } } };
}

const request = { provider: "local", purpose: "check", estimatedMinutes: 1 };

test("v3 migration preserves queued work and adds independent budget reservations", () => {
  const path = join(tempDir(), "migration.db");
  const old = new Database(path);
  old.exec(`DROP TABLE budget_reservations;
    INSERT INTO job_units (id, queue, state, payload, created_at) VALUES ('keep','q','pending','{}',0);
    PRAGMA user_version=3;`);
  const db = openLedger(path);
  expect(db.get("PRAGMA user_version")).toEqual({ user_version: 4 });
  const held = reserveUsage({ ...request, ledgerPath: path });
  expect(old.all("SELECT id FROM budget_reservations")).toEqual([{ id: held.sessionId }]);
  held.release();
  expect(old.all("SELECT id FROM job_units")).toEqual([{ id: "keep" }]);
});

for (const filename of ["usage.db", "usage.jsonl"]) {
  test(`${filename}: a create race admits only the budgeted calls and transfers each estimate once`, async () => {
    const ledgerPath = join(tempDir(), filename);
    let creates = 0;
    const provider = { ...localProvider(tempDir()), async create() { return `vm-${++creates}`; } };
    const spec = { provider, lifetimeMinutes: 1 };
    await withUsagePolicy(policy(ledgerPath), async () => {
      const first = await acquire(spec, "check");
      expect(listActiveSessions()).toHaveLength(1);
      const race = Array.from({ length: 5 }, () => acquire(spec, "run"));
      expect(creates).toBe(2);
      if (filename.endsWith(".db")) {
        expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toHaveLength(1);
      }
      const results = await Promise.allSettled(race);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason.message).toContain("Monthly budget exhausted for local.");
      }
      expect(listActiveSessions()).toHaveLength(2);
      if (filename.endsWith(".db")) {
        expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toHaveLength(0);
      }
      await expect(acquire(spec, "run")).rejects.toThrow("budget exhausted");
      await first.destroy();
      for (const result of results) if (result.status === "fulfilled") await result.value.destroy();
      expect(listActiveSessions()).toEqual([]);
      expect(readUsageLedger().records).toHaveLength(2);
    });
  });
}

test("check and run share a cap across persistent, pending and active sessions, even in warn mode", async () => {
  const ledgerPath = join(tempDir(), "cap.db");
  const provider = localProvider(tempDir());
  const persistent = { provider, persistent: { name: "local" } };
  await withUsagePolicy({ ledgerPath, maxConcurrent: 2, enforce: "warn" }, async () => {
    const first = acquire(persistent, "check");
    const second = acquire(persistent, "run");
    await expect(acquire({ provider }, "run")).rejects.toThrow("Concurrent check/run limit");
    await (await second).close();
    const active = await acquire({ provider }, "run");
    await expect(acquire(persistent, "check")).rejects.toThrow("Concurrent check/run limit");
    await active.destroy();
    await (await first).close();
    expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toEqual([]);
    expect(readUsageLedger().records).toHaveLength(3);
  });
});

test("disabled ledgers skip storage but retain the process-local check/run cap", async () => {
  await withUsagePolicy({ ...policy("off", 0.01), maxConcurrent: 1 }, async () => {
    const spec = { provider: localProvider(tempDir()) };
    const first = await acquire(spec, "check");
    await expect(acquire(spec, "run")).rejects.toThrow("Concurrent check/run limit");
    await first.destroy();
    await (await acquire(spec, "run")).destroy();
  });
});

test("failed, synchronous and aborted creates release capacity, including late disposal", async () => {
  const ledgerPath = join(tempDir(), "failure.db");
  const db = openLedger(ledgerPath);
  await withUsagePolicy({ ...policy(ledgerPath, 1), maxConcurrent: 1 }, async () => {
    const provider = localProvider(tempDir());
    const spec = { provider, lifetimeMinutes: 1 };
    for (const create of [() => { throw Error("sync"); }, async () => { throw Error("async"); }]) {
      await expect(acquire({ ...spec, provider: { ...provider, create } }, "run")).rejects.toThrow();
      expect(db.all("SELECT * FROM budget_reservations")).toEqual([]);
    }
    const controller = new AbortController();
    const late = Promise.withResolvers<string>();
    const destroyed = Promise.withResolvers<string>();
    const pending = acquire({ ...spec, provider: {
      ...provider, create: () => late.promise, async destroy(id) { destroyed.resolve(id); },
    } }, "check", { signal: controller.signal });
    expect(db.all("SELECT * FROM budget_reservations")).toHaveLength(1);
    controller.abort(Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    expect(db.all("SELECT * FROM budget_reservations")).toEqual([]);
    late.resolve("late");
    expect(await destroyed.promise).toBe("late");
    await (await acquire(spec, "check")).destroy();
  });
});

test("completed, active and pending estimates use the same provider budget and billing units", () => {
  const ledgerPath = join(tempDir(), "mixed.db");
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const base = { provider: "local", purpose: "ios", mode: "ephemeral", billingMultiplier: 10, ledgerPath } as const;
  recordUsageSession({ ...base, machineId: "done", outcome: "destroyed", startedAt: start, endedAt: new Date(+start + 60_000) });
  registerActiveSession({ ...base, sessionId: "live", machineId: "live", startedAt: start.toISOString(), lifetimeMinutes: 1 });
  withUsagePolicy(policy(ledgerPath, 30), () => {
    const held = reserveUsage({ ...request, billingMultiplier: 10 });
    expect(() => reserveUsage(request)).toThrow("budget exhausted");
    held.release();
    reserveUsage({ ...request, billingMultiplier: 10 }).release();
  });
});

test("expired reservations are pruned on admission even when the owner is alive", () => {
  const ledgerPath = join(tempDir(), "prune.db");
  const db = openLedger(ledgerPath);
  withUsagePolicy(policy(ledgerPath, 1), () => {
    const old = reserveUsage(request);
    db.run("UPDATE budget_reservations SET expires_at=?", Date.now());
    const next = reserveUsage(request);
    old.release();
    expect(db.all("SELECT id FROM budget_reservations")).toEqual([{ id: next.sessionId }]);
    next.release();
  });
});

for (const limit of ["budget", "concurrency"]) {
  test(`independent processes serialize ${limit} claims and recover a dead owner's slot`, async () => {
    const ledgerPath = join(tempDir(), "shared.db");
    const config = limit === "budget" ? policy(ledgerPath, 1) : { ledgerPath, maxConcurrent: 1 };
    const db = openLedger(ledgerPath);
    const script = `import {reserveUsage,withUsagePolicy} from "./src/core/usage.ts";
      try {
        withUsagePolicy(${JSON.stringify(config)}, () => reserveUsage(${JSON.stringify(request)}));
        process.stdout.write("held");
      } catch (error) { process.stdout.write(error.message); }
      await Bun.stdin.text();`;
    const children = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "ignore" }));
    try {
      const responses = await Promise.all(children.map(async child =>
        new TextDecoder().decode((await child.stdout.getReader().read()).value)));
      expect(responses.filter(value => value === "held")).toHaveLength(1);
      const error = limit === "budget" ? "budget exhausted" : "Concurrent check/run limit";
      expect(responses.filter(value => value.includes(error))).toHaveLength(3);
    } finally {
      for (const child of children) child.stdin.end();
      await Promise.all(children.map(child => child.exited));
    }
    expect(db.all("SELECT id FROM budget_reservations")).toHaveLength(1);
    withUsagePolicy(config, () => reserveUsage(request).release());
    expect(db.all("SELECT id FROM budget_reservations")).toEqual([]);
  });
}

test("usage policy validation rejects invalid modes and non-positive or fractional limits", () => {
  const usage: UsageConfig = { enforce: "warn", maxConcurrent: 3 };
  expect(validateConfig({ usage }).usage).toEqual(usage);
  for (const bad of [{ enforce: "oops" }, { maxConcurrent: 0 }, { maxConcurrent: 1.5 }]) {
    expect(() => validateConfig({ usage: bad })).toThrow();
  }
});

test("a late creator cannot promote an expired reservation after capacity is reclaimed", async () => {
  const ledgerPath = join(tempDir(), "late.db");
  const db = openLedger(ledgerPath);
  const gate = Promise.withResolvers<string>();
  const destroyed: string[] = [];
  const provider = {
    ...localProvider(tempDir()), create: () => gate.promise,
    async destroy(id: string) { destroyed.push(id); },
  };
  await withUsagePolicy({ ledgerPath, maxConcurrent: 1 }, async () => {
    const late = acquire({ provider }, "run");
    db.run("UPDATE budget_reservations SET expires_at=0");
    const replacement = reserveUsage(request);
    gate.resolve("too-late");
    await expect(late).rejects.toThrow("reservation expired");
    expect(destroyed).toEqual(["too-late"]);
    expect(listActiveSessions()).toEqual([]);
    expect(db.all("SELECT id FROM budget_reservations")).toEqual([{ id: replacement.sessionId }]);
    replacement.release();
  });
});

test("estimates respect CPU, hourly price and phone budgets, including exact fractional fits", () => {
  for (const budget of [
    { unit: "vcpuHours", vcpus: 2, limit: 1 },
    { unit: "usd", usdPerHour: 0.6, limit: 0.3 },
    { unit: "phoneHours", limit: 0.5 },
  ] as const) {
    const ledgerPath = join(tempDir(), "units.db");
    withUsagePolicy({ ledgerPath, budgets: { local: budget } }, () => {
      const first = reserveUsage({ ...request, purpose: "phone", estimatedMinutes: 10 });
      expect(() => reserveUsage({ ...request, purpose: "phone", estimatedMinutes: 21 })).toThrow("budget exhausted");
      reserveUsage({ ...request, purpose: "phone", estimatedMinutes: 20 }).release();
      first.release();
    });
  }
});
