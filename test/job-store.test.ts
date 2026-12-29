import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "../src/core/database.js";
import { JobStore, type TicketPosition } from "../src/core/job-store.js";
import { LeaseQueue } from "../src/core/lease-queue.js";
import { shardWork } from "../src/phone/shard.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "agenthaul-job-store-test-"));
}

describe("JobStore", () => {
  test("enqueues FIFO, claims atomically, records result/cost, and rejects stale tokens", () => {
    const dir = tempDir();
    try {
      const db = new Database(join(dir, "ledger.sqlite"));
      const store = new JobStore(db);

      const u1 = store.enqueue({ id: "leg-1", queue: "run-a", payload: { flow: "a.yaml" } }, 1000);
      const u2 = store.enqueue({ id: "leg-2", queue: "run-a", payload: { flow: "b.yaml" } }, 1000);
      // Idempotent enqueue by id preserves existing row.
      const u1Dup = store.enqueue({ id: "leg-1", queue: "run-a", payload: { flow: "changed.yaml" } }, 2000);
      expect(u1Dup.seq).toBe(u1.seq);
      expect(u1Dup.payload).toEqual({ flow: "a.yaml" });
      expect(u2.seq).toBeGreaterThan(u1.seq);

      const c1 = store.claim<{ flow: string }>({ queue: "run-a", ttlMs: 5_000, owner: "w1", now: 1000 });
      expect(c1?.id).toBe("leg-1");
      expect(c1?.state).toBe("claimed");
      expect(c1?.attempts).toBe(1);
      expect(c1?.claimToken).toBeTruthy();

      // Wrong claimToken cannot complete, fail, or renew.
      expect(store.complete("leg-1", { claimToken: "wrong", result: { ok: true } })).toBe(false);
      expect(store.fail("leg-1", { claimToken: "wrong", error: "nope" })).toBe(false);
      expect(store.renew("leg-1", { claimToken: "wrong", ttlMs: 5_000 })).toBe(false);

      expect(
        store.complete("leg-1", {
          claimToken: c1!.claimToken!,
          result: { passed: true },
          cost: { billedMinutes: 1.5, usd: 0.02 },
          now: 2000,
        }),
      ).toBe(true);

      const done1 = store.get("leg-1");
      expect(done1?.state).toBe("done");
      expect(done1?.result).toEqual({ passed: true });
      expect(done1?.cost).toEqual({ billedMinutes: 1.5, usd: 0.02 });
      expect(done1?.finishedAt).toBe(2000);

      const c2 = store.claim<{ flow: string }>({ queue: "run-a", ttlMs: 5_000, owner: "w2", now: 2100 });
      expect(c2?.id).toBe("leg-2");
      expect(
        store.fail("leg-2", {
          claimToken: c2!.claimToken!,
          error: "assertion failed",
          cost: { billedMinutes: 0.5 },
          now: 2500,
        }),
      ).toBe(true);

      const failed2 = store.get("leg-2");
      expect(failed2?.state).toBe("failed");
      expect(failed2?.error).toBe("assertion failed");
      expect(failed2?.cost).toEqual({ billedMinutes: 0.5 });

      // Queue is now empty.
      expect(store.claim({ queue: "run-a", ttlMs: 5_000, now: 3000 })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("claim supports capability/routing match predicate in FIFO order", () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      store.enqueue({ id: "req-gpu", queue: "vms", payload: { gpu: true, tier: "paid" } });
      store.enqueue({ id: "req-free-1", queue: "vms", payload: { gpu: false, tier: "free" } });
      store.enqueue({ id: "req-free-2", queue: "vms", payload: { gpu: false, tier: "free" } });

      // Consumer policy: a free-tier CPU provider only claims non-GPU requests.
      const claimed = store.claim<{ gpu: boolean; tier: string }>({
        queue: "vms",
        ttlMs: 10_000,
        match: (u) => !u.payload.gpu,
      });
      expect(claimed?.id).toBe("req-free-1");

      // A GPU-capable provider claims the waiting GPU request.
      const claimedGpu = store.claim<{ gpu: boolean; tier: string }>({
        queue: "vms",
        ttlMs: 10_000,
        match: (u) => u.payload.gpu,
      });
      expect(claimedGpu?.id).toBe("req-gpu");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("expired claims return to pending with previous claim metadata and can be re-claimed", () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      store.enqueue({ id: "unit-1", queue: "pool-x", payload: { flow: "checkout.yaml" } }, 1000);

      const first = store.claim({
        queue: "pool-x",
        ttlMs: 1_000,
        owner: "driver-1",
        meta: { machineId: "vm-leaked-1" },
        now: 1000,
      });
      expect(first?.state).toBe("claimed");
      expect(first?.expiresAt).toBe(2000);

      // Not expired yet at t=1999.
      expect(store.expire({ queue: "pool-x", now: 1999 })).toEqual([]);

      // Expired at t=2000: returns to pending with previousClaimMeta so caller can reap vm-leaked-1.
      const expired = store.expire<{ flow: string }, { machineId: string }>({ queue: "pool-x", now: 2000 });
      expect(expired).toHaveLength(1);
      expect(expired[0]?.unit.id).toBe("unit-1");
      expect(expired[0]?.unit.state).toBe("pending");
      expect(expired[0]?.previousClaimOwner).toBe("driver-1");
      expect(expired[0]?.previousClaimMeta).toEqual({ machineId: "vm-leaked-1" });

      // Stale worker cannot complete after expiry.
      expect(store.complete("unit-1", { claimToken: first!.claimToken! })).toBe(false);

      // New worker re-claims the unit cleanly.
      const second = store.claim({ queue: "pool-x", ttlMs: 5_000, owner: "driver-2", now: 2100 });
      expect(second?.id).toBe("unit-1");
      expect(second?.attempts).toBe(2);
      expect(second?.claimToken).not.toBe(first?.claimToken);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("LeaseQueue", () => {
  test("serves N parallel lease requests against a capped pool strictly FIFO with visible positions", async () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      const capacity = 2;
      const total = 8;
      const queue = new LeaseQueue({
        store,
        pool: "android-pool",
        capacity,
        ttlMs: 5_000,
        pollIntervalMs: 10,
      });

      let active = 0;
      let maxObservedActive = 0;
      const acquiredOrder: string[] = [];
      const observedPositions = new Map<string, TicketPosition[]>();

      // Enqueue in deterministic order by launching each acquire() synchronously in a loop
      // (enqueue happens synchronously before the first await inside acquire()).
      const tasks = Array.from({ length: total }, (_, i) => {
        const id = `agent-${i + 1}`;
        observedPositions.set(id, []);
        return queue
          .acquire({
            id,
            owner: id,
            payload: { agent: id },
            onPosition: (pos) => {
              observedPositions.get(id)!.push(pos);
            },
          })
          .then(async (lease) => {
            active++;
            maxObservedActive = Math.max(maxObservedActive, active);
            acquiredOrder.push(id);
            await new Promise((r) => setTimeout(r, 25));
            active--;
            lease.release({ result: { ok: true } });
          });
      });

      await Promise.all(tasks);

      expect(maxObservedActive).toBe(capacity);
      expect(acquiredOrder).toEqual([
        "agent-1",
        "agent-2",
        "agent-3",
        "agent-4",
        "agent-5",
        "agent-6",
        "agent-7",
        "agent-8",
      ]);

      // Waiters behind the initial 2 slots must have observed visible 1-based FIFO positions.
      const agent5Positions = observedPositions.get("agent-5") ?? [];
      expect(agent5Positions.length).toBeGreaterThan(0);
      expect(agent5Positions[0]?.position).toBeGreaterThanOrEqual(1);
      // Positions must never increase while waiting.
      for (let i = 1; i < agent5Positions.length; i++) {
        const prev = agent5Positions[i - 1]?.position ?? 0;
        const curr = agent5Positions[i]?.position ?? 0;
        expect(curr).toBeLessThanOrEqual(prev);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reaps leaked machine metadata (retrying failed cleanup), retires expired lease ticket, and unblocks waiting caller", async () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      const reaped: string[] = [];
      let failFirstCleanup = true;
      const queue = new LeaseQueue({
        store,
        pool: "single-slot",
        capacity: 1,
        ttlMs: 80,
        pollIntervalMs: 15,
        onExpired: (expired) => {
          if (failFirstCleanup) {
            failFirstCleanup = false;
            throw new Error("transient reap error");
          }
          const meta = expired.previousClaimMeta as { machineId?: string } | undefined;
          if (meta?.machineId) reaped.push(meta.machineId);
        },
      });

      const first = await queue.acquire({ id: "dead-holder", owner: "proc-1" });
      first.setMeta({ machineId: "vm-abandoned-42" });
      // Simulate crashed holder: stops heartbeating without releasing.
      first.abandon();

      // A waiting caller must actually acquire the slot once dead-holder expires,
      // and the persisted cleanup obligation must be retried until it succeeds.
      const second = await queue.acquire({ id: "next-waiter", owner: "proc-2" });
      expect(second.id).toBe("next-waiter");
      second.release();

      // Ensure any remaining cleanup obligation is drained on next expire.
      await queue.expire();

      expect(reaped).toEqual(["vm-abandoned-42"]);
      expect(store.get("dead-holder")?.state).toBe("failed");
      expect(store.listCleanups("single-slot")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("removes pending ticket when a waiter aborts so later FIFO waiters are not blocked", async () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      const queue = new LeaseQueue({
        store,
        pool: "abort-pool",
        capacity: 1,
        ttlMs: 5_000,
        pollIntervalMs: 10,
      });

      const holder = await queue.acquire({ id: "holder" });
      const ac = new AbortController();
      const waiterA = queue.acquire({ id: "waiter-a", signal: ac.signal });
      const waiterB = queue.acquire({ id: "waiter-b" });

      // Abort waiter A while holder still occupies the pool.
      ac.abort(new Error("caller cancelled"));
      await expect(waiterA).rejects.toThrow("caller cancelled");
      expect(store.get("waiter-a")?.state).toBe("failed");

      // Releasing holder must immediately unblock waiter B.
      holder.release();
      const leaseB = await waiterB;
      expect(leaseB.id).toBe("waiter-b");
      leaseB.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Durable shardWork edge cases", () => {
  test("rejects mismatched work-item identity on resume", async () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      await shardWork(["a.yaml", "b.yaml"], async (item) => item, {
        concurrency: 2,
        durable: { store, runId: "mismatch-run" },
      });

      await expect(
        shardWork(["b.yaml", "a.yaml"], async (item) => item, {
          concurrency: 2,
          durable: { store, runId: "mismatch-run" },
        }),
      ).rejects.toThrow(/item mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("waits for outstanding claims to expire instead of returning incomplete results", async () => {
    const dir = tempDir();
    try {
      const store = new JobStore(new Database(join(dir, "ledger.sqlite")));
      store.enqueue({ id: "wait-run:0", queue: "wait-run", payload: { index: 0, itemKey: "only-leg" } });
      store.claim({ queue: "wait-run", ttlMs: 80, owner: "crashed-driver" });

      // Restart immediately before the 80ms claim expires: shardWork must wait and then reclaim & complete it.
      const outcomes = await shardWork(["only-leg"], async (item) => `ran:${item}`, {
        concurrency: 1,
        durable: { store, runId: "wait-run", claimTtlMs: 80 },
      });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.ok).toBe(true);
      expect(outcomes[0]?.value).toBe("ran:only-leg");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Durable shardWork crash-resume", () => {
  test("kill driver mid-shard with SIGKILL and resume without re-executing completed legs or leaking machines", async () => {
    const dir = tempDir();
    try {
      const dbPath = join(dir, "ledger.sqlite");
      const logPath = join(dir, "events.jsonl");
      const driverScript = join(dir, "driver.ts");
      const shardModule = resolve(import.meta.dir, "../src/phone/shard.ts");
      const storeModule = resolve(import.meta.dir, "../src/core/job-store.ts");

      writeFileSync(
        driverScript,
        `import { appendFileSync } from "node:fs";
import { shardWork } from ${JSON.stringify(shardModule)};
import { openJobStore } from ${JSON.stringify(storeModule)};

const dbPath = process.env.TEST_DB!;
const logPath = process.env.TEST_LOG!;
const runId = process.env.TEST_RUN_ID!;
const phase = process.env.TEST_PHASE!;
const store = openJobStore(dbPath);
const items = ["leg-0", "leg-1", "leg-2", "leg-3", "leg-4", "leg-5"];

const record = (entry: Record<string, unknown>) => {
  appendFileSync(logPath, JSON.stringify({ phase, ...entry }) + "\\n");
};

const outcomes = await shardWork(
  items,
  async (item, ctx) => {
    const machineId = \`vm-\${phase}-\${item}\`;
    ctx.setClaimMeta?.({ machineId });
    record({ type: "start", item, machineId });
    if (phase === "crash" && (item === "leg-2" || item === "leg-3")) {
      // Signal parent that 2 legs are mid-flight, then hang until SIGKILL.
      record({ type: "midflight", item, machineId });
      await new Promise(() => {});
    }
    await new Promise((r) => setTimeout(r, 15));
    record({ type: "release", item, machineId });
    return { leg: item, ranIn: phase };
  },
  {
    concurrency: 2,
    durable: {
      store,
      runId,
      claimTtlMs: 250,
      owner: phase,
      onExpiredClaim: (expired) => {
        const meta = expired.previousClaimMeta as { machineId?: string } | undefined;
        if (meta?.machineId) {
          record({ type: "reap", machineId: meta.machineId, unitId: expired.unit.id });
        }
      },
    },
  },
);

record({ type: "done", total: outcomes.length, ok: outcomes.every((o) => o.ok) });
`,
      );

      // Phase 1: start driver, wait until legs 0 & 1 finish and legs 2 & 3 are mid-flight, then SIGKILL.
      const child1 = spawn(process.execPath, ["run", driverScript], {
        env: { ...process.env, TEST_DB: dbPath, TEST_LOG: logPath, TEST_RUN_ID: "nightly-1", TEST_PHASE: "crash" },
        stdio: "inherit",
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        const deadline = Date.now() + 10_000;
        const poll = setInterval(() => {
          if (Date.now() > deadline) {
            clearInterval(poll);
            child1.kill("SIGKILL");
            rejectReady(new Error("Timed out waiting for mid-flight legs"));
            return;
          }
          try {
            const lines = readFileSync(logPath, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((l) => JSON.parse(l) as { type: string });
            const midflight = lines.filter((l) => l.type === "midflight").length;
            const released = lines.filter((l) => l.type === "release").length;
            if (released >= 2 && midflight >= 2) {
              clearInterval(poll);
              resolveReady();
            }
          } catch {
            // Log file not created yet.
          }
        }, 20);
      });

      child1.kill("SIGKILL");
      await new Promise<void>((resolveExit) => child1.once("exit", () => resolveExit()));

      // Wait for claimTtlMs (250ms) to elapse so crashed claims expire cleanly.
      await new Promise((r) => setTimeout(r, 320));

      // Phase 2: restart driver with the same runId.
      const child2 = spawn(process.execPath, ["run", driverScript], {
        env: { ...process.env, TEST_DB: dbPath, TEST_LOG: logPath, TEST_RUN_ID: "nightly-1", TEST_PHASE: "resume" },
        stdio: "inherit",
      });
      const exitCode = await new Promise<number | null>((resolveExit) => child2.once("exit", (code) => resolveExit(code)));
      expect(exitCode).toBe(0);

      const events = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { phase: string; type: string; item?: string; machineId?: string; ok?: boolean; total?: number });

      // Legs 0 and 1 completed in phase 1 and must NOT be re-executed in phase 2.
      const resumeStarts = events.filter((e) => e.phase === "resume" && e.type === "start").map((e) => e.item);
      expect(resumeStarts).not.toContain("leg-0");
      expect(resumeStarts).not.toContain("leg-1");
      expect(resumeStarts.sort()).toEqual(["leg-2", "leg-3", "leg-4", "leg-5"]);

      // Every machine acquired across both phases was either released normally or reaped on expiry (zero leaks).
      const startedMachines = new Set(events.filter((e) => e.type === "start").map((e) => e.machineId!));
      const cleanedMachines = new Set(
        events.filter((e) => e.type === "release" || e.type === "reap").map((e) => e.machineId!),
      );
      expect([...startedMachines].sort()).toEqual([...cleanedMachines].sort());

      const doneEvent = events.find((e) => e.type === "done");
      expect(doneEvent?.ok).toBe(true);
      expect(doneEvent?.total).toBe(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
