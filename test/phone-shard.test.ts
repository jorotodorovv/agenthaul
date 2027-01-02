import { describe, expect, test } from "bun:test";
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SHARD_CONCURRENCY,
  MAX_SHARD_CONCURRENCY,
  createMcpServer,
  createNamedSnapshot,
  discoverMaestroFlows,
  formatShardReport,
  localSink,
  normalizeConcurrency,
  phoneShard,
  phoneUp,
  shardWork,
  withUsageLedger,
  type AgenthaulConfig,
  type Ctx,
  quarantineNamedSnapshot,
  resolveNamedSnapshot,
  type Machine,
  type PhoneConfig,
  type PhoneVerifyResult,
  type Provider,
  type Sink,
} from "../src/index.js";
import { openLedger } from "../src/core/usage.js";
import { main } from "../src/cli.js";
import { connectMcp, fakePhoneProvider, gitRepo } from "./helpers.js";

function makeTempProject(flows: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "agenthaul-shard-test-"));
  for (const [rel, content] of Object.entries(flows)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function snapshotProvider(name = "fake-phone") {
  let api = 35;
  let seq = 0;
  const createdFrom: Array<{ id: string; from?: string }> = [];
  const base = fakePhoneProvider({
    maestroShots: ["detail/first.png", "second.png"],
    onExec: (_, script) => script.includes("ro.product.model")
      ? { code: 0, stdout: `api=${api}\nmodel=Pixel\nlocale=en-US\n`, stderr: "", timedOut: false }
      : undefined,
  });
  const provider: Provider = {
    ...base.provider, name,
    images: {
      async get() { return undefined; },
      async save() {},
      async stage(_, label) { return { id: `snap-${++seq}`, label }; },
      async remove() {},
    },
    async create(input) {
      const id = await base.provider.create(input);
      createdFrom.push({ id, ...(input.from !== undefined ? { from: input.from } : {}) });
      return id;
    },
  };
  return { ...base, provider, createdFrom, setApi(level: number) { api = level; } };
}

function makeConfig(providerName = "modal"): AgenthaulConfig {
  const phone: PhoneConfig = {
    machine: {
      provider: { ...fakePhoneProvider().provider, name: providerName, async create() { throw new Error("Unexpected VM"); } },
    },
    maestro: { dir: ".maestro" },
  };
  return {
    phone,
    usage: {
      budgets: {
        [providerName]: {
          vcpus: 4,
          usdPerHour: 0.264, // ~$0.0044/min
        },
      },
    },
  };
}

function makeCtx(root: string): Ctx {
  return {
    root,
    env: () => undefined,
  };
}

function fakeMachine(id: string): Machine {
  return { id } as unknown as Machine;
}

describe("normalizeConcurrency", () => {
  test("defaults to DEFAULT_SHARD_CONCURRENCY and rejects invalid or unbounded values", () => {
    expect(normalizeConcurrency(undefined)).toBe(DEFAULT_SHARD_CONCURRENCY);
    expect(normalizeConcurrency(1)).toBe(1);
    expect(normalizeConcurrency(MAX_SHARD_CONCURRENCY)).toBe(MAX_SHARD_CONCURRENCY);
    expect(() => normalizeConcurrency(0)).toThrow(/Invalid concurrency/);
    expect(() => normalizeConcurrency(-2)).toThrow(/Invalid concurrency/);
    expect(() => normalizeConcurrency(1.5)).toThrow(/Invalid concurrency/);
    expect(() => normalizeConcurrency(MAX_SHARD_CONCURRENCY + 1)).toThrow(/exceeds maximum/);
  });
});

describe("discoverMaestroFlows", () => {
  test("discovers sorted top-level YAML flows, excludes workspace config.yaml, and ignores subflows directory", () => {
    const root = makeTempProject({
      ".maestro/config.yaml": "flows:\n  - '*'\n",
      ".maestro/config.yml": "flows:\n  - '*'\n",
      ".maestro/02-checkout.yaml": "appId: com.example\n",
      ".maestro/01-login.yml": "appId: com.example\n",
      ".maestro/README.md": "# docs\n",
      ".maestro/subflows/helper.yaml": "appId: com.example\n",
    });

    expect(discoverMaestroFlows(root)).toEqual([".maestro/01-login.yml", ".maestro/02-checkout.yaml"]);
  });

  test("supports single flow file and explicit flows list, and rejects an explicitly empty flows list", () => {
    const root = makeTempProject({
      ".maestro/a.yaml": "appId: a\n",
      ".maestro/b.yaml": "appId: b\n",
    });

    expect(discoverMaestroFlows(root, ".maestro/b.yaml")).toEqual([".maestro/b.yaml"]);
    expect(discoverMaestroFlows(root, undefined, [".maestro/b.yaml", ".maestro/a.yaml"])).toEqual([
      ".maestro/b.yaml",
      ".maestro/a.yaml",
    ]);
    expect(() => discoverMaestroFlows(root, undefined, [])).toThrow(/empty/i);
  });

  test("throws on missing path or directory with no flows", () => {
    const root = makeTempProject({ ".maestro/notes.txt": "none\n" });
    expect(() => discoverMaestroFlows(root, ".maestro/missing.yaml")).toThrow(/not found/);
    expect(() => discoverMaestroFlows(root, ".maestro")).toThrow(/No Maestro flow YAML files/);
  });

  test("CLI rejects explicitly empty --flows selection instead of running the whole suite", async () => {
    const root = gitRepo({
      ".maestro/a.yaml": "appId: a\n",
      "agenthaul.config.mjs": `export default { phone: { machine: { provider: { name: "fake", maxExecMs: 1000, create: async () => "x", lookup: async () => { throw new Error("x"); }, wake: async () => {}, exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), write: async () => {}, read: async () => new Uint8Array(), destroy: async () => {} } } } };\n`,
    });
    const prevCwd = process.cwd();
    process.chdir(root);
    try {
      await expect(main(["phone", "shard", "--flows", " , "])).rejects.toThrow(/Invalid --flows/);
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe("shardWork", () => {
  test("enforces concurrency cap and preserves input order", async () => {
    const items = ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8"];
    let active = 0;
    let peak = 0;

    const outcomes = await shardWork(
      items,
      async (item, { index }) => {
        active += 1;
        peak = Math.max(peak, active);
        // Reverse delays so later items finish faster than earlier ones.
        await new Promise((r) => setTimeout(r, (items.length - index) * 5));
        active -= 1;
        return `done:${item}`;
      },
      { concurrency: 3 },
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBe(3);
    expect(outcomes.map((o) => o.item)).toEqual(items);
    expect(outcomes.map((o) => o.value)).toEqual(items.map((i) => `done:${i}`));
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  test("isolates per-leg crashes and timeouts without killing sibling legs", async () => {
    const items = ["ok-1", "crash", "slow-timeout", "ok-2"];
    const outcomes = await shardWork(
      items,
      async (item, { signal }) => {
        if (item === "crash") throw new Error("boom on crash leg");
        if (item === "slow-timeout") {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 5000);
            signal.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            });
          });
        }
        await new Promise((r) => setTimeout(r, 10));
        return `passed:${item}`;
      },
      { concurrency: 4, legTimeoutMs: 40 },
    );

    expect(outcomes[0]?.ok).toBe(true);
    expect(outcomes[0]?.value).toBe("passed:ok-1");

    expect(outcomes[1]?.ok).toBe(false);
    expect(outcomes[1]?.error).toContain("boom on crash leg");
    expect(outcomes[1]?.timedOut).toBeUndefined();

    expect(outcomes[2]?.ok).toBe(false);
    expect(outcomes[2]?.timedOut).toBe(true);
    expect(outcomes[2]?.error).toContain("Timed out");

    expect(outcomes[3]?.ok).toBe(true);
    expect(outcomes[3]?.value).toBe("passed:ok-2");
  });

  test("rejects invalid legTimeoutMs values before arming timers", async () => {
    for (const invalid of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2_147_483_648]) {
      await expect(shardWork(["a"], async (x) => x, { concurrency: 1, legTimeoutMs: invalid })).rejects.toThrow(
        /Invalid legTimeoutMs/,
      );
    }
  });

  test("isolates throwing progress callbacks without aborting sibling legs", async () => {
    const finished: string[] = [];
    const outcomes = await shardWork(
      ["a", "b"],
      async (item) => {
        await new Promise((r) => setTimeout(r, 15));
        finished.push(item);
        return `ok:${item}`;
      },
      {
        concurrency: 2,
        onLegStart: (index) => {
          if (index === 1) throw new Error("callback boom");
        },
        onLegEnd: () => {
          throw new Error("end callback boom");
        },
      },
    );
    expect(finished.sort()).toEqual(["a", "b"]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  test("records timeout/cancellation when leg signal aborts before worker resolves", async () => {
    let cleanedUp = false;
    const outcomes = await shardWork(
      ["late-cleanup"],
      async (_item, { signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            setTimeout(() => {
              cleanedUp = true;
              resolve();
            }, 15);
          });
        });
        return "resolved-after-timeout";
      },
      { concurrency: 1, legTimeoutMs: 20 },
    );

    expect(cleanedUp).toBe(true);
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes[0]?.timedOut).toBe(true);
    expect(outcomes[0]?.error).toContain("Timed out");
  });
});

describe("phoneShard", () => {
  test("shards flows across parallel phones, pins snapshot for injected runners, computes cost, and merges report", async () => {
    const root = makeTempProject({
      ".maestro/01-auth.yaml": "appId: com.app\n",
      ".maestro/02-feed.yaml": "appId: com.app\n",
      ".maestro/03-profile.yaml": "appId: com.app\n",
    });
    const ledgerPath = join(root, "agenthaul.db");
    const publishDir = mkdtempSync(join(tmpdir(), "agenthaul-shard-pub-"));
    const sink = localSink({ dir: publishDir });

    // Seed a named snapshot for provider "modal" so injected runners also get pinned snapshot resolution.
    const { provider: modalSeedProvider } = snapshotProvider("modal");
    const seedPhoneConfig: PhoneConfig = { machine: { provider: modalSeedProvider, from: "base-img", lifetimeMinutes: 10 } };

    const seenSnapshots: Array<string | undefined> = [];
    let active = 0;
    let peak = 0;

    await withUsageLedger(ledgerPath, async () => {
      const ctx = makeCtx(root);
      const src = await phoneUp(seedPhoneConfig, ctx);
      await createNamedSnapshot(seedPhoneConfig, ctx, src.machine.id, "logged-in", { validate: false });
      await src.machine.destroy();

      const result = await phoneShard(makeConfig("modal"), ctx, {
        concurrency: 2,
        snapshot: "logged-in",
        sink: "default",
        sinks: { default: sink },
        title: "CI Mobile Suite",
        runLeg: async (flow, _legConfig, _ctx, legOpts): Promise<PhoneVerifyResult> => {
          active += 1;
          peak = Math.max(peak, active);
          seenSnapshots.push(legOpts.snapshot);
          const machineId = `vm-${flow.replace(/[^a-z0-9]/gi, "-")}`;
          legOpts.onMachine?.(fakeMachine(machineId));
          await new Promise((r) => setTimeout(r, 25));
          const shotPath = join(legOpts.out!, "screen.png");
          writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          active -= 1;
          return {
            ok: true,
            outDir: legOpts.out!,
            machineId,
            maestro: { code: 0, files: [shotPath] },
            shots: [{ path: shotPath, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), caption: "home" }],
          };
        },
      });

      expect(peak).toBeLessThanOrEqual(2);
      expect(seenSnapshots).toEqual(["logged-in@1", "logged-in@1", "logged-in@1"]);
      expect(result.ok).toBe(true);
      expect(result.total).toBe(3);
      expect(result.passed).toBe(3);
      expect(result.failed).toBe(0);
      expect(result.cancelled).toBe(0);
      expect(result.snapshot).toBe("logged-in@1");
      expect(result.cost.provider).toBe("modal");
      expect(result.cost.totalBilledMinutes).toBeGreaterThan(0);
      expect(result.cost.estimatedUsd).toBeGreaterThanOrEqual(0);
      expect(result.published?.length).toBe(3);
      expect(result.reportMarkdown).toContain("### CI Mobile Suite (PASS)");
      expect(result.reportMarkdown).toContain("snapshot `logged-in@1`");
      expect(result.reportMarkdown).toContain(".maestro/01-auth.yaml");
      expect(result.reportMarkdown).toContain("vm--maestro-01-auth-yaml");
    });
  });

  test("tears down every leased phone on suite cancellation and marks queued legs cancelled", async () => {
    const root = makeTempProject({
      ".maestro/01.yaml": "appId: com.app\n",
      ".maestro/02.yaml": "appId: com.app\n",
      ".maestro/03.yaml": "appId: com.app\n",
      ".maestro/04.yaml": "appId: com.app\n",
    });

    const controller = new AbortController();
    const leased = new Set<string>();
    const destroyed = new Set<string>();

    const result = await phoneShard(makeConfig("freestyle"), makeCtx(root), {
      concurrency: 2,
      signal: controller.signal,
      runLeg: async (flow, _legConfig, _ctx, legOpts): Promise<PhoneVerifyResult> => {
        const machineId = `box-${flow}`;
        leased.add(machineId);
        legOpts.onMachine?.(fakeMachine(machineId));
        try {
          if (leased.size === 2) {
            // Cancel once both concurrent phones are leased.
            setTimeout(() => controller.abort(new Error("user cancelled")), 10);
          }
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 5000);
            legOpts.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("leg aborted"));
            });
          });
          return { ok: true, outDir: legOpts.out!, machineId, shots: [] };
        } finally {
          // Simulate async VM teardown.
          await new Promise((r) => setTimeout(r, 15));
          destroyed.add(machineId);
        }
      },
    });

    // Zero leaked phones: every leased phone must be destroyed before phoneShard returns.
    expect(leased.size).toBe(2);
    expect([...destroyed].sort()).toEqual([...leased].sort());

    expect(result.ok).toBe(false);
    expect(result.cancelled).toBe(4);
    expect(result.passed).toBe(0);
    // In-flight legs retain their machineId in the report even after cancellation.
    expect(result.legs.filter((l) => l.machineId !== undefined).length).toBe(2);
  });

  test("formatShardReport renders failure, timeout, and cost summary cleanly", () => {
    const md = formatShardReport(
      {
        ok: false,
        total: 2,
        passed: 1,
        failed: 1,
        cancelled: 0,
        concurrency: 2,
        wallClockMs: 120_000,
        outDir: "/tmp/out",
        cost: {
          provider: "modal",
          totalBilledMinutes: 4.5,
          totalPhoneHours: 0.075,
          vcpuHours: 0.3,
          estimatedUsd: 0.0198,
          wallClockMs: 120_000,
        },
        legs: [
          {
            id: ".maestro/login.yaml",
            ok: true,
            durationMs: 60_000,
            provider: "modal",
            machineId: "vm-1",
            outDir: "/tmp/out/01",
            shots: [],
          },
          {
            id: ".maestro/checkout.yaml",
            ok: false,
            timedOut: true,
            durationMs: 120_000,
            provider: "modal",
            machineId: "vm-2",
            outDir: "/tmp/out/02",
            shots: [],
            error: "Timed out after 120000ms.",
          },
        ],
      },
      "Shard Summary",
    );

    expect(md).toContain("### Shard Summary (FAIL)");
    expect(md).toContain("**1/2** passed");
    expect(md).toContain("**1** failed");
    expect(md).toContain("billed **4.50m** (modal)");
    expect(md).toContain("est. **$0.0198**");
    expect(md).toContain("| `.maestro/checkout.yaml` | TIMEOUT | 2m 0s | `vm-2` |");
  });

  test("resolves and pins a named snapshot from the #63 snapshot library across all legs and fails fast when missing", async () => {
    const root = makeTempProject({
      ".maestro/01-home.yaml": "appId: com.app\n",
      ".maestro/02-settings.yaml": "appId: com.app\n",
    });
    const ledgerPath = join(root, "agenthaul.db");

    const { provider, createdFrom, destroyed: destroyedIds } = snapshotProvider();
    const phoneConfig: PhoneConfig = {
      machine: { provider, from: "base-img", lifetimeMinutes: 10 },
      maestro: { dir: ".maestro" },
    };
    const ctx = makeCtx(root);

    await withUsageLedger(ledgerPath, async () => {
      // Missing snapshot fails fast before creating any VMs.
      await expect(phoneShard(phoneConfig, ctx, { snapshot: "does-not-exist", concurrency: 2 })).rejects.toThrow(
        /not found/i,
      );
      expect(createdFrom.length).toBe(0);

      // Boot a phone and create a named snapshot "logged-in" (v1).
      const sourcePhone = await phoneUp(phoneConfig, ctx);
      const snap = await createNamedSnapshot(phoneConfig, ctx, sourcePhone.machine.id, "logged-in", { validate: false });
      await sourcePhone.machine.destroy();

      const beforeShardCreates = createdFrom.length;
      const beforeShardDestroys = destroyedIds.length;

      const result = await phoneShard(phoneConfig, ctx, {
        snapshot: "logged-in",
        concurrency: 2,
      });

      expect(result.ok).toBe(true);
      expect(result.passed).toBe(2);
      expect(result.snapshot).toBe("logged-in@1");
      expect(result.reportMarkdown).toContain("snapshot `logged-in@1`");

      const shardCreates = createdFrom.slice(beforeShardCreates);
      const shardDestroys = destroyedIds.slice(beforeShardDestroys);
      expect(shardCreates.length).toBe(2);
      expect(shardCreates.every((c) => c.from === snap.snapshot.snapshotId)).toBe(true);
      expect(shardDestroys.sort()).toEqual(shardCreates.map((c) => c.id).sort());
    });
  });

  test("drains pending acquisition and late disposal before starting the next flow or returning", async () => {
    const root = makeTempProject({
      ".maestro/01-slow-create.yaml": "appId: com.app\n",
      ".maestro/02-second.yaml": "appId: com.app\n",
    });
    const ledgerPath = join(root, "agenthaul.db");
    const base = fakePhoneProvider();
    const events: string[] = [];
    let createCount = 0;

    const provider: Provider = {
      ...base.provider,
      async create(input) {
        const idx = ++createCount;
        events.push(`create-start:${idx}`);
        if (idx === 1) {
          // Exceed legTimeoutMs so raceResource aborts while create is still pending.
          await new Promise((r) => setTimeout(r, 120));
        }
        const id = await base.provider.create(input);
        events.push(`create-done:${idx}:${id}`);
        return id;
      },
      async destroy(id) {
        events.push(`destroy-start:${id}`);
        // Only the timed-out acquisition needs delayed disposal. Keep the healthy leg's full budget.
        if (id === "phone-vm-1") await new Promise((r) => setTimeout(r, 25));
        await base.provider.destroy(id);
        events.push(`destroy-done:${id}`);
      },
    };

    const phoneConfig: PhoneConfig = {
      machine: { provider, from: "base-img", lifetimeMinutes: 10 },
      maestro: { dir: ".maestro" },
    };

    await withUsageLedger(ledgerPath, async () => {
      const result = await phoneShard(phoneConfig, makeCtx(root), {
        concurrency: 1,
        legTimeoutMs: 65,
      });

      expect(result.legs[0]?.ok).toBe(false);
      expect(result.legs[0]?.timedOut).toBe(true);
      expect(result.legs[1]?.ok).toBe(true);

      // Leg 1's late-created phone MUST be completely destroyed before leg 2 even starts creating a phone.
      const firstDestroyDone = events.findIndex((e) => e.startsWith("destroy-done:phone-vm-1"));
      const secondCreateStart = events.indexOf("create-start:2");
      expect(firstDestroyDone).toBeGreaterThan(-1);
      expect(secondCreateStart).toBeGreaterThan(firstDestroyDone);
    });
  });

  test("preserves verification results on publish failure, interrupts hanging upload on timeout, and reports failed leg progress accurately", async () => {
    const root = makeTempProject({
      ".maestro/01-fail-upload.yaml": "appId: com.app\n",
      ".maestro/02-hang-upload.yaml": "appId: com.app\n",
    });
    const progressMessages: string[] = [];
    let putCalls = 0;
    const flakySink: Sink = {
      name: "flaky",
      async put(key) {
        putCalls += 1;
        if (key.includes("01-fail-upload")) {
          throw new Error("S3 503 unavailable");
        }
        // Hang forever on leg 2 upload; legTimeoutMs must interrupt it.
        return await new Promise<{ url: string }>(() => {});
      },
    };

    const result = await phoneShard(makeConfig("modal"), makeCtx(root), {
      concurrency: 2,
      legTimeoutMs: 80,
      sink: "default",
      sinks: { default: flakySink },
      onProgress: (msg) => progressMessages.push(msg),
      runLeg: async (flow, _legConfig, _ctx, legOpts): Promise<PhoneVerifyResult> => {
        const machineId = `vm-${flow.includes("01") ? "1" : "2"}`;
        legOpts.onMachine?.(fakeMachine(machineId));
        const shotPath = join(legOpts.out!, "shot.png");
        writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        if (flow.includes("01")) {
          return {
            ok: false,
            outDir: legOpts.out!,
            machineId,
            maestro: { code: 1, files: [shotPath] },
            shots: [{ path: shotPath, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
            error: "Maestro exited with code 1.",
          };
        }
        return {
          ok: true,
          outDir: legOpts.out!,
          machineId,
          maestro: { code: 0, files: [shotPath] },
          shots: [{ path: shotPath, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
        };
      },
    });

    expect(putCalls).toBe(2);
    // Leg 1 preserved verification metadata + Maestro error alongside publishError.
    expect(result.legs[0]?.ok).toBe(false);
    expect(result.legs[0]?.shots.length).toBe(1);
    expect(result.legs[0]?.maestro?.code).toBe(1);
    expect(result.legs[0]?.error).toContain("Maestro exited with code 1.");
    expect(result.legs[0]?.publishError).toContain("S3 503 unavailable");
    // Leg 2 timed out during upload without hanging the suite, while preserving shots.
    expect(result.legs[1]?.ok).toBe(false);
    expect(result.legs[1]?.timedOut).toBe(true);
    expect(result.legs[1]?.shots.length).toBe(1);
    // Progress message for leg 1 reported (fail), NOT (pass).
    expect(progressMessages.some((m) => m.includes("Finished flow 1/2 (fail)"))).toBe(true);
    expect(progressMessages.some((m) => m.includes("Finished flow 1/2 (pass)"))).toBe(false);
  });

  test("bills 0 minutes when acquisition fails without a phone, and excludes upload wait from ledger-based billing", async () => {
    const root = makeTempProject({
      ".maestro/01-fail-acquire.yaml": "appId: com.app\n",
    });
    const ledgerPath = join(root, "agenthaul.db");

    // Case 1: acquisition fails before any phone exists -> 0 billed minutes.
    const failingResult = await phoneShard(makeConfig("modal"), makeCtx(root), {
      concurrency: 1,
      runLeg: async () => {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("provider quota exceeded");
      },
    });
    expect(failingResult.ok).toBe(false);
    expect(failingResult.cost.totalBilledMinutes).toBe(0);
    expect(failingResult.cost.totalPhoneHours).toBe(0);

    // Case 2: real Machine session with slow upload after destroy -> billed duration comes from ledger, not upload wait.
    const base = fakePhoneProvider();
    const slowSink: Sink = {
      name: "slow",
      async put() {
        await new Promise((r) => setTimeout(r, 150));
        return { url: "https://example.test/shot.png" };
      },
    };
    const phoneConfig: PhoneConfig = {
      machine: { provider: base.provider, from: "base-img", lifetimeMinutes: 10 },
      maestro: { dir: ".maestro" },
    };
    await withUsageLedger(ledgerPath, async () => {
      const res = await phoneShard(
        { phone: phoneConfig, sinks: { default: slowSink }, usage: { ledgerPath } },
        makeCtx(root),
        { concurrency: 1, sink: "default" },
      );
      expect(res.ok).toBe(true);
      // Ledger duration is phone boot+maestro+destroy (~few ms on fake provider), far smaller than the 150ms upload wait.
      expect(res.cost.totalBilledMinutes * 60_000).toBeLessThan(150);
    });
  });

  test("MCP agenthaul_phone_shard enforces shared maxPhones slots against interactive sessions and concurrent shards", async () => {
    const root = makeTempProject({
      ".maestro/01.yaml": "appId: com.app\n",
      ".maestro/02.yaml": "appId: com.app\n",
    });
    const base = fakePhoneProvider();
    let activeCreates = 0;
    let peakCreates = 0;
    const provider: Provider = {
      ...base.provider,
      async create(input) {
        activeCreates += 1;
        peakCreates = Math.max(peakCreates, activeCreates);
        await new Promise((r) => setTimeout(r, 30));
        return base.provider.create(input);
      },
      async destroy(id) {
        activeCreates -= 1;
        return base.provider.destroy(id);
      },
    };
    const server = createMcpServer(
      { phone: { machine: { provider, from: "base-img", lifetimeMinutes: 10 }, maestro: { dir: ".maestro" } } },
      makeCtx(root),
      { handleSignals: false, maxPhones: 1 },
    );
    const client = await connectMcp(server);
    try {
      // Open an interactive phone occupying the single maxPhones slot.
      const upRes = await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } });
      const upPayload = JSON.parse((upRes.content as Array<{ text: string }>)[0]!.text) as { ok: boolean; id: string };
      expect(upPayload.ok).toBe(true);

      // While that slot is occupied, agenthaul_phone_shard must be rejected instead of exceeding maxPhones.
      const blockedRes = await client.callTool({
        name: "agenthaul_phone_shard",
        arguments: { concurrency: 2 },
      });
      expect(blockedRes.isError).toBe(true);
      expect((blockedRes.content as Array<{ text: string }>)[0]!.text).toContain("Phone limit reached");

      // Release the interactive phone; now two simultaneous shard calls compete for the single slot.
      await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "down", id: upPayload.id } });
      const [first, second] = await Promise.all([
        client.callTool({ name: "agenthaul_phone_shard", arguments: { concurrency: 2 } }),
        client.callTool({ name: "agenthaul_phone_shard", arguments: { concurrency: 2 } }),
      ]);
      const errors = [first.isError === true, second.isError === true];
      expect(errors.filter(Boolean).length).toBe(1);
      expect(peakCreates).toBe(1);

      // After both settle, the slot is released so a subsequent shard succeeds.
      const afterRes = await client.callTool({ name: "agenthaul_phone_shard", arguments: { concurrency: 1 } });
      expect(afterRes.isError).not.toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("records phone_timings rows and bootOutcome milestones for sharded legs", async () => {
    const root = makeTempProject({
      ".maestro/01-first.yaml": "appId: com.app\n",
      ".maestro/02-second.yaml": "appId: com.app\n",
    });
    const ledgerPath = join(root, "agenthaul.db");
    let waitCalls = 0;
    const base = fakePhoneProvider({
      onExec: (id, script) => {
        if (id === "phone-vm-1" && script.includes("snapshot.pb")) {
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (id === "phone-vm-1" && script.includes("sys.boot_completed") && ++waitCalls === 1) {
          return {
            code: 1,
            stdout: "agenthaul-boot start 100.00\nagenthaul-boot adb 101.50\nagenthaul-boot android 105.00\nagenthaul-boot end 150.00\n",
            stderr: "Not booted and online after 50s.\n",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    const phoneConfig: PhoneConfig = {
      machine: { provider: base.provider, from: "base-img", lifetimeMinutes: 10 },
      quickBootMinThroughputMBps: false,
      maestro: { dir: ".maestro" },
    };

    await withUsageLedger(ledgerPath, async () => {
      const result = await phoneShard(phoneConfig, makeCtx(root), { concurrency: 2 });
      expect(result.ok).toBe(true);
      expect(result.legs).toHaveLength(2);
      const runIds = result.legs.map((l) => l.runId);
      expect(runIds.every((id): id is string => typeof id === "string" && id.length > 0)).toBe(true);
      expect(new Set(runIds).size).toBe(2);

      const db = openLedger(ledgerPath);
      const rows = db
        .all<{ trace: string; record: string }>("SELECT trace, record FROM phone_timings ORDER BY at, rowid")
        .map((r) => JSON.parse(r.record) as {
          runId: string;
          stage: string;
          status: string;
          reason?: string;
          adbMs?: number;
          androidMs?: number;
          networkMs?: number;
        });
      for (const runId of runIds) {
        const legRows = rows.filter((r) => r.runId === runId);
        expect(legRows.some((r) => r.stage === "verify" && r.status === "ok")).toBe(true);
      }
      expect(rows.some((r) => r.stage === "cold boot" && r.status === "ok")).toBe(true);
      expect(rows.some((r) => r.stage === "Quick Boot" && r.status === "ok")).toBe(true);
      expect(
        rows.find((r) => r.stage === "Quick Boot" && r.status === "failed"),
      ).toMatchObject({
        reason: "network timeout",
        adbMs: 1500,
        androidMs: 3500,
        networkMs: 45000,
      });
    });
  });

  test("retries pre-test VM boot and transient create failures once on a fresh VM, capped at 1 retry", async () => {
    const root = makeTempProject({
      ".maestro/01-flaky-boot.yaml": "appId: com.app\n",
    });
    const ledgerPath = join(root, "agenthaul.db");

    // 1. Cold boot fails on VM 1 -> VM 1 destroyed, retried once on VM 2, succeeds.
    const bootFake = fakePhoneProvider({
      onExec: (id, script) => {
        if (id === "phone-vm-1" && script.includes("sys.boot_completed")) {
          return {
            code: 1,
            stdout: "agenthaul-boot start 10.00\nagenthaul-boot adb 11.00\nagenthaul-boot android 45.00\nagenthaul-boot end 90.00\n",
            stderr: "Not booted and online after 80s.\n",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    const bootConfig: PhoneConfig = {
      machine: { provider: bootFake.provider, from: "base-img", lifetimeMinutes: 10 },
      quickBoot: false,
      maestro: { dir: ".maestro" },
    };
    await withUsageLedger(ledgerPath, async () => {
      const res = await phoneShard(bootConfig, makeCtx(root), { concurrency: 1 });
      expect(res.ok).toBe(true);
      expect(res.legs[0]?.machineId).toBe("phone-vm-2");
      expect(bootFake.created).toEqual(["phone-vm-1", "phone-vm-2"]);
      expect(bootFake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);

      const db = openLedger(ledgerPath);
      const rows = db
        .all<{ record: string }>("SELECT record FROM phone_timings ORDER BY at, rowid")
        .map((r) => JSON.parse(r.record) as { runId: string; stage: string; status: string; reason?: string });
      expect(rows.some((r) => r.stage === "cold boot" && r.status === "failed" && r.reason === "network timeout")).toBe(true);
      expect(rows.some((r) => r.runId === res.legs[0]?.runId && r.stage === "verify" && r.status === "ok")).toBe(true);
    });

    // 2. Transient VM create failure once -> retries once on fresh VM and passes.
    const createFake = fakePhoneProvider();
    let createCalls = 0;
    const origCreate = createFake.provider.create.bind(createFake.provider);
    const createProvider: Provider = {
      ...createFake.provider,
      async create(input) {
        createCalls += 1;
        if (createCalls === 1) throw new Error("transient provider outage");
        return origCreate(input);
      },
    };
    await withUsageLedger(join(root, "create-retry.db"), async () => {
      const res = await phoneShard(
        { machine: { provider: createProvider, from: "base-img", lifetimeMinutes: 10 }, quickBoot: false, maestro: { dir: ".maestro" } },
        makeCtx(root),
        { concurrency: 1 },
      );
      expect(res.ok).toBe(true);
      expect(createCalls).toBe(2);
      expect(createFake.destroyed).toEqual(["phone-vm-1"]);
    });

    // 3. Repeated boot failures stop after 1 retry (2 VMs total), while sibling leg still passes.
    const twoFlowsRoot = makeTempProject({
      ".maestro/01-always-bad.yaml": "appId: com.app\n",
      ".maestro/02-good.yaml": "appId: com.app\n",
    });
    const alwaysBadFake = fakePhoneProvider({
      onExec: (id, script) => {
        if ((id === "phone-vm-1" || id === "phone-vm-2") && script.includes("sys.boot_completed")) {
          return {
            code: 1,
            stdout: "agenthaul-boot start 1.00\nagenthaul-boot end 46.00\n",
            stderr: "Not booted and online after 45s.\n",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    await withUsageLedger(join(twoFlowsRoot, "capped.db"), async () => {
      const res = await phoneShard(
        { machine: { provider: alwaysBadFake.provider, from: "base-img", lifetimeMinutes: 10 }, quickBoot: false, maestro: { dir: ".maestro" } },
        makeCtx(twoFlowsRoot),
        { concurrency: 1 },
      );
      expect(res.ok).toBe(false);
      expect(res.passed).toBe(1);
      expect(res.failed).toBe(1);
      expect(res.legs[0]?.ok).toBe(false);
      expect(res.legs[0]?.error).toContain("ADB timeout");
      expect(res.legs[1]?.ok).toBe(true);
      expect(alwaysBadFake.created).toEqual(["phone-vm-1", "phone-vm-2", "phone-vm-3"]);
      expect(alwaysBadFake.destroyed).toEqual(["phone-vm-1", "phone-vm-2", "phone-vm-3"]);
    });
  });

  test("does not retry prepare, Maestro, or logcat failures", async () => {
    const root = makeTempProject({
      ".maestro/01-test.yaml": "appId: com.app\n",
    });

    // 1. prepare throws -> 1 VM only, prepare called once.
    const prepFake = fakePhoneProvider();
    let prepCalls = 0;
    await withUsageLedger(join(root, "prep.db"), async () => {
      const res = await phoneShard(
        {
          machine: { provider: prepFake.provider, from: "base-img", lifetimeMinutes: 10 },
          quickBoot: false,
          maestro: { dir: ".maestro" },
          prepare: () => {
            prepCalls += 1;
            throw new Error("prepare boom");
          },
        },
        makeCtx(root),
        { concurrency: 1 },
      );
      expect(res.ok).toBe(false);
      expect(prepCalls).toBe(1);
      expect(prepFake.created).toEqual(["phone-vm-1"]);
      expect(prepFake.destroyed).toEqual(["phone-vm-1"]);
      expect(res.legs[0]?.error).toContain("prepare boom");
    });

    // 2. Maestro exits non-zero -> 1 VM only.
    const maestroFake = fakePhoneProvider({ maestroExitCode: 1 });
    await withUsageLedger(join(root, "maestro.db"), async () => {
      const res = await phoneShard(
        { machine: { provider: maestroFake.provider, from: "base-img", lifetimeMinutes: 10 }, quickBoot: false, maestro: { dir: ".maestro" } },
        makeCtx(root),
        { concurrency: 1 },
      );
      expect(res.ok).toBe(false);
      expect(maestroFake.created).toEqual(["phone-vm-1"]);
      expect(maestroFake.destroyed).toEqual(["phone-vm-1"]);
      expect(res.legs[0]?.error).toContain("Maestro exited with code 1");
    });

    // 3. Logcat matches failOn -> 1 VM only.
    const logcatFake = fakePhoneProvider({ maestroExitCode: 0, logcat: "ReactNativeJS: FATAL crash\n" });
    await withUsageLedger(join(root, "logcat.db"), async () => {
      const res = await phoneShard(
        { machine: { provider: logcatFake.provider, from: "base-img", lifetimeMinutes: 10 }, quickBoot: false, maestro: { dir: ".maestro" } },
        makeCtx(root),
        { concurrency: 1, failOn: ["FATAL crash"] },
      );
      expect(res.ok).toBe(false);
      expect(logcatFake.created).toEqual(["phone-vm-1"]);
      expect(logcatFake.destroyed).toEqual(["phone-vm-1"]);
      expect(res.legs[0]?.error).toContain("logcat line(s) matching failOn");
    });
  });
});

describe("device matrix", () => {
  const screens = [{ width: 720, height: 1280, density: 320 }, { width: 1080, height: 2160, density: 420 }];
  const locales = ["en-US", "bg-BG"];

  test("pins one compatible version per API, applies axes before preparation, and merges one smoke flow", async () => {
    const root = makeTempProject({ ".maestro/b.yaml": "", ".maestro/a.yaml": "" });
    const ctx = makeCtx(root);
    const fake = snapshotProvider();
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "base" },
      matrix: { apiLevels: [31, 35], screens, locales, fontScales: [1.15], snapshot: "baseline" },
    };
    await withUsageLedger(join(root, "usage.db"), async () => {
      for (const level of [31, 35, 31]) {
        fake.setApi(level);
        const seed = await phoneUp({ ...config, avd: `device-${level}` }, ctx);
        await createNamedSnapshot({ ...config, avd: `device-${level}` }, ctx, seed, "baseline", { validate: false });
        await seed.machine.destroy();
      }
      quarantineNamedSnapshot(resolveNamedSnapshot(config, ctx, "baseline@3"), "test");
      await expect(phoneShard(config, ctx, { matrix: true, snapshot: "baseline@1" })).rejects.toThrow(/API 35/);
      expect(fake.created).toHaveLength(3);
      fake.scripts.length = 0;
      let prepared = 0;
      config.prepare = () => { prepared++; };
      const result = await phoneShard(config, ctx, { matrix: true, concurrency: 2 });
      expect(result.passed).toBe(8);
      expect(result.legs.map((l) => l.profile)).toEqual([31, 35].flatMap((apiLevel) =>
        screens.flatMap((screen) => locales.map((locale) => ({ apiLevel, screen, locale, fontScale: 1.15 })))));
      expect(result.legs.every((leg) => leg.flow === ".maestro/a.yaml")).toBe(true);
      expect(new Set(result.legs.map((leg) => leg.id)).size).toBe(8);
      expect(new Set(result.legs.map((leg) => leg.outDir)).size).toBe(8);
      expect(fake.createdFrom.slice(3).map((vm) => vm.from).sort()).toEqual([...Array(4).fill("snap-1"), ...Array(4).fill("snap-2")]);
      expect(result.legs.map((leg) => leg.snapshot)).toEqual([...Array(4).fill("baseline@1"), ...Array(4).fill("baseline@2")]);
      expect(prepared).toBe(8);
      expect(fake.scripts.filter((s) => s.includes("wm size 720x1280") && s.includes("wm density 320"))).toHaveLength(4);
      expect(fake.scripts.filter((s) => s.includes("setprop persist.sys.locale bg-BG") && s.includes("font_scale 1.15"))).toHaveLength(4);
      expect(fake.scripts.filter((s) => s.includes("-avd device-31"))).toHaveLength(4);
      expect(fake.destroyed.sort()).toEqual(fake.created.sort());
      expect(readFileSync(join(result.outDir, "matrix.md"), "utf8")).toBe(result.reportMarkdown);
      const row = result.reportMarkdown.split("\n").find((line) => line.startsWith("| .maestro/a.yaml / detail/first.png"));
      expect(row?.match(/!\[/g)).toHaveLength(8);
      expect(row).toContain("08-a/detail/first.png");
    });
  });

  test("full cross accepts opaque capture IDs, keeps failed columns and aligns published screens by path", async () => {
    const ctx = makeCtx(makeTempProject({}));
    const fake = fakePhoneProvider();
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "base" },
      prepare() { throw new Error("should be skipped"); },
      matrix: {
        full: true, flows: ["one", "two"], fontScales: [1, 1.5],
        async capture(device, { flow, profile, outDir }) {
          if (flow === "two" && profile.fontScale === 1) throw new Error("capture failed");
          const names = profile.fontScale === 1 ? ["a", "b"] : ["b"];
          for (const name of names) await device.shot(join(outDir, name + ".png"));
          return names.map((name) => name + ".png");
        },
      },
    };
    const result = await phoneShard(config, ctx, {
      matrix: true, skipPrepare: true, sink: "default", sinks: { default: localSink({ dir: join(ctx.root, "published") }) },
    });
    expect(result.total).toBe(4);
    expect(result.passed).toBe(3);
    expect(result.legs[2]).toMatchObject({ flow: "two", profile: { fontScale: 1 }, error: expect.stringContaining("capture failed") });
    expect(result.reportMarkdown).toMatch(/\| one \/ a.png \| .*01-one.* \| — \|/);
    expect(result.reportMarkdown).toMatch(/\| one \/ b.png \| .*01-one.* \| .*02-one.* \|/);
    expect(result.reportMarkdown).toMatch(/\| two \/ b.png \| — \| .*04-two.* \|/);
    expect(fake.scripts.filter((s) => s.includes("settings put system font_scale"))).toHaveLength(4);
    expect(fake.scripts.some((s) => s.includes("maestro test"))).toBe(false);
    expect(fake.destroyed.sort()).toEqual(fake.created.sort());
    await expect(phoneShard(config, ctx, { matrix: true, flow: "unknown" })).rejects.toThrow(/capture IDs/);
  });

  test("aligns timestamped Maestro artifacts and rejects a changed grid on durable resume", async () => {
    const ctx = makeCtx(makeTempProject({ ".maestro/a.yaml": "" }));
    const config = { ...makeConfig().phone!, matrix: { locales } };
    let calls = 0;
    const run = () => phoneShard(config, ctx, {
      matrix: true, runId: "matrix", out: join(ctx.root, "shots"),
      async runLeg(_, _config, _ctx, { out }) {
        const path = join(out!, `2027-01-02_11090${calls++}`, "a", "takeScreenshot", "one.png");
        return { ok: true, outDir: out!, maestro: { code: 0, files: [path] }, shots: [{ path, bytes: new Uint8Array() }] };
      },
    });
    await withUsageLedger(join(ctx.root, "usage.db"), async () => {
      await run();
      const resumed = await run();
      expect(calls).toBe(2);
      expect(resumed.reportMarkdown).toMatch(/one.png \| .*110900.* \| .*110901/);
      config.matrix.locales = ["en-US"];
      await expect(run()).rejects.toThrow(/item mismatch/);
    });
  });

  test("rejects bad axes and incompatible baselines before leasing a phone", async () => {
    const ctx = makeCtx(makeTempProject({ ".maestro/a.yaml": "" }));
    const fake = fakePhoneProvider();
    const machine = { provider: fake.provider, from: "base" };
    for (const matrix of [
      {}, { screens: [] }, { locales: ["en-US; exit"] }, { fontScales: [0] }, { apiLevels: [31, 35] },
      { locales: ["en-US", "en-us"] }, { screens: [{ width: -1, height: 1, density: 300 }] },
    ]) {
      await expect(phoneShard({ machine, matrix }, ctx, { matrix: true })).rejects.toThrow();
    }
    expect(fake.created).toHaveLength(0);
  });

  test("MCP reserves slots for profiles of a single flow and isolates profile setup failures", async () => {
    const ctx = makeCtx(makeTempProject({ ".maestro/a.yaml": "" }));
    const fake = fakePhoneProvider({
      onExec: (_, script) => script.includes("settings put system font_scale 1.5")
        ? { code: 1, stdout: "", stderr: "profile rejected", timedOut: false } : undefined,
    });
    const phone = { machine: { provider: fake.provider, from: "base" }, matrix: { fontScales: [1, 1.5, 2] } };
    const server = createMcpServer({ phone }, ctx, { handleSignals: false, maxPhones: 2 });
    const client = await connectMcp(server);
    try {
      const result = await client.callTool({ name: "agenthaul_phone_shard", arguments: { matrix: true } });
      expect(result.isError).toBe(true);
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      expect(payload).toMatchObject({ total: 3, passed: 2, concurrency: 2 });
      expect(payload.legs[1].error).toContain("profile rejected");
      expect(fake.destroyed.sort()).toEqual(fake.created.sort());
    } finally {
      await client.close();
      await server.close();
    }
  });
});
