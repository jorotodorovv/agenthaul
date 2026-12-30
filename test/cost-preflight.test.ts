import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, parseArgs } from "../src/cli.js";
import { makeCtx, validateConfig, type CheckConfig } from "../src/config.js";
import { Database } from "../src/core/database.js";
import { acquire, attach } from "../src/core/machine.js";
import { ProviderError, type Provider } from "../src/core/provider.js";
import {
  CostApprovalRequiredError,
  DEFAULT_ESTIMATED_MINUTES,
  estimateCost,
  formatUsageReport,
  openLedger,
  preflightCost,
  readUsageLedger,
  recordUsageSession,
  summarizeUsage,
  withUsagePolicy,
  type UsageConfig,
} from "../src/core/usage.js";
import { phoneVerify } from "../src/phone/index.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { fakePhoneProvider, gitRepo, localProvider, tempDir } from "./helpers.js";

function captureCli(argv: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origCwd = process.cwd();
  let stdout = "";
  let stderr = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  if (cwd) process.chdir(cwd);
  return main(argv)
    .then((code) => ({ code, stdout, stderr }))
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      if (cwd) process.chdir(origCwd);
    });
}

function countingProvider(home: string, name: string): {
  provider: Provider;
  counts: { create: number; lookup: number; destroy: number };
} {
  const base = localProvider(home);
  const counts = { create: 0, lookup: 0, destroy: 0 };
  const provider: Provider = {
    ...base,
    name,
    async create(input) {
      counts.create += 1;
      return base.create(input);
    },
    async lookup(ref) {
      counts.lookup += 1;
      return base.lookup(ref);
    },
    async destroy(id) {
      counts.destroy += 1;
      return base.destroy(id);
    },
  };
  return { provider, counts };
}

describe("cost preflight estimation", () => {
  test("falls back to built-in defaults and provider rates without creating a missing ledger file", () => {
    const missingLedger = join(tempDir(), "does-not-exist.db");
    const est = estimateCost({
      provider: "modal",
      purpose: "check",
      ledgerPath: missingLedger,
    });
    expect(existsSync(missingLedger)).toBe(false);
    expect(est).toMatchObject({
      provider: "modal",
      purpose: "check",
      estimatedMinutes: DEFAULT_ESTIMATED_MINUTES.check,
      usdPerHour: 0.063,
      source: "default",
      sampleCount: 0,
      requiresApproval: false,
      approved: true,
    });
    expect(est.estimatedCostUsd).toBeCloseTo((5 / 60) * 0.063, 6);
  });

  test("prefers historical ledger averages over configured and built-in defaults, excluding reaped and other purposes", () => {
    const ledgerPath = join(tempDir(), "agenthaul.db");
    const baseTime = Date.parse("2026-12-10T10:00:00.000Z");

    // Matching sessions for (modal, check): 4m and 8m -> average 6m
    recordUsageSession({
      provider: "modal",
      machineId: "vm-1",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(baseTime),
      endedAt: new Date(baseTime + 4 * 60_000),
      ledgerPath,
    });
    recordUsageSession({
      provider: "modal",
      machineId: "vm-2",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(baseTime + 10 * 60_000),
      endedAt: new Date(baseTime + 18 * 60_000),
      ledgerPath,
    });
    // Reaped 60m session must not skew normal averages.
    recordUsageSession({
      provider: "modal",
      machineId: "vm-reaped",
      purpose: "check",
      mode: "ephemeral",
      outcome: "reaped",
      startedAt: new Date(baseTime + 20 * 60_000),
      endedAt: new Date(baseTime + 80 * 60_000),
      ledgerPath,
    });
    // Different purpose must not pollute `check` average.
    recordUsageSession({
      provider: "modal",
      machineId: "vm-run",
      purpose: "run",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(baseTime + 90 * 60_000),
      endedAt: new Date(baseTime + 120 * 60_000),
      ledgerPath,
    });

    const fromHistory = estimateCost({
      provider: "modal",
      purpose: "check",
      ledgerPath,
      config: {
        defaultEstimatedMinutes: { check: 15, phone: 12 },
        budgets: { modal: { usdPerHour: 1.2 } },
      },
    });
    expect(fromHistory).toMatchObject({
      source: "history",
      sampleCount: 2,
      estimatedMinutes: 6,
      usdPerHour: 1.2,
      estimatedCostUsd: 0.12,
    });

    // No history for `phone` -> uses configured defaultEstimatedMinutes.phone
    const fromConfig = estimateCost({
      provider: "modal",
      purpose: "phone",
      ledgerPath,
      config: {
        defaultEstimatedMinutes: { phone: 12 },
        budgets: { modal: { usdPerHour: 1.5 } },
      },
    });
    expect(fromConfig).toMatchObject({
      source: "config",
      sampleCount: 0,
      estimatedMinutes: 12,
      usdPerHour: 1.5,
      estimatedCostUsd: 0.3,
    });
  });

  test("evaluates approval threshold strictly above confirmAboveUsd and respects approved flag", () => {
    const config: UsageConfig = {
      confirmAboveUsd: 0.1,
      defaultEstimatedMinutes: { check: 10 },
      budgets: { custom: { usdPerHour: 0.6 } }, // 10m @ $0.60/h = $0.10 (exact match)
    };
    // Exact equality should not block.
    expect(() => preflightCost({ provider: "custom", purpose: "check", config, silent: true })).not.toThrow();

    // Slightly above threshold blocks.
    const aboveConfig: UsageConfig = {
      ...config,
      defaultEstimatedMinutes: { check: 15 }, // 15m @ $0.60/h = $0.15 > $0.10
    };
    let caught: unknown;
    try {
      preflightCost({ provider: "custom", purpose: "check", config: aboveConfig, silent: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CostApprovalRequiredError);
    expect((caught as Error).message).toContain("--yes");
    expect((caught as Error).message).toContain("--approve-cost");
    expect((caught as CostApprovalRequiredError).estimate).toMatchObject({
      estimatedMinutes: 15,
      estimatedCostUsd: 0.15,
      confirmAboveUsd: 0.1,
      requiresApproval: true,
      approved: false,
    });

    // Explicit approval allows proceeding.
    const ok = preflightCost({ provider: "custom", purpose: "check", config: aboveConfig, approved: true, silent: true });
    expect(ok).toMatchObject({ requiresApproval: true, approved: true, estimatedCostUsd: 0.15 });
  });

  test("validates usage.confirmAboveUsd and usage.defaultEstimatedMinutes in config schema", () => {
    expect(() =>
      validateConfig({
        usage: {
          confirmAboveUsd: 0.25,
          defaultEstimatedMinutes: { check: 4, run: 8, phone: 6 },
        },
      }),
    ).not.toThrow();
    expect(() => validateConfig({ usage: { confirmAboveUsd: 0 } })).not.toThrow();
    expect(() => validateConfig({ usage: { confirmAboveUsd: -0.01 } })).toThrow(/confirmAboveUsd/);
    expect(() => validateConfig({ usage: { defaultEstimatedMinutes: { check: 0 } } })).toThrow(/defaultEstimatedMinutes/);
    expect(() => validateConfig({ usage: { defaultEstimatedMinutes: { check: -2 } } })).toThrow(/defaultEstimatedMinutes/);
  });
});

describe("approval threshold blocking before lease and bypass with flag", () => {
  test("runCheck blocks before leasing when estimated cost exceeds confirmAboveUsd, and bypasses with approveCost", async () => {
    const root = gitRepo({ "index.ts": "export const x = 1;\n" });
    const ledgerPath = join(tempDir(), "agenthaul.db");
    const { provider, counts } = countingProvider(tempDir(), "modal");
    const checkConfig: CheckConfig = {
      machine: { provider, lifetimeMinutes: 30 },
      steps: { test: "echo ok" },
    };
    const policy: UsageConfig = {
      ledgerPath,
      confirmAboveUsd: 0.05,
      defaultEstimatedMinutes: { check: 10 },
      budgets: { modal: { usdPerHour: 0.6 } }, // $0.10 > $0.05
    };

    await withUsagePolicy(policy, async () => {
      await expect(runCheck(checkConfig, makeCtx(root), [], { logsDir: tempDir() })).rejects.toThrow(
        CostApprovalRequiredError,
      );
      expect(counts.create).toBe(0);
      expect(counts.lookup).toBe(0);
      expect(existsSync(ledgerPath)).toBe(false);

      const res = await runCheck(checkConfig, makeCtx(root), [], {
        logsDir: tempDir(),
        approveCost: true,
      });
      expect(res.ok).toBe(true);
      expect(res.preflight).toMatchObject({
        provider: "modal",
        purpose: "check",
        estimatedMinutes: 10,
        estimatedCostUsd: 0.1,
        requiresApproval: true,
        approved: true,
      });
      expect(counts.create).toBe(1);
      expect(counts.destroy).toBe(1);
    });

    const db = openLedger(ledgerPath);
    const rows = db.all<{ provider: string; estimated_minutes: number | null; estimated_cost_usd: number | null }>(
      "SELECT provider, estimated_minutes, estimated_cost_usd FROM usage",
    );
    expect(rows).toEqual([{ provider: "modal", estimated_minutes: 10, estimated_cost_usd: 0.1 }]);
  });

  test("runRemote blocks before leasing and persists estimate-vs-actual on approved run", async () => {
    const root = gitRepo({ "hello.txt": "hi\n" });
    const ledgerPath = join(tempDir(), "agenthaul.db");
    const { provider, counts } = countingProvider(tempDir(), "modal");
    const policy: UsageConfig = {
      ledgerPath,
      confirmAboveUsd: 0.05,
      defaultEstimatedMinutes: { run: 12 },
      budgets: { modal: { usdPerHour: 0.6 } }, // $0.12 > $0.05
    };

    await withUsagePolicy(policy, async () => {
      await expect(
        runRemote({ provider }, makeCtx(root), { command: "echo run-ok", onLine: () => {} }),
      ).rejects.toThrow(CostApprovalRequiredError);
      expect(counts.create).toBe(0);

      const code = await runRemote({ provider }, makeCtx(root), {
        command: "echo run-ok",
        approveCost: true,
        onLine: () => {},
      });
      expect(code).toBe(0);
      expect(counts.create).toBe(1);
      expect(counts.destroy).toBe(1);
    });

    const db = openLedger(ledgerPath);
    const rows = db.all<{ estimated_minutes: number | null; estimated_cost_usd: number | null }>(
      "SELECT estimated_minutes, estimated_cost_usd FROM usage",
    );
    expect(rows).toEqual([{ estimated_minutes: 12, estimated_cost_usd: 0.12 }]);
  });

  test("phoneVerify blocks before booting VM when estimated cost exceeds confirmAboveUsd, and bypasses with approveCost", async () => {
    const root = gitRepo({ "app.json": "{}" });
    const ledgerPath = join(tempDir(), "agenthaul.db");
    const fake = fakePhoneProvider();
    const pricedProvider: Provider = { ...fake.provider, name: "priced-phone" };
    const policy: UsageConfig = {
      ledgerPath,
      confirmAboveUsd: 0.05,
      defaultEstimatedMinutes: { phone: 10 },
      budgets: { "priced-phone": { usdPerHour: 0.6 } }, // $0.10 > $0.05
    };

    await withUsagePolicy(policy, async () => {
      await expect(
        phoneVerify(
          {
            phone: { machine: { provider: pricedProvider, from: "snap-1", lifetimeMinutes: 30 } },
            usage: policy,
          },
          makeCtx(root),
          { steps: [{ action: "ui" }] },
        ),
      ).rejects.toThrow(CostApprovalRequiredError);
      expect(fake.created).toEqual([]);

      const result = await phoneVerify(
        {
          phone: { machine: { provider: pricedProvider, from: "snap-1", lifetimeMinutes: 30 } },
          usage: policy,
        },
        makeCtx(root),
        { steps: [{ action: "ui" }], approveCost: true },
      );
      expect(result.ok).toBe(true);
      expect(result.preflight).toMatchObject({
        provider: "priced-phone",
        purpose: "phone",
        estimatedMinutes: 10,
        estimatedCostUsd: 0.1,
        requiresApproval: true,
        approved: true,
      });
      expect(fake.created).toEqual(["phone-vm-1"]);
      expect(fake.destroyed).toEqual(["phone-vm-1"]);
    });

    const db = openLedger(ledgerPath);
    const rows = db.all<{ provider: string; estimated_minutes: number | null; estimated_cost_usd: number | null }>(
      "SELECT provider, estimated_minutes, estimated_cost_usd FROM usage",
    );
    expect(rows).toEqual([{ provider: "priced-phone", estimated_minutes: 10, estimated_cost_usd: 0.1 }]);
  });

  test("fallback to a pricier provider re-evaluates preflight and blocks before leasing fallback VM", async () => {
    const root = gitRepo({ "a.txt": "1\n" });
    const ledgerPath = join(tempDir(), "agenthaul.db");
    const primary: Provider = {
      ...localProvider(tempDir()),
      name: "free-box",
      async create() {
        throw new ProviderError("No capacity", "unavailable", "free-box");
      },
    };
    const fallback = countingProvider(tempDir(), "modal");
    const policy: UsageConfig = {
      ledgerPath,
      confirmAboveUsd: 0.05,
      defaultEstimatedMinutes: { run: 10 },
      budgets: { modal: { usdPerHour: 0.6 } }, // fallback $0.10 > $0.05
    };

    await withUsagePolicy(policy, async () => {
      await expect(
        runRemote([{ provider: primary }, { provider: fallback.provider }], makeCtx(root), {
          command: "echo hi",
          onLine: () => {},
        }),
      ).rejects.toThrow(CostApprovalRequiredError);
      expect(fallback.counts.create).toBe(0);

      const code = await runRemote([{ provider: primary }, { provider: fallback.provider }], makeCtx(root), {
        command: "echo hi",
        approveCost: true,
        onLine: () => {},
      });
      expect(code).toBe(0);
      expect(fallback.counts.create).toBe(1);
    });

    const db = openLedger(ledgerPath);
    const rows = db.all<{ provider: string; estimated_minutes: number | null; estimated_cost_usd: number | null }>(
      "SELECT provider, estimated_minutes, estimated_cost_usd FROM usage",
    );
    expect(rows).toEqual([{ provider: "modal", estimated_minutes: 10, estimated_cost_usd: 0.1 }]);
  });

  test("CLI accepts --yes and --approve-cost on check, run, and phone verify and enforces preflight before lease", async () => {
    expect(parseArgs(["check", "--yes"]).flags.get("yes")).toEqual(["true"]);
    expect(parseArgs(["check", "--approve-cost"]).flags.get("approve-cost")).toEqual(["true"]);
    expect(parseArgs(["run", "--yes", "--", "true"]).flags.get("yes")).toEqual(["true"]);
    expect(parseArgs(["run", "--approve-cost", "--", "true"]).flags.get("approve-cost")).toEqual(["true"]);
    expect(parseArgs(["phone", "verify", "--yes"]).flags.get("yes")).toEqual(["true"]);
    expect(parseArgs(["phone", "verify", "--approve-cost"]).flags.get("approve-cost")).toEqual(["true"]);

    const ledgerPath = join(tempDir(), "cli-preflight.db");
    const markerFile = join(tempDir(), "created.txt");
    const home = tempDir();
    const repo = gitRepo({
      "agenthaul.config.mjs": `
        import { appendFileSync } from "node:fs";
        import { localProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
        const base = localProvider(${JSON.stringify(home)});
        const provider = {
          ...base,
          name: "modal",
          async create(input) {
            appendFileSync(${JSON.stringify(markerFile)}, "created\\n");
            return base.create(input);
          },
        };
        export default {
          usage: {
            ledgerPath: ${JSON.stringify(ledgerPath)},
            confirmAboveUsd: 0.05,
            defaultEstimatedMinutes: { check: 10, run: 10 },
            budgets: { modal: { usdPerHour: 0.6 } },
          },
          check: { machine: { provider }, steps: { ok: "echo check-ok" } },
          run: { machine: { provider } },
        };
      `,
    });

    await expect(captureCli(["check"], repo)).rejects.toThrow(CostApprovalRequiredError);
    await expect(captureCli(["run", "--", "echo", "run-ok"], repo)).rejects.toThrow(CostApprovalRequiredError);
    expect(existsSync(markerFile)).toBe(false);

    const checkOk = await captureCli(["check", "--yes"], repo);
    expect(checkOk.code).toBe(0);
    expect(checkOk.stderr).toContain("Preflight (check on modal):");
    expect(checkOk.stderr).toContain("approved");

    const runOk = await captureCli(["run", "--approve-cost", "--", "echo", "run-ok"], repo);
    expect(runOk.code).toBe(0);
    expect(runOk.stdout).toContain("run-ok");
    expect(runOk.stderr).toContain("Preflight (run on modal):");

    const usageJson = await captureCli(["usage", "--ledger", ledgerPath, "--all", "--json"], repo);
    expect(usageJson.code).toBe(0);
    const parsed = JSON.parse(usageJson.stdout) as {
      preflight?: { sessions: number; estimatedMinutes: number; estimatedCostUsd?: number };
    };
    expect(parsed.preflight).toMatchObject({
      sessions: 2,
      estimatedMinutes: 20,
      estimatedCostUsd: 0.2,
    });
  });
});

describe("SQLite schema migration and estimate-vs-actual persistence", () => {
  test("v4 -> v5 migration adds estimated_minutes and estimated_cost_usd columns without losing existing rows", () => {
    const dbPath = join(tempDir(), "v4-migrate.db");
    const initial = new Database(dbPath);
    const legacyRecord = {
      version: 1,
      sessionId: "v4-row",
      provider: "modal",
      machineId: "vm-old",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-01T10:00:00.000Z",
      endedAt: "2026-12-01T10:05:00.000Z",
      durationMs: 5 * 60_000,
      units: { machineMinutes: 5, phoneHours: 0, estimatedUsd: 0.00525 },
    };
    initial.run("INSERT INTO usage(record) VALUES(?)", JSON.stringify(legacyRecord));
    initial.exec(`
      CREATE TABLE usage_v4 (
        record TEXT NOT NULL UNIQUE,
        session TEXT GENERATED ALWAYS AS (json_extract(record,'$.sessionId')),
        provider TEXT GENERATED ALWAYS AS (json_extract(record,'$.provider')),
        started INTEGER GENERATED ALWAYS AS (unixepoch(json_extract(record,'$.startedAt'))),
        ended INTEGER GENERATED ALWAYS AS (unixepoch(json_extract(record,'$.endedAt')))
      );
      INSERT INTO usage_v4(record) SELECT record FROM usage;
      DROP TABLE usage;
      ALTER TABLE usage_v4 RENAME TO usage;
      CREATE INDEX usage_provider ON usage(provider,ended);
      CREATE INDEX usage_ended ON usage(ended);
      CREATE INDEX usage_session ON usage(session);
      PRAGMA user_version=4;
    `);

    const db = openLedger(dbPath);
    expect(db.get("PRAGMA user_version")).toEqual({ user_version: 5 });
    const cols = db.all<{ name: string }>("PRAGMA table_xinfo(usage)").map((c) => c.name);
    expect(cols).toContain("estimated_minutes");
    expect(cols).toContain("estimated_cost_usd");

    recordUsageSession({
      sessionId: "v5-row",
      provider: "modal",
      machineId: "vm-new",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-02T10:00:00.000Z",
      endedAt: "2026-12-02T10:08:00.000Z",
      estimatedMinutes: 5,
      estimatedCostUsd: 0.05,
      ledgerPath: dbPath,
    });

    const queried = db.all<{
      session: string;
      estimated_minutes: number | null;
      estimated_cost_usd: number | null;
    }>("SELECT session, estimated_minutes, estimated_cost_usd FROM usage ORDER BY rowid");
    expect(queried).toEqual([
      { session: "v4-row", estimated_minutes: null, estimated_cost_usd: null },
      { session: "v5-row", estimated_minutes: 5, estimated_cost_usd: 0.05 },
    ]);
  });

  test("preserves preflight estimates across cross-process attach -> destroy and reports estimate vs actual in usage summary", async () => {
    const ledgerPath = join(tempDir(), "cross-process.db");
    const home = tempDir();
    const { provider } = countingProvider(home, "modal");
    let clockMs = Date.parse("2026-12-10T12:00:00.000Z");
    const now = () => new Date(clockMs);

    await withUsagePolicy({ ledgerPath, budgets: { modal: { usdPerHour: 0.6 } } }, async () => {
      const m = await acquire({ provider, lifetimeMinutes: 30 }, "phone", {
        ledgerPath,
        now,
        preflight: { provider: "modal", estimatedMinutes: 8, estimatedCostUsd: 0.08 },
      });
      await m.close();

      clockMs += 10 * 60_000;
      const attached = await attach(provider, m.id, { purpose: "phone", ledgerPath, now });
      await attached.destroy();
    });

    const { records } = readUsageLedger(ledgerPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "modal",
      purpose: "phone",
      durationMs: 10 * 60_000,
      estimatedMinutes: 8,
      estimatedCostUsd: 0.08,
      units: { machineMinutes: 10, estimatedUsd: 0.1 },
    });

    const summary = summarizeUsage({
      ledgerPath,
      month: "2026-12",
      config: { budgets: { modal: { usdPerHour: 0.6 } } },
    });
    expect(summary.preflight).toEqual({
      sessions: 1,
      estimatedMinutes: 8,
      actualMinutes: 10,
      deltaMinutes: 2,
      estimatedCostUsd: 0.08,
      actualCostUsd: 0.1,
      deltaCostUsd: 0.02,
    });
    expect(summary.providers[0]?.preflight).toEqual(summary.preflight);

    const report = formatUsageReport(summary);
    expect(report).toContain("Preflight estimate vs actual (1 session):");
    expect(report).toContain("est 8.0m / act 10.0m (+2.0m)");
    expect(report).toContain("est $0.0800 / act $0.1000 (+$0.0200)");
  });

  test("subsequent preflight uses historical average persisted by earlier completed run", async () => {
    const ledgerPath = join(tempDir(), "feedback.db");
    const home = tempDir();
    const { provider } = countingProvider(home, "modal");
    let clockMs = Date.parse("2026-12-10T14:00:00.000Z");
    const now = () => new Date(clockMs);

    const first = await acquire({ provider, persistent: { name: "local" } }, "check", {
      ledgerPath,
      now,
      preflight: { provider: "modal", estimatedMinutes: 5, estimatedCostUsd: 0.05 },
    });
    clockMs += 3 * 60_000; // Actual duration: 3m
    await first.close();

    const nextEstimate = estimateCost({
      provider: "modal",
      purpose: "check",
      ledgerPath,
      config: { budgets: { modal: { usdPerHour: 0.6 } } },
    });
    expect(nextEstimate).toMatchObject({
      source: "history",
      sampleCount: 1,
      estimatedMinutes: 3,
      estimatedCostUsd: 0.03,
    });
  });

  test("CLI agenthaul usage prints estimate vs actual section when preflight records exist", async () => {
    const dir = tempDir();
    const ledgerPath = join(dir, "usage.db");
    writeFileSync(join(dir, ".keep"), "");
    recordUsageSession({
      provider: "modal",
      machineId: "vm-1",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-05T10:00:00.000Z",
      endedAt: "2026-12-05T10:04:00.000Z",
      estimatedMinutes: 6,
      estimatedCostUsd: 0.0063,
      ledgerPath,
    });

    const textRes = await captureCli(["usage", "--ledger", ledgerPath, "--month", "2026-12"], dir);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Preflight estimate vs actual (1 session):");
    expect(textRes.stdout).toContain("est 6.0m / act 4.0m (-2.0m)");
  });
});
