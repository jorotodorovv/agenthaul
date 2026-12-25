import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, type PhoneConfig } from "../src/config.js";
import type { Machine } from "../src/core/machine.js";
import { ProviderError, type Provider } from "../src/core/provider.js";
import type { DevicePlatform, MobileDevice } from "../src/phone/platform.js";
import { startDevice } from "../src/phone/lifecycle/session.js";
import {
  claimExplicitPhone,
  claimIdleForRetirement,
  claimPooledPhone,
  clearPooledPhones,
  destroyRetiredPhones,
  listPooledPhones,
  projectIsolationKey,
  registerPooledPhone,
  releasePooledPhone,
  reuseBounds,
} from "../src/phone/pool/ledger.js";
import { verifyDevice } from "../src/phone/pool/verify.js";
import type { PoolCriteria, PooledPhone } from "../src/phone/pool/types.js";
import { tempDir } from "./helpers.js";

const SEED = Number(process.env.AGENTHAUL_PROPERTY_SEED ?? 20260410);

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const d: Deferred<T> = {
    promise: undefined as unknown as Promise<T>,
    resolve: (value: T) => {
      if (d.settled) return;
      d.settled = true;
      resolve(value);
    },
    reject: (reason?: unknown) => {
      if (d.settled) return;
      d.settled = true;
      reject(reason);
    },
    settled: false,
  };
  d.promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return d;
}

function flushMicrotasks(ticks = 6): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i++) {
    p = p.then(() => undefined);
  }
  return p;
}

interface ProviderCall {
  boxId: string;
  op: "create" | "lookup" | "wake" | "exec" | "write" | "read" | "destroy";
}

interface RecordingProvider {
  provider: Provider;
  created: string[];
  destroyCount: Map<string, number>;
  emulatorStarted: string[];
  callsAfterDestroy: ProviderCall[];
  transientDestroyFailures: Set<string>;
  failCreateNext: boolean;
  /** Resolve a pending async create if one is queued. */
  pendingCreates: Array<{ boxId: string; gate: Deferred<void> }>;
  deferNextCreate: boolean;
  assertInvariants(): void;
}

function makeRecordingProvider(): RecordingProvider {
  let seq = 0;
  const created: string[] = [];
  const destroyCount = new Map<string, number>();
  const emulatorStarted: string[] = [];
  const callsAfterDestroy: ProviderCall[] = [];
  const transientDestroyFailures = new Set<string>();
  const pendingCreates: Array<{ boxId: string; gate: Deferred<void> }> = [];

  const rec: RecordingProvider = {
    provider: undefined as unknown as Provider,
    created,
    destroyCount,
    emulatorStarted,
    callsAfterDestroy,
    transientDestroyFailures,
    failCreateNext: false,
    pendingCreates,
    deferNextCreate: false,
    assertInvariants() {
      const leaks: string[] = [];
      const doubleDestroys: string[] = [];
      for (const id of created) {
        const count = destroyCount.get(id) ?? 0;
        if (count === 0) leaks.push(id);
        if (count > 1) doubleDestroys.push(`${id} (${count}x)`);
      }
      expect({
        leaks,
        doubleDestroys,
        callsAfterDestroy,
      }).toEqual({
        leaks: [],
        doubleDestroys: [],
        callsAfterDestroy: [],
      });
    },
  };

  const recordPostDestroy = (boxId: string, op: ProviderCall["op"]) => {
    if ((destroyCount.get(boxId) ?? 0) > 0) {
      callsAfterDestroy.push({ boxId, op });
    }
  };

  rec.provider = {
    name: "fake-property",
    maxExecMs: 60_000,
    async create() {
      if (rec.failCreateNext) {
        rec.failCreateNext = false;
        throw new Error("simulated provider create failure");
      }
      const boxId = `box-${++seq}`;
      if (rec.deferNextCreate) {
        rec.deferNextCreate = false;
        const gate = deferred<void>();
        pendingCreates.push({ boxId, gate });
        await gate.promise;
      }
      created.push(boxId);
      destroyCount.set(boxId, 0);
      return boxId;
    },
    async lookup(ref) {
      const id = ref.id ?? ref.name ?? "";
      recordPostDestroy(id, "lookup");
      if (!destroyCount.has(id) || (destroyCount.get(id) ?? 0) > 0) {
        throw new ProviderError(`box ${id} not found`, "not_found", "fake-property");
      }
      return { id, state: "running" };
    },
    async wake(id) {
      recordPostDestroy(id, "wake");
    },
    async exec(id) {
      recordPostDestroy(id, "exec");
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async write(id) {
      recordPostDestroy(id, "write");
    },
    async read(id) {
      recordPostDestroy(id, "read");
      return new Uint8Array();
    },
    async destroy(id) {
      if (transientDestroyFailures.delete(id)) {
        throw new ProviderError(`transient destroy error for ${id}`, "unavailable", "fake-property");
      }
      recordPostDestroy(id, "destroy");
      destroyCount.set(id, (destroyCount.get(id) ?? 0) + 1);
    },
  };

  return rec;
}

type LifecycleEvent =
  | { type: "start"; mode: "disposable-up" | "disposable-verify" | "pooled-verify"; deferCreate: boolean }
  | { type: "bootOk"; target: number }
  | { type: "bootFail"; target: number }
  | { type: "assign"; mode: "pooled" | "explicit"; target: number }
  | { type: "finish"; target: number; ok: boolean; resetFail: boolean }
  | { type: "cancel"; target: number }
  | { type: "timeout"; advanceMs: number }
  | { type: "destroy"; target: number; force: boolean };

const lifecycleEventArb: fc.Arbitrary<LifecycleEvent> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("start" as const),
      mode: fc.constantFrom("disposable-up" as const, "disposable-verify" as const, "pooled-verify" as const),
      deferCreate: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("bootOk" as const),
      target: fc.nat({ max: 10 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("bootFail" as const),
      target: fc.nat({ max: 10 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("assign" as const),
      mode: fc.constantFrom("pooled" as const, "explicit" as const),
      target: fc.nat({ max: 10 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("finish" as const),
      target: fc.nat({ max: 10 }),
      ok: fc.boolean(),
      resetFail: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("cancel" as const),
      target: fc.nat({ max: 10 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("timeout" as const),
      advanceMs: fc.constantFrom(60_000, 10 * 60_000, 30 * 60_000),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("destroy" as const),
      target: fc.nat({ max: 10 }),
      force: fc.boolean(),
    }),
  },
);

interface TaskHandle {
  id: number;
  kind: "up" | "verify";
  controller: AbortController;
  promise: Promise<void>;
  done: boolean;
  boxId?: string;
  bootGate?: Deferred<void>;
  workGate?: Deferred<{ ok: boolean; resetFail: boolean }>;
  resetFail: boolean;
}

describe("phone lifecycle property-based leak tests", () => {
  test("async startDevice / verifyDevice / pool lifecycle preserves zero leaks, zero double-destroy, mutual exclusion, and no post-destroy calls", async () => {
    const prevLedger = process.env.AGENTHAUL_USAGE_LEDGER;

    try {
      await fc.assert(
        fc.asyncProperty(fc.array(lifecycleEventArb, { minLength: 1, maxLength: 50 }), async (events) => {
          const dir = tempDir();
          process.env.AGENTHAUL_USAGE_LEDGER = join(dir, "pool.db");
          const rec = makeRecordingProvider();
          const root = join(dir, "repo");
          const ctx = makeCtx(root);
          const config: PhoneConfig = {
            machine: { provider: rec.provider, from: "snap-1", lifetimeMinutes: 15 },
            reuse: { maxLifetimeMinutes: 15, idleTimeoutMinutes: 5, maxReuses: 2 },
          };

          // Track concurrent tasks per boxId to assert mutual exclusion.
          const activeOnBox = new Map<string, number>();
          let maxConcurrencyObserved = 0;
          const enterBox = (boxId: string) => {
            const next = (activeOnBox.get(boxId) ?? 0) + 1;
            activeOnBox.set(boxId, next);
            if (next > maxConcurrencyObserved) maxConcurrencyObserved = next;
          };
          const leaveBox = (boxId: string) => {
            const cur = activeOnBox.get(boxId) ?? 0;
            activeOnBox.set(boxId, Math.max(0, cur - 1));
          };

          // Keep track of interactive phones returned by `startDevice` so we can destroy them on `destroy` or final cleanup.
          const interactivePhones = new Map<string, MobileDevice>();
          const tasks: TaskHandle[] = [];
          let taskSeq = 0;
          let draining = false;

          // Map each Machine instance to the TaskHandle that created/attached it.
          const taskByMachine = new WeakMap<Machine, TaskHandle>();
          const pendingAttachTask = new Map<string, TaskHandle>();

          const platform: DevicePlatform<MobileDevice> = {
            create(machine) {
              const owner = taskByMachine.get(machine) ?? pendingAttachTask.get(machine.id);
              if (owner) {
                owner.boxId = machine.id;
                taskByMachine.set(machine, owner);
                pendingAttachTask.delete(machine.id);
              }
              const device: MobileDevice = {
                machine,
                async boot(signal) {
                  rec.emulatorStarted.push(machine.id);
                  enterBox(machine.id);
                  try {
                    const task = taskByMachine.get(machine);
                    if (task && !draining) {
                      const gate = deferred<void>();
                      task.bootGate = gate;
                      await Promise.race([
                        gate.promise,
                        new Promise<never>((_, reject) => {
                          if (signal?.aborted) reject(new Error("aborted"));
                          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                        }),
                      ]);
                    }
                  } finally {
                    leaveBox(machine.id);
                  }
                },
                async healthCheck() {
                  enterBox(machine.id);
                  try {
                    return { ok: true };
                  } finally {
                    leaveBox(machine.id);
                  }
                },
                async resetState() {
                  enterBox(machine.id);
                  try {
                    const task = taskByMachine.get(machine);
                    if (task?.resetFail) {
                      throw new Error("simulated reset failure");
                    }
                  } finally {
                    leaveBox(machine.id);
                  }
                },
                async installConfiguredApp() {
                  enterBox(machine.id);
                  try {
                    // no-op
                  } finally {
                    leaveBox(machine.id);
                  }
                },
                async open() {},
                async ui() {
                  return "";
                },
                async tap() {
                  return { x: 0, y: 0, label: "" };
                },
                async type() {},
                async shot(file) {
                  return file;
                },
                async act() {
                  enterBox(machine.id);
                  try {
                    const task = taskByMachine.get(machine);
                    if (task && !draining) {
                      const gate = deferred<{ ok: boolean; resetFail: boolean }>();
                      task.workGate = gate;
                      const outcome = await gate.promise;
                      task.resetFail = outcome.resetFail;
                      return { ok: outcome.ok, completed: outcome.ok ? 1 : 0, shots: [] };
                    }
                    return { ok: true, completed: 1, shots: [] };
                  } finally {
                    leaveBox(machine.id);
                  }
                },
                async maestro() {
                  return { code: 0, files: [] };
                },
                async readLogs() {
                  return { text: "", hits: [] };
                },
              };
              return device;
            },
            async ensureImage() {
              return undefined;
            },
            poolCriteria(cfg, c, scope): PoolCriteria {
              return {
                projectKey: projectIsolationKey(c.root),
                scope,
                provider: cfg.machine.provider.name,
                avd: "pixel",
                snapshotSlug: "snap-1",
                expoSdk: "",
              };
            },
            async prepare() {},
          };

          const launchTask = (
            kind: "up" | "verify",
            fn: (handle: TaskHandle) => Promise<void>,
          ) => {
            const handle: TaskHandle = {
              id: ++taskSeq,
              kind,
              controller: new AbortController(),
              promise: Promise.resolve(),
              done: false,
              resetFail: false,
            };
            tasks.push(handle);
            handle.promise = fn(handle)
              .catch(() => {
                // Expected on bootFail, cancel, explicit claim rejection, etc.
              })
              .finally(() => {
                handle.done = true;
              });
          };

          try {
            for (const ev of events) {
              switch (ev.type) {
                case "start": {
                  if (ev.deferCreate) rec.deferNextCreate = true;
                  if (ev.mode === "disposable-up") {
                    launchTask("up", async (handle) => {
                      const phone = await startDevice(platform, config, ctx, {
                        signal: handle.controller.signal,
                        onMachine: (m) => {
                          handle.boxId = m.id;
                          taskByMachine.set(m, handle);
                        },
                      });
                      interactivePhones.set(phone.machine.id, phone);
                    });
                  } else if (ev.mode === "disposable-verify") {
                    launchTask("verify", async (handle) => {
                      await verifyDevice(platform, config, ctx, {
                        steps: [{ action: "wait", ms: 1 }],
                        signal: handle.controller.signal,
                        onMachine: (m) => {
                          handle.boxId = m.id;
                          taskByMachine.set(m, handle);
                        },
                      });
                    });
                  } else {
                    launchTask("verify", async (handle) => {
                      await verifyDevice(platform, config, ctx, {
                        reusePhone: true,
                        steps: [{ action: "wait", ms: 1 }],
                        signal: handle.controller.signal,
                        onMachine: (m) => {
                          handle.boxId = m.id;
                          taskByMachine.set(m, handle);
                        },
                      });
                    });
                  }
                  await flushMicrotasks();
                  break;
                }
                case "bootOk": {
                  // Resolve a pending create first if any, else resolve a pending boot gate.
                  if (rec.pendingCreates.length > 0) {
                    const idx = ev.target % rec.pendingCreates.length;
                    const [pending] = rec.pendingCreates.splice(idx, 1);
                    pending?.gate.resolve();
                  } else {
                    const booting = tasks.filter((t) => !t.done && t.bootGate && !t.bootGate.settled);
                    if (booting.length > 0) {
                      booting[ev.target % booting.length]?.bootGate?.resolve();
                    }
                  }
                  await flushMicrotasks();
                  break;
                }
                case "bootFail": {
                  const booting = tasks.filter((t) => !t.done && t.bootGate && !t.bootGate.settled);
                  if (booting.length > 0) {
                    booting[ev.target % booting.length]?.bootGate?.reject(new Error("simulated boot failure"));
                  } else if (rec.pendingCreates.length > 0) {
                    const idx = ev.target % rec.pendingCreates.length;
                    const [pending] = rec.pendingCreates.splice(idx, 1);
                    pending?.gate.reject(new Error("simulated create failure"));
                  }
                  await flushMicrotasks();
                  break;
                }
                case "assign": {
                  if (ev.mode === "pooled") {
                    launchTask("verify", async (handle) => {
                      await verifyDevice(platform, config, ctx, {
                        reusePhone: true,
                        steps: [{ action: "wait", ms: 1 }],
                        signal: handle.controller.signal,
                      });
                    });
                  } else {
                    const pooled = listPooledPhones();
                    if (pooled.length > 0) {
                      const chosen = pooled[ev.target % pooled.length]!;
                      launchTask("verify", async (handle) => {
                        await verifyDevice(platform, config, ctx, {
                          phoneId: chosen.machineId,
                          steps: [{ action: "wait", ms: 1 }],
                          signal: handle.controller.signal,
                        });
                      });
                    }
                  }
                  await flushMicrotasks();
                  break;
                }
                case "finish": {
                  const working = tasks.filter((t) => !t.done && t.workGate && !t.workGate.settled);
                  if (working.length > 0) {
                    const chosen = working[ev.target % working.length]!;
                    chosen.workGate?.resolve({ ok: ev.ok, resetFail: ev.resetFail });
                  }
                  await flushMicrotasks();
                  break;
                }
                case "cancel": {
                  const active = tasks.filter((t) => !t.done);
                  if (active.length > 0) {
                    const chosen = active[ev.target % active.length]!;
                    chosen.controller.abort();
                  }
                  await flushMicrotasks();
                  break;
                }
                case "timeout": {
                  // Trigger idle/expired retirement sweep via clearPooledPhones (non-force).
                  await clearPooledPhones(config, ctx, { force: false });
                  await flushMicrotasks();
                  break;
                }
                case "destroy": {
                  const interactiveIds = [...interactivePhones.keys()];
                  if (interactiveIds.length > 0) {
                    const id = interactiveIds[ev.target % interactiveIds.length]!;
                    const phone = interactivePhones.get(id)!;
                    interactivePhones.delete(id);
                    await phone.machine.destroy();
                  } else {
                    await clearPooledPhones(config, ctx, { force: ev.force });
                  }
                  await flushMicrotasks();
                  break;
                }
              }
            }

            // Drain all remaining pending creates, boots, and work gates so every in-flight task settles.
            draining = true;
            for (const pending of rec.pendingCreates.splice(0)) {
              pending.gate.resolve();
            }
            for (const t of tasks) {
              t.bootGate?.resolve();
              t.workGate?.resolve({ ok: true, resetFail: false });
            }
            await Promise.allSettled(tasks.map((t) => t.promise));
            // Allow detached `raceResource` late-settlement cleanup callbacks to finish.
            await flushMicrotasks(10);

            // Final teardown of any remaining interactive phones and pooled phones.
            for (const [id, phone] of interactivePhones) {
              interactivePhones.delete(id);
              await phone.machine.destroy();
            }
            await clearPooledPhones(config, ctx, { force: true });

            // Assert all three core invariants:
            // 1. Every created box was destroyed exactly once (zero leaks, zero double-destroy).
            // 2. Once destroyed, no further provider calls happened for that box.
            rec.assertInvariants();
            // 3. A phone never held two tasks at the same time.
            expect(maxConcurrencyObserved).toBeLessThanOrEqual(1);
            // 4. Pool ledger is completely empty after final teardown.
            expect(listPooledPhones()).toEqual([]);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }),
        { numRuns: 150, seed: SEED },
      );
    } finally {
      if (prevLedger === undefined) delete process.env.AGENTHAUL_USAGE_LEDGER;
      else process.env.AGENTHAUL_USAGE_LEDGER = prevLedger;
    }
  });

  test("pool ledger state machine preserves zero leaks, zero double-destroy, mutual exclusion, and no post-destroy calls under arbitrary event sequences", async () => {
    type PoolEvent =
      | { type: "register" }
      | { type: "claimIdle" }
      | { type: "claimExplicit"; target: number }
      | { type: "release"; target: number; retire: boolean; incrementReuse: boolean; duplicate: boolean }
      | { type: "advanceTime"; ms: number }
      | { type: "claimIdleRetire"; target: number }
      | { type: "clear"; force: boolean; transientFail: boolean };

    const poolEventArb: fc.Arbitrary<PoolEvent> = fc.oneof(
      { weight: 3, arbitrary: fc.constant({ type: "register" as const }) },
      { weight: 3, arbitrary: fc.constant({ type: "claimIdle" as const }) },
      { weight: 2, arbitrary: fc.record({ type: fc.constant("claimExplicit" as const), target: fc.nat({ max: 10 }) }) },
      {
        weight: 4,
        arbitrary: fc.record({
          type: fc.constant("release" as const),
          target: fc.nat({ max: 10 }),
          retire: fc.boolean(),
          incrementReuse: fc.boolean(),
          duplicate: fc.boolean(),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          type: fc.constant("advanceTime" as const),
          ms: fc.constantFrom(60_000, 10 * 60_000, 30 * 60_000),
        }),
      },
      { weight: 2, arbitrary: fc.record({ type: fc.constant("claimIdleRetire" as const), target: fc.nat({ max: 10 }) }) },
      {
        weight: 2,
        arbitrary: fc.record({
          type: fc.constant("clear" as const),
          force: fc.boolean(),
          transientFail: fc.boolean(),
        }),
      },
    );

    await fc.assert(
      fc.asyncProperty(fc.array(poolEventArb, { minLength: 1, maxLength: 50 }), async (events) => {
        const dir = tempDir();
        const ledgerPath = join(dir, "pool.db");
        const rec = makeRecordingProvider();
        const root = join(dir, "repo");
        const ctx = makeCtx(root);
        const config: PhoneConfig = {
          machine: { provider: rec.provider, from: "snap-1", lifetimeMinutes: 20 },
          reuse: { maxLifetimeMinutes: 20, idleTimeoutMinutes: 5, maxReuses: 2 },
        };
        const criteria: PoolCriteria = {
          projectKey: projectIsolationKey(root),
          scope: "default",
          provider: rec.provider.name,
          avd: "pixel",
          snapshotSlug: "snap-1",
          expoSdk: "",
        };
        const bounds = reuseBounds(config);
        let nowMs = 1_700_000_000_000;
        const storeOpts = { ledgerPath, now: () => nowMs };

        // Model of currently held leases: boxId -> leaseId
        const activeLeases = new Map<string, string>();
        // Keep history of old leases to test duplicate release (finish twice).
        const historicalLeases: Array<{ boxId: string; leaseId: string }> = [];

        try {
          for (const ev of events) {
            switch (ev.type) {
              case "register": {
                const id = await rec.provider.create({
                  from: "snap-1",
                  lifetimeMinutes: bounds.lifetimeMinutes,
                  labels: {},
                });
                const reg = registerPooledPhone(id, criteria, bounds, { ...storeOpts, createdAt: nowMs });
                expect(activeLeases.has(id)).toBe(false);
                activeLeases.set(id, reg.leaseId);
                historicalLeases.push({ boxId: id, leaseId: reg.leaseId });
                break;
              }
              case "claimIdle": {
                const { claimed, retired } = claimPooledPhone(criteria, storeOpts);
                if (retired.length > 0) {
                  await destroyRetiredPhones(config, retired, storeOpts);
                }
                if (claimed) {
                  // Must never claim a box that already has an active lease.
                  expect(activeLeases.has(claimed.entry.machineId)).toBe(false);
                  activeLeases.set(claimed.entry.machineId, claimed.leaseId);
                  historicalLeases.push({ boxId: claimed.entry.machineId, leaseId: claimed.leaseId });
                }
                break;
              }
              case "claimExplicit": {
                const all = listPooledPhones({}, storeOpts);
                if (all.length === 0) break;
                const chosen = all[ev.target % all.length]!;
                try {
                  const claimed = claimExplicitPhone(chosen.machineId, criteria, storeOpts);
                  expect(activeLeases.has(claimed.entry.machineId)).toBe(false);
                  activeLeases.set(claimed.entry.machineId, claimed.leaseId);
                  historicalLeases.push({ boxId: claimed.entry.machineId, leaseId: claimed.leaseId });
                } catch {
                  // Expected when busy, retiring, or expired.
                }
                break;
              }
              case "release": {
                if (ev.duplicate && historicalLeases.length > 0) {
                  const old = historicalLeases[ev.target % historicalLeases.length]!;
                  const res = releasePooledPhone(old.boxId, old.leaseId, {
                    ...storeOpts,
                    retire: ev.retire,
                    incrementReuse: ev.incrementReuse,
                  });
                  if (activeLeases.get(old.boxId) === old.leaseId) {
                    activeLeases.delete(old.boxId);
                  }
                  if (res.shouldDestroy && res.entry) {
                    const entry: PooledPhone = {
                      ...res.entry,
                      ...(res.retiringOwnerId !== undefined ? { retiringOwnerId: res.retiringOwnerId } : {}),
                    };
                    await destroyRetiredPhones(config, [entry], storeOpts);
                  }
                } else if (activeLeases.size > 0) {
                  const keys = [...activeLeases.keys()];
                  const boxId = keys[ev.target % keys.length]!;
                  const leaseId = activeLeases.get(boxId)!;
                  activeLeases.delete(boxId);
                  const res = releasePooledPhone(boxId, leaseId, {
                    ...storeOpts,
                    retire: ev.retire,
                    incrementReuse: ev.incrementReuse,
                  });
                  if (res.shouldDestroy && res.entry) {
                    const entry: PooledPhone = {
                      ...res.entry,
                      ...(res.retiringOwnerId !== undefined ? { retiringOwnerId: res.retiringOwnerId } : {}),
                    };
                    await destroyRetiredPhones(config, [entry], storeOpts);
                  }
                }
                break;
              }
              case "advanceTime": {
                nowMs += ev.ms;
                break;
              }
              case "claimIdleRetire": {
                const all = listPooledPhones({}, storeOpts);
                if (all.length === 0) break;
                const chosen = all[ev.target % all.length]!;
                const claim = claimIdleForRetirement(chosen.machineId, { ...storeOpts, requireExisting: true });
                if (claim.claimed) {
                  expect(activeLeases.has(chosen.machineId)).toBe(false);
                  await destroyRetiredPhones(
                    config,
                    [
                      {
                        ...chosen,
                        retiring: true,
                        ...(claim.retiringOwnerId !== undefined ? { retiringOwnerId: claim.retiringOwnerId } : {}),
                      },
                    ],
                    storeOpts,
                  );
                }
                break;
              }
              case "clear": {
                if (ev.transientFail) {
                  const all = listPooledPhones({}, storeOpts);
                  if (all.length > 0) {
                    rec.transientDestroyFailures.add(all[0]!.machineId);
                  }
                }
                  const cleared = await clearPooledPhones(config, ctx, { ...storeOpts, force: ev.force });
                if (ev.force) {
                  // `force: true` revokes all active leases in this pool even if destroy transiently fails.
                  activeLeases.clear();
                } else {
                  // Non-force clear must never destroy a box with an active lease.
                  for (const id of cleared.destroyed) {
                    expect(activeLeases.has(id)).toBe(false);
                  }
                }
                break;
              }
            }
          }

          // Final teardown: clear any remaining boxes (retry once if a transient failure was queued).
          rec.transientDestroyFailures.clear();
          await clearPooledPhones(config, ctx, { ...storeOpts, force: true });

          // Assert all invariants:
          rec.assertInvariants();
          expect(listPooledPhones({}, storeOpts)).toEqual([]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 300, seed: SEED },
    );
  });
});
