import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { makeCtx } from "../src/config.js";
import { acquire, destroyEphemeral } from "../src/core/machine.js";
import { ProviderError, type ListedMachine, type Provider } from "../src/core/provider.js";
import { reapSpecs } from "../src/core/reaper.js";
import {
  DEFAULT_MAX_CONCURRENT_EPHEMERAL,
  releaseReservationByMachine,
  reserveCapacity,
} from "../src/core/reservation.js";
import { RunnerError, type BatchRunner } from "../src/core/runner.js";
import {
  listActiveSessions,
  openLedger,
  registerActiveSession,
  withUsageConfig,
  withUsageLedger,
} from "../src/core/usage.js";
import { iosRun } from "../src/presets/ios.js";
import { gitRepo, tempDir } from "./helpers.js";

function makeProvider(options: {
  name: string;
  createDelayMs?: number;
  failCreate?: () => Error | undefined;
  failDestroy?: () => Error | undefined;
  machines?: ListedMachine[];
}) {
  let seq = 0;
  let createCalls = 0;
  const listed = [...(options.machines ?? [])];
  const provider: Provider = {
    name: options.name,
    maxExecMs: 60_000,
    async create(input) {
      createCalls += 1;
      const err = options.failCreate?.();
      if (err) throw err;
      if (options.createDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.createDelayMs));
      }
      seq += 1;
      const id = `vm-${seq}`;
      listed.push({
        id,
        state: "running",
        labels: { ...input.labels },
      });
      return id;
    },
    async lookup({ id, name }) {
      return { id: id ?? name ?? "vm-1", state: "running" };
    },
    async wake() {},
    async exec() {
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async write() {},
    async read() {
      return new Uint8Array();
    },
    async destroy(id) {
      const err = options.failDestroy?.();
      if (err) throw err;
      const idx = listed.findIndex((m) => m.id === id);
      if (idx >= 0) listed.splice(idx, 1);
    },
    async list() {
      return [...listed];
    },
  };
  return {
    provider,
    get createCalls() {
      return createCalls;
    },
    listed,
  };
}

function getDeadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (!child.pid) throw new Error("Expected child pid");
  return child.pid;
}

describe("atomic budget reservations and concurrency caps", () => {
  test("parallel acquire() calls against a 1-run SQLite budget admit exactly 1 before provider.create()", async () => {
    const ledgerPath = join(tempDir(), "agenthaul.db");
    const fake = makeProvider({ name: "budget-prov", createDelayMs: 40 });
    const usageConfig = {
      budgets: { "budget-prov": { limit: 60, unit: "machineMinutes" as const } },
    };

    const results = await Promise.allSettled([
      acquire({ provider: fake.provider, lifetimeMinutes: 40 }, "check", { ledgerPath, usageConfig }),
      acquire({ provider: fake.provider, lifetimeMinutes: 40 }, "check", { ledgerPath, usageConfig }),
      acquire({ provider: fake.provider, lifetimeMinutes: 40 }, "check", { ledgerPath, usageConfig }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    expect(fake.createCalls).toBe(1);
    for (const r of rejected) {
      expect(String(r.reason)).toContain("Monthly budget exhausted for budget-prov");
    }

    await fulfilled[0]!.value.destroy();
    const db = openLedger(ledgerPath);
    expect(db.all("SELECT * FROM budget_reservations")).toHaveLength(0);
    expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(2);
  });

  test("multi-process SQLite race allows zero oversubscription for both budget and concurrency", async () => {
    const budgetDb = join(tempDir(), "race-budget.db");
    const budgetScript = `
      import { reserveCapacity } from "./src/core/reservation.ts";
      try {
        reserveCapacity({
          provider: "race-prov",
          purpose: "check",
          estimatedMinutes: 40,
          ledgerPath: ${JSON.stringify(budgetDb)},
          config: { budgets: { "race-prov": { limit: 50, unit: "machineMinutes" } } },
        });
        process.stdout.write("admitted");
        await Bun.stdin.text();
      } catch (error) {
        process.stdout.write("rejected:" + (error instanceof Error ? error.message : String(error)));
      }
    `;
    const budgetProcs = Array.from({ length: 5 }, () =>
      Bun.spawn([process.execPath, "-e", budgetScript], { stdin: "pipe", stdout: "pipe" }),
    );
    try {
      const outputs = await Promise.all(
        budgetProcs.map(async (p) => new TextDecoder().decode((await p.stdout.getReader().read()).value)),
      );
      expect(outputs.filter((o) => o === "admitted")).toHaveLength(1);
      expect(outputs.filter((o) => o.startsWith("rejected:") && o.includes("Monthly budget exhausted"))).toHaveLength(4);
    } finally {
      for (const p of budgetProcs) p.stdin.end();
      await Promise.all(budgetProcs.map((p) => p.exited));
    }

    const capDb = join(tempDir(), "race-cap.db");
    const capScript = `
      import { reserveCapacity } from "./src/core/reservation.ts";
      try {
        reserveCapacity({
          provider: "cap-prov",
          purpose: "run",
          estimatedMinutes: 10,
          ledgerPath: ${JSON.stringify(capDb)},
          maxConcurrent: 1,
        });
        process.stdout.write("admitted");
        await Bun.stdin.text();
      } catch (error) {
        process.stdout.write("rejected:" + (error instanceof Error ? error.message : String(error)));
      }
    `;
    const capProcs = Array.from({ length: 5 }, () =>
      Bun.spawn([process.execPath, "-e", capScript], { stdin: "pipe", stdout: "pipe" }),
    );
    try {
      const outputs = await Promise.all(
        capProcs.map(async (p) => new TextDecoder().decode((await p.stdout.getReader().read()).value)),
      );
      expect(outputs.filter((o) => o === "admitted")).toHaveLength(1);
      expect(outputs.filter((o) => o.startsWith("rejected:") && o.includes("Concurrency limit reached"))).toHaveLength(4);
    } finally {
      for (const p of capProcs) p.stdin.end();
      await Promise.all(capProcs.map((p) => p.exited));
    }
  });

  test("enforces default 4 cap on check/run, explicit caps, and provider-map caps without capping phone/ios at 4", async () => {
    const ledgerPath = join(tempDir(), "caps.db");
    const fake = makeProvider({ name: "cap-test" });

    // Default cap of 4 applies to `check`.
    const checks = [];
    for (let i = 0; i < DEFAULT_MAX_CONCURRENT_EPHEMERAL; i++) {
      checks.push(await acquire({ provider: fake.provider, lifetimeMinutes: 10 }, "check", { ledgerPath }));
    }
    await expect(
      acquire({ provider: fake.provider, lifetimeMinutes: 10 }, "check", { ledgerPath }),
    ).rejects.toThrow(/Concurrency limit reached for cap-test/);

    // Destroying one frees a slot for the next `check`.
    await checks[0]!.destroy();
    const replacement = await acquire({ provider: fake.provider, lifetimeMinutes: 10 }, "check", { ledgerPath });
    await Promise.all([replacement.destroy(), ...checks.slice(1).map((m) => m.destroy())]);

    // Default cap of 4 does NOT restrict `phone`, `phoneShard`, or `ios`.
    const nonCappedHandles = [];
    for (const purpose of ["phone", "phoneShard", "ios"]) {
      for (let i = 0; i < 6; i++) {
        nonCappedHandles.push(
          reserveCapacity({ provider: "uncapped-prov", purpose, estimatedMinutes: 10, ledgerPath }),
        );
      }
    }
    for (const h of nonCappedHandles) h.release();

    // Provider-map cap enforces across purposes for the named provider.
    const mapConfig = { maxConcurrent: { "map-prov": 2 } };
    const r1 = reserveCapacity({ provider: "map-prov", purpose: "check", estimatedMinutes: 10, ledgerPath, config: mapConfig });
    const r2 = reserveCapacity({ provider: "map-prov", purpose: "run", estimatedMinutes: 10, ledgerPath, config: mapConfig });
    expect(() =>
      reserveCapacity({ provider: "map-prov", purpose: "phone", estimatedMinutes: 10, ledgerPath, config: mapConfig }),
    ).toThrow(/Concurrency limit reached for map-prov/);
    r1.release();
    const r3 = reserveCapacity({ provider: "map-prov", purpose: "phone", estimatedMinutes: 10, ledgerPath, config: mapConfig });
    r2.release();
    r3.release();
  });

  test("reclaims dead-PID unbound reservations while preserving bound reservations until destroy/reap/expiry", async () => {
    const ledgerPath = join(tempDir(), "pid.db");
    const deadPid = getDeadPid();
    let clockMs = Date.parse("2026-12-10T10:00:00.000Z");
    const now = () => new Date(clockMs);

    // Dead-PID unbound reservation is reclaimed automatically.
    reserveCapacity({
      provider: "pid-prov",
      purpose: "check",
      estimatedMinutes: 30,
      ledgerPath,
      maxConcurrent: 1,
      pid: deadPid,
      now,
    });
    const rebound = reserveCapacity({
      provider: "pid-prov",
      purpose: "check",
      estimatedMinutes: 30,
      ledgerPath,
      maxConcurrent: 1,
      pid: deadPid,
      now,
    });
    // Bind it to a machine — now even though its creator PID is dead, it MUST persist!
    rebound.bind("vm-bound", "sess-bound");

    expect(() =>
      reserveCapacity({
        provider: "pid-prov",
        purpose: "check",
        estimatedMinutes: 30,
        ledgerPath,
        maxConcurrent: 1,
        now,
      }),
    ).toThrow(/Concurrency limit reached/);

    // Explicit release by machine clears the bound reservation.
    releaseReservationByMachine("pid-prov", "vm-bound", ledgerPath);
    const expiring = reserveCapacity({
      provider: "pid-prov",
      purpose: "check",
      estimatedMinutes: 5,
      ledgerPath,
      maxConcurrent: 1,
      pid: deadPid,
      now,
    });
    expiring.bind("vm-exp", "sess-exp");

    // Advance past expiry -> reservation is pruned automatically.
    clockMs += 6 * 60_000;
    const afterExpiry = reserveCapacity({
      provider: "pid-prov",
      purpose: "check",
      estimatedMinutes: 5,
      ledgerPath,
      maxConcurrent: 1,
      now,
    });
    afterExpiry.release();
  });

  test("releases reservation on provider.create() failure, destroyEphemeral(not_found), and reapSpecs() deletion/pruning", async () => {
    const ledgerPath = join(tempDir(), "lifecycle.db");
    let shouldFail = true;
    const fake = makeProvider({
      name: "life-prov",
      failCreate: () => (shouldFail ? new ProviderError("quota blip", "unavailable", "life-prov") : undefined),
    });

    await expect(
      acquire({ provider: fake.provider, lifetimeMinutes: 15 }, "check", { ledgerPath, maxConcurrent: 1 }),
    ).rejects.toThrow("quota blip");
    shouldFail = false;

    const machine = await acquire({ provider: fake.provider, lifetimeMinutes: 15 }, "check", {
      ledgerPath,
      maxConcurrent: 1,
    });
    const db = openLedger(ledgerPath);
    expect(db.all("SELECT * FROM budget_reservations")).toHaveLength(1);

    // Reap deleting the live machine clears its reservation.
    await reapSpecs([{ provider: fake.provider }], { all: true, ledgerPath });
    expect(db.all("SELECT * FROM budget_reservations")).toHaveLength(0);

    // destroyEphemeral treating not_found as success clears the reservation.
    const goneFake = makeProvider({
      name: "gone-prov",
      failDestroy: () => new ProviderError("already gone", "not_found", "gone-prov"),
    });
    const goneMachine = await acquire({ provider: goneFake.provider, lifetimeMinutes: 15 }, "run", {
      ledgerPath,
      maxConcurrent: 1,
    });
    expect(await destroyEphemeral(goneMachine, "run", ledgerPath)).toEqual({ ok: true });
    expect(db.all("SELECT * FROM budget_reservations")).toHaveLength(0);

    // Stale session pruning in reapSpecs clears the bound reservation too.
    const stale = reserveCapacity({ provider: "life-prov", purpose: "check", estimatedMinutes: 30, ledgerPath, maxConcurrent: 1 });
    stale.bind("vm-vanished", "sess-vanished");
    registerActiveSession({
      sessionId: "sess-vanished",
      provider: "life-prov",
      machineId: "vm-vanished",
      purpose: "check",
      mode: "ephemeral",
      startedAt: new Date().toISOString(),
      ledgerPath,
    });
    const emptyList = makeProvider({ name: "life-prov", machines: [] });
    const reaped = await reapSpecs([{ provider: emptyList.provider }], { ledgerPath });
    expect(reaped.prunedSessions.map((s) => s.sessionId)).toEqual(["sess-vanished"]);
    expect(db.all("SELECT * FROM budget_reservations")).toHaveLength(0);
    // Keep TS happy about unused `machine`.
    expect(machine.id).toBe("vm-1");
  });

  test("usage.enforce: false opts out of budget rejection while keeping concurrency caps", () => {
    const ledgerPath = join(tempDir(), "enforce.db");
    const config = {
      enforce: false,
      budgets: { "optout-prov": { limit: 10, unit: "machineMinutes" as const } },
    };

    const r1 = reserveCapacity({ provider: "optout-prov", purpose: "check", estimatedMinutes: 30, ledgerPath, config, maxConcurrent: 2 });
    const r2 = reserveCapacity({ provider: "optout-prov", purpose: "check", estimatedMinutes: 30, ledgerPath, config, maxConcurrent: 2 });
    expect(() =>
      reserveCapacity({ provider: "optout-prov", purpose: "check", estimatedMinutes: 30, ledgerPath, config, maxConcurrent: 2 }),
    ).toThrow(/Concurrency limit reached for optout-prov/);
    r1.release();
    r2.release();
  });

  test("iosRun reserves with billingMultiplier, blocks oversubscription, releases on completion/trigger-fail/not_found, and keeps on transport error", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const ledgerPath = join(tempDir(), "ios-reserve.db");
    const usageConfig = {
      budgets: { "github-actions": { limit: 150, unit: "machineMinutes" as const } },
    };
    let triggerCount = 0;

    const makeIosRunner = (overrides: Partial<BatchRunner>): BatchRunner => ({
      name: "github-actions",
      billingMultiplier: () => 10,
      async trigger() {
        triggerCount += 1;
        return { id: `gha-${triggerCount}` };
      },
      async status(id) {
        return { id, status: "succeeded" };
      },
      async cancel() {},
      async artifacts() {
        return [];
      },
      async downloadArtifact() {
        return new Uint8Array();
      },
      ...overrides,
    });

    await withUsageLedger(ledgerPath, () =>
      withUsageConfig(usageConfig, async () => {
        // 1. Trigger failure releases the reservation immediately.
        await expect(
          iosRun(
            {
              runner: makeIosRunner({
                async trigger() {
                  throw new Error("trigger failed");
                },
              }),
            },
            makeCtx(repo),
            { ref: "main", timeoutMinutes: 10, pollMs: 1, out: tempDir() },
          ),
        ).rejects.toThrow("trigger failed");
        expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toHaveLength(0);

        // 2. Concurrent runs: 10m * 10x = 100m each against 150m limit -> only 1 triggers.
        const slowRunner = makeIosRunner({
          async trigger() {
            triggerCount += 1;
            await new Promise((r) => setTimeout(r, 40));
            return { id: `gha-${triggerCount}` };
          },
        });
        const settled = await Promise.allSettled([
          iosRun({ runner: slowRunner }, makeCtx(repo), { ref: "main", timeoutMinutes: 10, pollMs: 1, out: tempDir() }),
          iosRun({ runner: slowRunner }, makeCtx(repo), { ref: "main", timeoutMinutes: 10, pollMs: 1, out: tempDir() }),
        ]);
        expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
        expect(settled.filter((s) => s.status === "rejected")).toHaveLength(1);
        expect(triggerCount).toBe(1);
        // Normal completion releases the reservation.
        expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toHaveLength(0);

        // 3. Confirmed RunnerError("not_found") releases the reservation.
        await expect(
          iosRun(
            {
              runner: makeIosRunner({
                async status() {
                  throw new RunnerError("gone", "not_found", "github-actions");
                },
              }),
            },
            makeCtx(repo),
            { ref: "main", timeoutMinutes: 10, pollMs: 1, out: tempDir() },
          ),
        ).rejects.toThrow("gone");
        expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toHaveLength(0);

        // 4. Transport poll failure keeps reservation bound + active session intact.
        await expect(
          iosRun(
            {
              runner: makeIosRunner({
                async status() {
                  throw new Error("poll socket hang up");
                },
              }),
            },
            makeCtx(repo),
            { ref: "main", timeoutMinutes: 10, pollMs: 1, out: tempDir() },
          ),
        ).rejects.toThrow("poll socket hang up");
        expect(listActiveSessions(ledgerPath)).toHaveLength(1);
        expect(openLedger(ledgerPath).all("SELECT * FROM budget_reservations")).toHaveLength(1);

        // Follow-up run sees the committed 100m reservation and cannot oversubscribe the 150m limit.
        await expect(
          iosRun({ runner: makeIosRunner({}) }, makeCtx(repo), { ref: "main", timeoutMinutes: 10, pollMs: 1, out: tempDir() }),
        ).rejects.toThrow(/Monthly budget exhausted for github-actions/);
      }),
    );
  });

  test("JSONL ledger reservations isolate distinct paths and support disabled ledgers", () => {
    const dir = tempDir();
    const ledgerA = join(dir, "a.jsonl");
    const ledgerB = join(dir, "b.jsonl");
    const hA = reserveCapacity({ provider: "jsonl-prov", purpose: "check", estimatedMinutes: 10, ledgerPath: ledgerA, maxConcurrent: 1 });
    // Separate ledger path must not collide.
    const hB = reserveCapacity({ provider: "jsonl-prov", purpose: "check", estimatedMinutes: 10, ledgerPath: ledgerB, maxConcurrent: 1 });
    expect(() =>
      reserveCapacity({ provider: "jsonl-prov", purpose: "check", estimatedMinutes: 10, ledgerPath: ledgerA, maxConcurrent: 1 }),
    ).toThrow(/Concurrency limit reached/);
    hA.release();
    hB.release();

    const hOff = reserveCapacity({ provider: "off-prov", purpose: "check", estimatedMinutes: 10, ledgerPath: "off", maxConcurrent: 1 });
    expect(() =>
      reserveCapacity({ provider: "off-prov", purpose: "check", estimatedMinutes: 10, ledgerPath: "off", maxConcurrent: 1 }),
    ).toThrow(/Concurrency limit reached/);
    hOff.release();
  });

  test("read-only SQLite DB fails closed when budgeted or capped and falls back to memory when unmetered and uncapped", () => {
    const ledgerPath = join(tempDir(), "readonly.db");
    const db = openLedger(ledgerPath);
    db.exec("PRAGMA query_only = ON");
    try {
      // Unmetered and uncapped: falls back to the in-memory bucket and cleans up on release.
      const fallback = reserveCapacity({ provider: "unmetered-ro", purpose: "phone", estimatedMinutes: 10, ledgerPath });
      fallback.bind("vm-ro-1", "sess-ro-1");
      releaseReservationByMachine("unmetered-ro", "vm-ro-1", ledgerPath);
      fallback.release();

      // Capped (`check` has default cap of 4): fails closed on read-only DB.
      expect(() =>
        reserveCapacity({ provider: "unmetered-ro", purpose: "check", estimatedMinutes: 10, ledgerPath }),
      ).toThrow(/readonly/i);

      // Budgeted (even uncapped purpose `phone`): fails closed on read-only DB.
      expect(() =>
        reserveCapacity({
          provider: "budgeted-ro",
          purpose: "phone",
          estimatedMinutes: 10,
          ledgerPath,
          config: { budgets: { "budgeted-ro": { limit: 60, unit: "machineMinutes" } } },
        }),
      ).toThrow(/readonly/i);
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }
  });
});
