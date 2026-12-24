import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SHARD_CONCURRENCY,
  MAX_SHARD_CONCURRENCY,
  discoverMaestroFlows,
  formatShardReport,
  localSink,
  normalizeConcurrency,
  phoneShard,
  shardWork,
  type AgenthaulConfig,
  type Ctx,
  type Machine,
  type PhoneConfig,
  type PhoneVerifyResult,
  type Provider,
} from "../src/index.js";

function makeTempProject(flows: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "agenthaul-shard-test-"));
  for (const [rel, content] of Object.entries(flows)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function fakeProvider(name = "modal"): Provider {
  return {
    name,
    maxExecMs: 60_000,
    async create() {
      throw new Error("create should not be called when runLeg is injected");
    },
    async lookup() {
      throw new Error("lookup not implemented in test stub");
    },
    async wake() {},
    async exec() {
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async write() {},
    async read() {
      return new Uint8Array();
    },
    async destroy() {},
  };
}

function makeConfig(providerName = "modal"): AgenthaulConfig {
  const phone: PhoneConfig = {
    machine: {
      provider: fakeProvider(providerName),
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
  test("discovers sorted top-level YAML flows and ignores subflows directory", () => {
    const root = makeTempProject({
      ".maestro/02-checkout.yaml": "appId: com.example\n",
      ".maestro/01-login.yml": "appId: com.example\n",
      ".maestro/README.md": "# docs\n",
      ".maestro/subflows/helper.yaml": "appId: com.example\n",
    });

    expect(discoverMaestroFlows(root)).toEqual([".maestro/01-login.yml", ".maestro/02-checkout.yaml"]);
  });

  test("supports single flow file and explicit flows list", () => {
    const root = makeTempProject({
      ".maestro/a.yaml": "appId: a\n",
      ".maestro/b.yaml": "appId: b\n",
    });

    expect(discoverMaestroFlows(root, ".maestro/b.yaml")).toEqual([".maestro/b.yaml"]);
    expect(discoverMaestroFlows(root, undefined, [".maestro/b.yaml", ".maestro/a.yaml"])).toEqual([
      ".maestro/b.yaml",
      ".maestro/a.yaml",
    ]);
  });

  test("throws on missing path or directory with no flows", () => {
    const root = makeTempProject({ ".maestro/notes.txt": "none\n" });
    expect(() => discoverMaestroFlows(root, ".maestro/missing.yaml")).toThrow(/not found/);
    expect(() => discoverMaestroFlows(root, ".maestro")).toThrow(/No Maestro flow YAML files/);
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
});

describe("phoneShard", () => {
  test("shards flows across parallel phones, passes snapshot, computes cost, and merges report", async () => {
    const root = makeTempProject({
      ".maestro/01-auth.yaml": "appId: com.app\n",
      ".maestro/02-feed.yaml": "appId: com.app\n",
      ".maestro/03-profile.yaml": "appId: com.app\n",
    });
    const publishDir = mkdtempSync(join(tmpdir(), "agenthaul-shard-pub-"));
    const sink = localSink({ dir: publishDir });

    const seenSnapshots: Array<string | false | undefined> = [];
    let active = 0;
    let peak = 0;

    const result = await phoneShard(makeConfig("modal"), makeCtx(root), {
      concurrency: 2,
      snapshot: "logged-in",
      sink: "default",
      sinks: { default: sink },
      title: "CI Mobile Suite",
      runLeg: async (flow, legConfig, _ctx, legOpts): Promise<PhoneVerifyResult> => {
        active += 1;
        peak = Math.max(peak, active);
        seenSnapshots.push(legConfig.quickBoot);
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
    expect(seenSnapshots).toEqual(["logged-in", "logged-in", "logged-in"]);
    expect(result.ok).toBe(true);
    expect(result.total).toBe(3);
    expect(result.passed).toBe(3);
    expect(result.failed).toBe(0);
    expect(result.cancelled).toBe(0);
    expect(result.snapshot).toBe("logged-in");
    expect(result.cost.provider).toBe("modal");
    expect(result.cost.totalBilledMinutes).toBeGreaterThan(0);
    expect(result.cost.estimatedUsd).toBeGreaterThanOrEqual(0);
    expect(result.published?.length).toBe(3);
    expect(result.reportMarkdown).toContain("### CI Mobile Suite (PASS)");
    expect(result.reportMarkdown).toContain("snapshot `logged-in`");
    expect(result.reportMarkdown).toContain(".maestro/01-auth.yaml");
    expect(result.reportMarkdown).toContain("vm--maestro-01-auth-yaml");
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
});
