import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../src/cli.js";
import { makeCtx, validateConfig, type CheckConfig } from "../src/config.js";
import { acquire, attach } from "../src/core/machine.js";
import { ProviderError, type ListedMachine, type Provider } from "../src/core/provider.js";
import { reap, reapSpecs } from "../src/core/reaper.js";
import {
  collapseSessions,
  DEFAULT_PROVIDER_BUDGETS,
  estimateUnits,
  formatUsageReport,
  formatUsageTable,
  listActiveSessions,
  listReapableSessions,
  markActiveSessionNeedsReap,
  parseMonth,
  readUsageLedger,
  recordUsageSession,
  registerActiveSession,
  resolveLedgerPath,
  summarizeUsage,
  withUsageLedger,
  type UsageRecord,
} from "../src/core/usage.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { gitRepo, localProvider, tempDir } from "./helpers.js";

function makeFakeProvider(options: {
  name?: string;
  machines?: ListedMachine[];
  failDestroy?: boolean;
} = {}) {
  const name = options.name ?? "freestyle";
  let seq = 0;
  const listed = [...(options.machines ?? [])];
  const destroyed: string[] = [];

  const provider: Provider = {
    name,
    maxExecMs: 60_000,
    async create(input) {
      seq += 1;
      const id = `vm-${seq}`;
      listed.push({
        id,
        state: "running",
        labels: { ...input.labels },
        ...(input.labels.agenthaul_created_at ? { createdAt: input.labels.agenthaul_created_at } : {}),
        ...(input.labels.agenthaul_expires_at ? { expiresAt: input.labels.agenthaul_expires_at } : {}),
      });
      return id;
    },
    async lookup({ id, name: lookupName }) {
      const target = id ?? lookupName ?? "";
      if (!target) throw new ProviderError("Missing ref", "not_found", name);
      return { id: target, state: "running" };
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
      if (options.failDestroy) throw new Error("transient destroy failure");
      destroyed.push(id);
      const idx = listed.findIndex((m) => m.id === id);
      if (idx >= 0) listed.splice(idx, 1);
    },
    async list() {
      return [...listed];
    },
  };
  return { provider, destroyed, listed };
}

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

describe("usage ledger recording & lifecycle", () => {
  test("records ephemeral acquire -> destroy and is idempotent across subsequent close/destroy", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const { provider } = makeFakeProvider({ name: "freestyle" });
    let clockMs = Date.parse("2026-12-10T10:00:00.000Z");
    const now = () => new Date(clockMs);

    const machine = await acquire({ provider, lifetimeMinutes: 60 }, "phone", { ledgerPath, now });
    clockMs += 15 * 60_000;
    await machine.destroy();
    // Subsequent close() and destroy() must not double-record.
    await machine.close();
    await machine.destroy();

    const { records, skippedLines } = readUsageLedger(ledgerPath);
    expect(skippedLines).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      version: 1,
      provider: "freestyle",
      machineId: "vm-1",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-10T10:00:00.000Z",
      endedAt: "2026-12-10T10:15:00.000Z",
      durationMs: 15 * 60_000,
      units: {
        machineMinutes: 15,
        phoneHours: 0.25,
        vcpuHours: 1,
      },
    });
  });

  test("records persistent acquire -> close sessions independently", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const { provider } = makeFakeProvider({ name: "instabox" });
    let clockMs = Date.parse("2026-12-10T11:00:00.000Z");
    const now = () => new Date(clockMs);

    const m1 = await acquire({ provider, persistent: { name: "ci-box" } }, "check", { ledgerPath, now });
    clockMs += 3 * 60_000;
    await m1.close();
    await m1.close();

    clockMs += 60_000;
    const m2 = await acquire({ provider, persistent: { name: "ci-box" } }, "run", { ledgerPath, now });
    clockMs += 2 * 60_000;
    await m2.close();

    const { records } = readUsageLedger(ledgerPath);
    expect(records).toHaveLength(2);
    expect(records[0]!.sessionId).not.toBe(records[1]!.sessionId);
    expect(records.map((r) => [r.mode, r.outcome, r.purpose, r.durationMs])).toEqual([
      ["persistent", "closed", "check", 180_000],
      ["persistent", "closed", "run", 120_000],
    ]);
  });

  test("tracks cross-process phone up -> phone shot -> phone down as a single ledger row with no duplicate closed entry", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const { provider } = makeFakeProvider({ name: "freestyle" });
    let clockMs = Date.parse("2026-12-10T12:00:00.000Z");
    const now = () => new Date(clockMs);

    // Process 1: `phone up` acquires an ephemeral VM and calls close() so it keeps running.
    const up = await acquire({ provider, lifetimeMinutes: 60 }, "phone", { ledgerPath, now });
    clockMs += 30_000;
    await up.close();

    // No premature `closed` row should be written while the ephemeral VM is still running.
    expect(readUsageLedger(ledgerPath).records).toHaveLength(0);
    expect(listActiveSessions(ledgerPath)).toHaveLength(1);

    // Process 2: `phone shot` attaches and closes without destroying — must not write any row.
    clockMs += 5 * 60_000;
    const attached = await attach(provider, up.id, { purpose: "phone", ledgerPath, now });
    clockMs += 5_000;
    await attached.close();
    expect(readUsageLedger(ledgerPath).records).toHaveLength(0);

    // Process 3: `phone down` attaches, destroys, and then finally calls close().
    clockMs += 10 * 60_000;
    const down = await attach(provider, up.id, { purpose: "phone", ledgerPath, now });
    await down.destroy();
    await down.close();

    const { records } = readUsageLedger(ledgerPath);
    // Raw ledger has exactly ONE terminal `destroyed` row covering the full VM lifetime.
    expect(records).toHaveLength(1);
    expect(listActiveSessions(ledgerPath)).toHaveLength(0);
    expect(records[0]).toMatchObject({
      provider: "freestyle",
      machineId: up.id,
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-10T12:00:00.000Z",
      durationMs: 15 * 60_000 + 35_000,
    });
  });

  test("collapseSessions still deduplicates legacy closed + destroyed entries for the same sessionId", () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    recordUsageSession({
      sessionId: "legacy-1",
      provider: "freestyle",
      machineId: "vm-legacy",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "closed",
      startedAt: "2026-12-10T12:00:00.000Z",
      endedAt: "2026-12-10T12:01:00.000Z",
      ledgerPath,
    });
    recordUsageSession({
      sessionId: "legacy-1",
      provider: "freestyle",
      machineId: "vm-legacy",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-10T12:00:00.000Z",
      endedAt: "2026-12-10T12:15:00.000Z",
      ledgerPath,
    });
    const collapsed = collapseSessions(readUsageLedger(ledgerPath).records);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).toMatchObject({
      sessionId: "legacy-1",
      outcome: "destroyed",
      durationMs: 15 * 60_000,
    });
  });

  test("reap logs full observed lifetime for crashed/abandoned runs and skips dryRun", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const createdAt = "2026-12-10T08:00:00.000Z";
    const expiresAt = "2026-12-10T09:00:00.000Z";
    const reapTime = new Date("2026-12-10T09:30:00.000Z");

    const { provider } = makeFakeProvider({
      name: "freestyle",
      machines: [
        // Simulates a VM whose process crashed on another machine (no local active marker).
        {
          id: "vm-crashed",
          state: "running",
          labels: { agenthaul: "phone", agenthaul_created_at: createdAt, agenthaul_expires_at: expiresAt },
          createdAt,
          expiresAt,
        },
      ],
    });

    // Dry run must not record anything.
    const dry = await reapSpecs([{ provider }], { dryRun: true, now: reapTime, ledgerPath });
    expect(dry.machines).toHaveLength(1);
    expect(readUsageLedger(ledgerPath).records).toEqual([]);

    // Real reap deletes the expired VM and logs 90m observed lifetime.
    const res = await reapSpecs([{ provider }], { now: reapTime, ledgerPath });
    expect(res.deleted.map((m) => m.id)).toEqual(["vm-crashed"]);

    const { records } = readUsageLedger(ledgerPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "freestyle",
      machineId: "vm-crashed",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "reaped",
      startedAt: createdAt,
      endedAt: reapTime.toISOString(),
      durationMs: 90 * 60_000,
      units: {
        machineMinutes: 90,
        phoneHours: 1.5,
        vcpuHours: 6,
      },
    });
  });

  test("reap supersedes interim closed session from phone up without double counting", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    let clockMs = Date.parse("2026-12-10T10:00:00.000Z");
    const now = () => new Date(clockMs);
    const { provider } = makeFakeProvider({ name: "freestyle" });

    // User boots a phone via `phone up` (acquire + close) and forgets to call `phone down`.
    const phone = await acquire({ provider, lifetimeMinutes: 60 }, "phone", { ledgerPath, now });
    clockMs += 45_000;
    await phone.close();

    // 70 minutes later, reaper cleans up the expired phone.
    const reapNow = new Date(Date.parse("2026-12-10T10:00:00.000Z") + 70 * 60_000);
    const res = await reap({ phone: { machine: { provider, lifetimeMinutes: 60 } }, usage: { ledgerPath } }, { now: reapNow });
    expect(res.deleted.map((m) => m.id)).toEqual([phone.id]);

    const summary = summarizeUsage({ ledgerPath, month: "2026-12" });
    expect(readUsageLedger(ledgerPath).records).toHaveLength(1);
    expect(summary.totalSessions).toBe(1);
    expect(summary.providers[0]).toMatchObject({
      provider: "freestyle",
      sessions: 1,
      reapedSessions: 1,
      machineMinutes: 70,
    });
  });

  test("reap prunes stale session markers when provider confirms VM is gone, backfills capped usage, and respects dryRun/errors", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const startedAt = "2026-12-10T10:00:00.000Z";
    const expiresAt = "2026-12-10T11:00:00.000Z";

    // Marker 1: VM expired and was auto-deleted by provider TTL (no ledger record yet).
    registerActiveSession({
      sessionId: "sess-expired-gone",
      provider: "freestyle",
      machineId: "vm-gone-1",
      purpose: "phone",
      mode: "ephemeral",
      startedAt,
      lifetimeMinutes: 60,
      expiresAt,
      ledgerPath,
    });
    // Marker 2: VM already has a terminal destroyed record in usage.jsonl, only the marker file lingered.
    registerActiveSession({
      sessionId: "sess-already-logged",
      provider: "freestyle",
      machineId: "vm-gone-2",
      purpose: "phone",
      mode: "ephemeral",
      startedAt,
      lifetimeMinutes: 60,
      expiresAt,
      ledgerPath,
    });
    recordUsageSession({
      sessionId: "sess-already-logged",
      provider: "freestyle",
      machineId: "vm-gone-2",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt,
      endedAt: "2026-12-10T10:12:00.000Z",
      ledgerPath,
    });
    // Marker 3: Still live on provider — must NOT be pruned.
    registerActiveSession({
      sessionId: "sess-still-live",
      provider: "freestyle",
      machineId: "vm-live",
      purpose: "phone",
      mode: "ephemeral",
      startedAt: "2026-12-12T09:50:00.000Z",
      lifetimeMinutes: 60,
      expiresAt: "2026-12-12T10:50:00.000Z",
      ledgerPath,
    });
    // Marker 4: Different provider not included in this reap — must NOT be pruned.
    registerActiveSession({
      sessionId: "sess-other-provider",
      provider: "modal",
      machineId: "sb-other",
      purpose: "check",
      mode: "ephemeral",
      startedAt,
      ledgerPath,
    });

    const { provider } = makeFakeProvider({
      name: "freestyle",
      machines: [
        {
          id: "vm-live",
          state: "running",
          labels: { agenthaul: "phone" },
          createdAt: "2026-12-12T09:50:00.000Z",
          expiresAt: "2026-12-12T10:50:00.000Z",
        },
      ],
    });

    const reapNow = new Date("2026-12-12T10:00:00.000Z"); // 2 days later!

    // Dry run reports stale markers without deleting them or writing to the ledger.
    const dry = await reapSpecs([{ provider }], { dryRun: true, now: reapNow, ledgerPath });
    expect(dry.staleSessions.map((s) => s.machineId).sort()).toEqual(["vm-gone-1", "vm-gone-2"]);
    expect(dry.prunedSessions).toEqual([]);
    expect(listActiveSessions(ledgerPath)).toHaveLength(4);
    expect(readUsageLedger(ledgerPath).records).toHaveLength(1);

    // Real reap prunes both stale freestyle markers, backfills vm-gone-1 capped at expiresAt (60m, not 48h!),
    // and avoids duplicating vm-gone-2 which already has a terminal record.
    const res = await reapSpecs([{ provider }], { now: reapNow, ledgerPath });
    expect(res.prunedSessions.map((s) => s.machineId).sort()).toEqual(["vm-gone-1", "vm-gone-2"]);
    expect(listActiveSessions(ledgerPath).map((s) => s.machineId).sort()).toEqual(["sb-other", "vm-live"]);

    const records = readUsageLedger(ledgerPath).records;
    expect(records).toHaveLength(2);
    const backfilled = records.find((r) => r.sessionId === "sess-expired-gone");
    expect(backfilled).toMatchObject({
      provider: "freestyle",
      machineId: "vm-gone-1",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "reaped",
      startedAt,
      endedAt: expiresAt,
      durationMs: 60 * 60_000,
    });
  });

  test("reap does not prune session markers when provider.list fails", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    registerActiveSession({
      sessionId: "sess-1",
      provider: "freestyle",
      machineId: "vm-1",
      purpose: "phone",
      mode: "ephemeral",
      startedAt: "2026-12-10T10:00:00.000Z",
      ledgerPath,
    });
    const broken: Provider = {
      ...makeFakeProvider({ name: "freestyle" }).provider,
      async list() {
        throw new Error("freestyle API 500");
      },
    };
    const res = await reapSpecs([{ provider: broken }], { ledgerPath });
    expect(res.errors).toHaveLength(1);
    expect(res.staleSessions).toEqual([]);
    expect(res.prunedSessions).toEqual([]);
    expect(listActiveSessions(ledgerPath)).toHaveLength(1);
  });

  test("does not record destroyed session if provider.destroy throws, and never throws on unwritable ledger", async () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const failing = makeFakeProvider({ name: "freestyle", failDestroy: true });
    const m = await acquire({ provider: failing.provider }, "run", { ledgerPath });
    await expect(m.destroy()).rejects.toThrow(/transient destroy failure/);
    expect(readUsageLedger(ledgerPath).records).toEqual([]);

    // Unwritable ledger path (parent is a regular file) must not break machine.destroy().
    const blockerFile = join(tempDir(), "not-a-dir");
    writeFileSync(blockerFile, "x");
    const ok = makeFakeProvider({ name: "freestyle" });
    const m2 = await acquire({ provider: ok.provider }, "run", { ledgerPath: join(blockerFile, "usage.jsonl") });
    await expect(m2.destroy()).resolves.toBeUndefined();
    expect(ok.destroyed).toEqual(["vm-1"]);
  });

  test("skips malformed lines cleanly when reading the ledger", () => {
    const ledgerPath = join(tempDir(), "usage.jsonl");
    recordUsageSession({
      provider: "modal",
      machineId: "sb-1",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-11T10:00:00.000Z",
      endedAt: "2026-12-11T10:10:00.000Z",
      ledgerPath,
    });
    const validLine = readFileSync(ledgerPath, "utf8");
    writeFileSync(ledgerPath, `${validLine}\n{corrupt json\n{"version":2,"bad":true}\n\n`);

    const loaded = readUsageLedger(ledgerPath);
    expect(loaded.records).toHaveLength(1);
    expect(loaded.skippedLines).toBe(2);
  });

  test("never stores secrets, env values, commands, or custom labels in ledger or active session markers", async () => {
    const canary = "AGENTHAUL_LEDGER_CANARY_SECRET_999111";
    const root = gitRepo(
      { "package.json": '{"name":"x"}' },
      { ".env.local": `TOP_SECRET=${canary}\n` },
    );
    const home = tempDir();
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const provider = localProvider(home);

    await withUsageLedger(ledgerPath, async () => {
      const checkConfig: CheckConfig = {
        machine: { provider, persistent: { name: "local" }, queue: false },
        steps: { ok: "echo done" },
        forwardEnv: ["TOP_SECRET"],
        env: { INLINE_SECRET: canary },
      };
      await runCheck(checkConfig, makeCtx(root), [], { logsDir: tempDir() });

      await runRemote(
        { provider, labels: { custom_secret: canary } },
        makeCtx(root),
        { command: `echo ${canary} >/dev/null`, env: { API_TOKEN: canary } },
      );

      // Keep an active ephemeral session open to inspect session marker contents too.
      const open = await acquire({ provider, labels: { leak: canary } }, "phone", { ledgerPath });
      const sessionsDir = join(dirname(ledgerPath), "sessions");
      expect(existsSync(sessionsDir)).toBe(true);
      for (const f of readdirSync(sessionsDir)) {
        const text = readFileSync(join(sessionsDir, f), "utf8");
        expect(text).not.toContain(canary);
      }
      await open.destroy();
    });

    // Also verify URL-credential stripping if a machineId ever contains user:pass@host.
    recordUsageSession({
      provider: "ssh",
      machineId: `https://user:${canary}@box.example.com`,
      purpose: "run",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-12T10:00:00.000Z",
      endedAt: "2026-12-12T10:01:00.000Z",
      ledgerPath,
    });

    const ledgerContent = readFileSync(ledgerPath, "utf8");
    expect(ledgerContent).not.toContain(canary);
    expect(readUsageLedger(ledgerPath).records.length).toBeGreaterThanOrEqual(3);
  });
});

describe("monthly rollups, budgets, and formatting", () => {
  const makeRecord = (overrides: Partial<UsageRecord> & { provider: string; startedAt: string; endedAt: string }): UsageRecord => {
    const durationMs = overrides.durationMs ?? Math.max(0, Date.parse(overrides.endedAt) - Date.parse(overrides.startedAt));
    const purpose = overrides.purpose ?? "check";
    return {
      version: 1,
      sessionId: overrides.sessionId ?? crypto.randomUUID(),
      provider: overrides.provider,
      machineId: overrides.machineId ?? "m-1",
      purpose,
      mode: overrides.mode ?? "ephemeral",
      outcome: overrides.outcome ?? "destroyed",
      startedAt: overrides.startedAt,
      endedAt: overrides.endedAt,
      durationMs,
      ...(overrides.billingMultiplier !== undefined ? { billingMultiplier: overrides.billingMultiplier } : {}),
      units: overrides.units ?? estimateUnits(overrides.provider, purpose, durationMs, undefined, overrides.billingMultiplier),
    };
  };

  test("rolls up monthly machine-minutes, phone-hours, vCPU-hours, and warnings against default free tiers", () => {
    const records: UsageRecord[] = [
      // Freestyle: 42h phone (168 vCPU-h = 84% of 200 vCPU-h -> warning)
      makeRecord({
        provider: "freestyle",
        purpose: "phone",
        startedAt: "2026-12-02T00:00:00.000Z",
        endedAt: "2026-12-03T18:00:00.000Z",
      }),
      // Codespaces: 65h check on 2-core (130 core-h = 108.3% of 120 core-h -> exceeded)
      makeRecord({
        provider: "codespaces",
        purpose: "check",
        startedAt: "2026-12-05T00:00:00.000Z",
        endedAt: "2026-12-07T17:00:00.000Z",
      }),
      // Modal: 10h run (~$0.63 of $30 -> ok)
      makeRecord({
        provider: "modal",
        purpose: "run",
        startedAt: "2026-12-08T00:00:00.000Z",
        endedAt: "2026-12-08T10:00:00.000Z",
      }),
      // Instabox: 30m check (unmetered by default)
      makeRecord({
        provider: "instabox",
        purpose: "check",
        mode: "persistent",
        outcome: "closed",
        startedAt: "2026-12-09T10:00:00.000Z",
        endedAt: "2026-12-09T10:30:00.000Z",
      }),
      // Previous month: must be excluded from 2026-12 rollup
      makeRecord({
        provider: "freestyle",
        purpose: "phone",
        startedAt: "2026-11-15T10:00:00.000Z",
        endedAt: "2026-11-15T12:00:00.000Z",
      }),
    ];

    const summary = summarizeUsage({ records, month: "2026-12" });
    expect(summary.month).toBe("2026-12");
    expect(summary.totalSessions).toBe(4);
    expect(summary.totalPhoneHours).toBe(42);
    // Sorted by severity: exceeded (codespaces) -> warning (freestyle) -> ok (modal) -> unmetered (instabox)
    expect(summary.providers.map((p) => [p.provider, p.status])).toEqual([
      ["codespaces", "exceeded"],
      ["freestyle", "warning"],
      ["modal", "ok"],
      ["instabox", "unmetered"],
    ]);

    const cs = summary.providers[0]!;
    expect(cs.budget).toMatchObject({ unit: "vcpuHours", used: 130, limit: 120, remaining: 0, percentUsed: 108.3, status: "exceeded" });

    const fs = summary.providers[1]!;
    expect(fs.phoneHours).toBe(42);
    expect(fs.machineMinutes).toBe(2520);
    expect(fs.budget).toMatchObject({ unit: "vcpuHours", used: 168, limit: 200, remaining: 32, percentUsed: 84, status: "warning" });

    expect(summary.warnings).toHaveLength(2);
    expect(summary.warnings[0]).toContain("codespaces");
    expect(summary.warnings[0]).toContain("exceeded");
    expect(summary.warnings[1]).toContain("freestyle");
    expect(summary.warnings[1]).toContain("approaching");

    // Provider filter and all-time rollup
    const onlyModal = summarizeUsage({ records, month: "2026-12", provider: "modal" });
    expect(onlyModal.providers.map((p) => p.provider)).toEqual(["modal"]);
    expect(onlyModal.totalSessions).toBe(1);

    const allTime = summarizeUsage({ records, all: true });
    expect(allTime.month).toBe("all");
    expect(allTime.totalSessions).toBe(5);
    expect(allTime.totalPhoneHours).toBe(44);
    expect(allTime.warnings).toEqual([]);
  });

  test("prorates sessions that cross a UTC month boundary", () => {
    const spanning = makeRecord({
      provider: "freestyle",
      purpose: "phone",
      startedAt: "2026-11-30T23:40:00.000Z",
      endedAt: "2026-12-01T00:10:00.000Z",
    });

    const nov = summarizeUsage({ records: [spanning], month: "2026-11" });
    const dec = summarizeUsage({ records: [spanning], month: "2026-12" });
    expect(nov.totalMachineMinutes).toBe(20);
    expect(dec.totalMachineMinutes).toBe(10);
    expect(nov.providers[0]!.vcpuHours).toBeCloseTo((20 / 60) * 4, 3);
    expect(dec.providers[0]!.vcpuHours).toBeCloseTo((10 / 60) * 4, 3);
  });

  test("applies custom usage config budget overrides and warnAt thresholds", () => {
    const records: UsageRecord[] = [
      makeRecord({
        provider: "modal",
        purpose: "check",
        startedAt: "2026-12-01T00:00:00.000Z",
        endedAt: "2026-12-01T10:00:00.000Z",
      }),
      makeRecord({
        provider: "instabox",
        purpose: "check",
        startedAt: "2026-12-02T00:00:00.000Z",
        endedAt: "2026-12-02T05:00:00.000Z",
      }),
    ];

    const summary = summarizeUsage({
      records,
      month: "2026-12",
      config: {
        warnAt: 0.7,
        budgets: {
          // Override hourly estimate on Modal: 10h * $2.20/h = $22.00 / $30 (73.3% >= 70% -> warning)
          modal: { usdPerHour: 2.2 },
          // Custom machineMinutes budget on Instabox: 300m / 400m (75% >= 70% -> warning)
          instabox: { limit: 400, unit: "machineMinutes", label: "Team cap" },
        },
      },
    });

    const modalSummary = summary.providers.find((p) => p.provider === "modal")!;
    expect(modalSummary.budget).toMatchObject({ unit: "usd", used: 22, limit: 30, status: "warning" });

    const instaboxSummary = summary.providers.find((p) => p.provider === "instabox")!;
    expect(instaboxSummary.budget).toMatchObject({ unit: "machineMinutes", used: 300, limit: 400, status: "warning" });
    expect(summary.warnings).toHaveLength(2);
  });

  test("validates month strings, ledger path resolution, and usage config schema", () => {
    expect(parseMonth("2026-12")).toEqual({
      year: 2026,
      month: 12,
      startMs: Date.UTC(2026, 11, 1),
      endMs: Date.UTC(2027, 0, 1),
    });
    expect(() => parseMonth("2026-13")).toThrow(/Invalid --month/);
    expect(() => parseMonth("december")).toThrow(/Invalid --month/);

    expect(resolveLedgerPath("off")).toBeUndefined();
    expect(resolveLedgerPath("none")).toBeUndefined();
    expect(resolveLedgerPath("~/custom.jsonl")).toContain("custom.jsonl");
    expect(DEFAULT_PROVIDER_BUDGETS.freestyle?.limit).toBe(200);
    expect(DEFAULT_PROVIDER_BUDGETS.codespaces?.limit).toBe(120);
    expect(DEFAULT_PROVIDER_BUDGETS.modal?.limit).toBe(30);
    expect(DEFAULT_PROVIDER_BUDGETS.codemagic?.limit).toBe(500);
    expect(DEFAULT_PROVIDER_BUDGETS.codemagic?.unit).toBe("machineMinutes");
    expect(DEFAULT_PROVIDER_BUDGETS["github-actions"]).toMatchObject({
      label: "GitHub Free (private)",
      limit: 2000,
      unit: "machineMinutes",
    });

    expect(() =>
      validateConfig(
        {
          usage: {
            ledgerPath: ".agenthaul/usage.jsonl",
            warnAt: 0.75,
            budgets: {
              freestyle: { limit: 150 },
              "github-actions": { limit: 3000 },
              mycloud: { limit: 100, unit: "machineMinutes" },
            },
          },
        },
        "test.ts",
      ),
    ).not.toThrow();

    expect(() =>
      validateConfig({ usage: { warnAt: 1.5 } }, "test.ts"),
    ).toThrow(/Invalid test\.ts/);

    expect(() =>
      validateConfig({ usage: { budgets: { mycloud: { limit: 100 } } } }, "test.ts"),
    ).toThrow(/needs a unit/);
  });

  test("formats empty, ok, warning, exceeded, and reaped usage tables clearly", () => {
    const empty = summarizeUsage({ records: [], month: "2026-12" });
    expect(formatUsageTable(empty)).toBe("");
    expect(formatUsageReport(empty)).toBe("Usage (2026-12): no sessions recorded.");

    const records: UsageRecord[] = [
      makeRecord({
        provider: "freestyle",
        purpose: "phone",
        outcome: "reaped",
        startedAt: "2026-12-01T00:00:00.000Z",
        endedAt: "2026-12-02T20:00:00.000Z", // 44h -> 176 vCPU-h (88% -> WARN)
      }),
      makeRecord({
        provider: "ssh",
        purpose: "check",
        startedAt: "2026-12-03T10:00:00.000Z",
        endedAt: "2026-12-03T10:15:00.000Z",
      }),
    ];
    const summary = summarizeUsage({ records, month: "2026-12" });
    const report = formatUsageReport(summary);
    expect(report).toContain("Usage (2026-12): 2 sessions, 2655.0 machine-min, 44.00 phone-h");
    expect(report).toContain("PROVIDER");
    expect(report).toContain("freestyle");
    expect(report).toContain("1 (1 reaped)");
    expect(report).toContain("phone:1");
    expect(report).toContain("44.00h");
    expect(report).toContain("176.0 / 200 vCPU-h (88.0%)");
    expect(report).toContain("WARN (88%)");
    expect(report).toContain("ssh");
    expect(report).toContain("unmetered");
  });

  test("applies billingMultiplier to GitHub Actions machineMinutes, budgets, and proration while keeping wall-clock durationMs", () => {
    expect(estimateUnits("github-actions", "ios", 20 * 60_000).machineMinutes).toBe(20);
    expect(estimateUnits("github-actions", "ios", 20 * 60_000, undefined, 1).machineMinutes).toBe(20);
    expect(estimateUnits("github-actions", "ios", 20 * 60_000, undefined, 2).machineMinutes).toBe(40);
    expect(estimateUnits("github-actions", "ios", 20 * 60_000, undefined, 10).machineMinutes).toBe(200);

    const records: UsageRecord[] = [
      makeRecord({
        provider: "github-actions",
        purpose: "ios",
        startedAt: "2026-12-01T10:00:00.000Z",
        endedAt: "2026-12-01T10:20:00.000Z",
        billingMultiplier: 10,
        units: estimateUnits("github-actions", "ios", 20 * 60_000, undefined, 10),
      }),
      makeRecord({
        provider: "github-actions",
        purpose: "check",
        startedAt: "2026-12-02T10:00:00.000Z",
        endedAt: "2026-12-02T10:20:00.000Z",
        billingMultiplier: 2,
        units: estimateUnits("github-actions", "check", 20 * 60_000, undefined, 2),
      }),
      makeRecord({
        provider: "github-actions",
        purpose: "check",
        startedAt: "2026-12-03T10:00:00.000Z",
        endedAt: "2026-12-03T10:20:00.000Z",
        billingMultiplier: 1,
        units: estimateUnits("github-actions", "check", 20 * 60_000, undefined, 1),
      }),
    ];

    const summary = summarizeUsage({ records, month: "2026-12" });
    expect(summary.totalDurationMs).toBe(60 * 60_000);
    expect(summary.totalMachineMinutes).toBe(260);
    const gha = summary.providers[0]!;
    expect(gha.durationMs).toBe(60 * 60_000);
    expect(gha.machineMinutes).toBe(260);
    expect(gha.byPurpose.ios).toMatchObject({ sessions: 1, durationMs: 20 * 60_000, machineMinutes: 200 });
    expect(gha.byPurpose.check).toMatchObject({ sessions: 2, durationMs: 40 * 60_000, machineMinutes: 60 });
    expect(gha.budget).toMatchObject({ unit: "machineMinutes", used: 260, limit: 2000, status: "ok" });

    // Warning threshold: 160m macOS @ 10x = 1600 / 2000 (80% -> warning).
    const warn = summarizeUsage({
      records: [
        makeRecord({
          provider: "github-actions",
          purpose: "ios",
          startedAt: "2026-12-05T00:00:00.000Z",
          endedAt: "2026-12-05T02:40:00.000Z",
          billingMultiplier: 10,
          units: estimateUnits("github-actions", "ios", 160 * 60_000, undefined, 10),
        }),
      ],
      month: "2026-12",
    });
    expect(warn.providers[0]?.budget).toMatchObject({ used: 1600, limit: 2000, percentUsed: 80, status: "warning" });

    // Exceeded threshold: 200m macOS @ 10x = 2000 / 2000 (100% -> exceeded).
    const exceeded = summarizeUsage({
      records: [
        makeRecord({
          provider: "github-actions",
          purpose: "ios",
          startedAt: "2026-12-06T00:00:00.000Z",
          endedAt: "2026-12-06T03:20:00.000Z",
          billingMultiplier: 10,
          units: estimateUnits("github-actions", "ios", 200 * 60_000, undefined, 10),
        }),
      ],
      month: "2026-12",
    });
    expect(exceeded.providers[0]?.budget).toMatchObject({ used: 2000, limit: 2000, percentUsed: 100, status: "exceeded" });

    // Month-boundary proration applies multiplier to each month's overlapping duration.
    const spanning = makeRecord({
      provider: "github-actions",
      purpose: "ios",
      startedAt: "2026-11-30T23:40:00.000Z",
      endedAt: "2026-12-01T00:10:00.000Z",
      billingMultiplier: 10,
      units: estimateUnits("github-actions", "ios", 30 * 60_000, undefined, 10),
    });
    const nov = summarizeUsage({ records: [spanning], month: "2026-11" });
    const dec = summarizeUsage({ records: [spanning], month: "2026-12" });
    expect(nov.totalDurationMs).toBe(20 * 60_000);
    expect(nov.totalMachineMinutes).toBe(200);
    expect(dec.totalDurationMs).toBe(10 * 60_000);
    expect(dec.totalMachineMinutes).toBe(100);
  });

  test("summarizeUsage merges active sessions by default across JSONL and SQLite, caps at expiry, deduplicates, and honors includeActive: false", () => {
    for (const filename of ["usage.jsonl", "agenthaul.db"]) {
      const ledgerPath = join(tempDir(), filename);
      const now = new Date("2026-12-10T11:00:00.000Z");

      // Active 10x session past expiry -> capped at expiresAt (20m * 10 = 200m, not 60m * 10).
      registerActiveSession({
        sessionId: "gha-active-1",
        provider: "github-actions",
        machineId: "run-1",
        purpose: "ios",
        mode: "ephemeral",
        startedAt: "2026-12-10T10:00:00.000Z",
        expiresAt: "2026-12-10T10:20:00.000Z",
        billingMultiplier: 10,
        ledgerPath,
      });

      // Active session whose terminal destroyed record already exists -> must not double count.
      registerActiveSession({
        sessionId: "gha-done-1",
        provider: "github-actions",
        machineId: "run-2",
        purpose: "ios",
        mode: "ephemeral",
        startedAt: "2026-12-10T10:30:00.000Z",
        expiresAt: "2026-12-10T11:15:00.000Z",
        billingMultiplier: 10,
        ledgerPath,
      });
      recordUsageSession({
        sessionId: "gha-done-1",
        provider: "github-actions",
        machineId: "run-2",
        purpose: "ios",
        mode: "ephemeral",
        outcome: "destroyed",
        startedAt: "2026-12-10T10:30:00.000Z",
        endedAt: "2026-12-10T10:35:00.000Z",
        billingMultiplier: 10,
        ledgerPath,
      });

      const summary = summarizeUsage({ ledgerPath, month: "2026-12", now });
      expect(summary.totalSessions).toBe(2);
      expect(summary.totalDurationMs).toBe(25 * 60_000);
      expect(summary.totalMachineMinutes).toBe(250);
      expect(summary.providers[0]?.budget).toMatchObject({ used: 250, limit: 2000, status: "ok" });

      const excluded = summarizeUsage({ ledgerPath, month: "2026-12", now, includeActive: false });
      expect(excluded.totalSessions).toBe(1);
      expect(excluded.totalDurationMs).toBe(5 * 60_000);
      expect(excluded.totalMachineMinutes).toBe(50);
    }
  });
});

describe("CLI `agenthaul usage`", () => {
  test("works without a config or git repo, separates stdout/stderr, and supports --json", async () => {
    const outsideDir = tempDir("agenthaul-no-repo-");
    const ledgerPath = join(outsideDir, "usage.jsonl");
    recordUsageSession({
      provider: "freestyle",
      machineId: "vm-a",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-04T00:00:00.000Z",
      endedAt: "2026-12-05T19:00:00.000Z", // 43h -> 172 vCPU-h (86% -> warning)
      ledgerPath,
    });

    const tableRes = await captureCli(["usage", "--ledger", ledgerPath, "--month", "2026-12"], outsideDir);
    expect(tableRes.code).toBe(0);
    expect(tableRes.stdout).toContain("Usage (2026-12):");
    expect(tableRes.stdout).toContain("freestyle");
    expect(tableRes.stdout).toContain("WARN (86%)");
    expect(tableRes.stderr).toContain("Warning: freestyle:");

    const jsonRes = await captureCli(["usage", "--ledger", ledgerPath, "--month", "2026-12", "--json"], outsideDir);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { month: string; totalSessions: number; warnings: string[] };
    expect(parsed.month).toBe("2026-12");
    expect(parsed.totalSessions).toBe(1);
    expect(parsed.warnings).toHaveLength(1);
  });

  test("records sessions into configured usage.ledgerPath and applies configured budget overrides", async () => {
    const dir = gitRepo({ "README.md": "x" });
    const cfgPath = join(dir, "agenthaul.config.mjs");
    writeFileSync(
      cfgPath,
      `
const provider = {
  name: "mybox",
  maxExecMs: 300000,
  async create() { return "box-1"; },
  async lookup() { return { id: "box-1", state: "running" }; },
  async wake() {},
  async exec() { return { code: 0, stdout: "user=u\\nhome=/tmp\\narch=x86_64\\ncpus=2\\nmem=1024\\ndisk=10\\nkvm=absent\\nsudo=false\\nsystemd=false\\n", stderr: "", timedOut: false }; },
  async write() {},
  async read() { return new Uint8Array(); },
  async destroy() {},
};
export default {
  check: { machine: { provider }, steps: { ok: "true" } },
  usage: {
    ledgerPath: ".agenthaul/custom-usage.jsonl",
    budgets: {
      mybox: { limit: 60, unit: "machineMinutes", label: "Local quota" },
    },
  },
};
`,
    );

    const probeRes = await captureCli(["--config", cfgPath, "probe", "check"], dir);
    expect(probeRes.code).toBe(0);

    const ledgerFile = join(dir, ".agenthaul/custom-usage.jsonl");
    expect(existsSync(ledgerFile)).toBe(true);
    expect(readUsageLedger(ledgerFile).records).toHaveLength(1);

    // Also verifies `agenthaul usage` auto-discovers agenthaul.config.mjs from the repo root.
    const usageRes = await captureCli(["usage", "--json"], dir);
    expect(usageRes.code).toBe(0);
    const summary = JSON.parse(usageRes.stdout) as {
      totalSessions: number;
      providers: { provider: string; budget?: { label?: string; limit: number; unit: string } }[];
    };
    expect(summary.totalSessions).toBe(1);
    expect(summary.providers[0]).toMatchObject({
      provider: "mybox",
      budget: { label: "Local quota", limit: 60, unit: "machineMinutes" },
    });
  });

  test("includes active github-actions session with 10x multiplier in `agenthaul usage --json`", async () => {
    const outsideDir = tempDir("agenthaul-active-usage-");
    const ledgerPath = join(outsideDir, "usage.jsonl");
    const month = new Date().toISOString().slice(0, 7);
    const startedAt = new Date(Date.now() - 25 * 60_000).toISOString();
    const expiresAt = new Date(Date.now() - 5 * 60_000).toISOString();
    registerActiveSession({
      sessionId: "cli-gha-active",
      provider: "github-actions",
      machineId: "run-cli-1",
      purpose: "ios",
      mode: "ephemeral",
      startedAt,
      expiresAt,
      billingMultiplier: 10,
      ledgerPath,
    });

    const jsonRes = await captureCli(["usage", "--ledger", ledgerPath, "--month", month, "--json"], outsideDir);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      totalSessions: number;
      totalDurationMs: number;
      totalMachineMinutes: number;
      providers: Array<{ provider: string; budget?: { used: number; limit: number; unit: string } }>;
    };
    expect(parsed.totalSessions).toBe(1);
    expect(parsed.totalDurationMs).toBe(20 * 60_000);
    expect(parsed.totalMachineMinutes).toBe(200);
    expect(parsed.providers[0]).toMatchObject({
      provider: "github-actions",
      budget: { used: 200, limit: 2000, unit: "machineMinutes" },
    });
  });
});

test("a shared ledger isolates checkouts even when provider and VM identifiers collide", async () => {
  const ledgerPath = join(tempDir(), "shared.db");
  const original = process.env.AGENTHAUL_INVENTORY_ROOT;
  try {
    for (const root of ["/account-a", "/account-b"]) {
      process.env.AGENTHAUL_INVENTORY_ROOT = root;
      registerActiveSession({
        ledgerPath, provider: "example", machineId: "vm-1", purpose: "phone", mode: "ephemeral",
        startedAt: new Date().toISOString(), sessionId: root,
      });
    }
    expect(listActiveSessions(ledgerPath)).toHaveLength(2);
    const { provider } = makeFakeProvider({ name: "example" });
    const result = await reapSpecs([{ provider, from: "snapshot" }], { ledgerPath });
    expect(result.prunedSessions).toMatchObject([{ sessionId: "/account-b" }]);
    expect(listActiveSessions(ledgerPath)).toMatchObject([{ sessionId: "/account-a" }]);
    expect(readUsageLedger(ledgerPath).records).toMatchObject([{ sessionId: "/account-b" }]);
  } finally {
    if (original === undefined) delete process.env.AGENTHAUL_INVENTORY_ROOT;
    else process.env.AGENTHAUL_INVENTORY_ROOT = original;
  }
});

describe("markActiveSessionNeedsReap and listReapableSessions", () => {
  test("updates existing marker, creates minimal marker when absent, redacts secrets, and works for JSONL and SQLite", () => {
    for (const filename of ["usage.jsonl", "agenthaul.db"]) {
      const ledgerPath = join(tempDir(), filename);
      const nowMs = Date.parse("2026-12-10T12:00:00.000Z");

      // Existing unexpired session -> updated with needsReap while preserving original metadata.
      registerActiveSession({
        sessionId: "existing-1",
        provider: "freestyle",
        machineId: "vm-existing",
        purpose: "check",
        mode: "ephemeral",
        startedAt: "2026-12-10T11:50:00.000Z",
        lifetimeMinutes: 60,
        expiresAt: "2026-12-10T12:50:00.000Z",
        ledgerPath,
      });
      markActiveSessionNeedsReap(
        "freestyle",
        "vm-existing",
        "HTTP 500 Authorization: Bearer secret-tok-123 api_key=abc123 ghp_1234567890abcdef",
        ledgerPath,
      );

      // Absent session -> creates minimal marker with needsReap: true.
      markActiveSessionNeedsReap("modal", "sb-orphan", "https://u:p4ss@api.modal.com failed\nline2", ledgerPath);

      // Healthy unexpired session -> must NOT appear in listReapableSessions.
      registerActiveSession({
        sessionId: "healthy-1",
        provider: "instabox",
        machineId: "m-healthy",
        purpose: "run",
        mode: "ephemeral",
        startedAt: "2026-12-10T11:55:00.000Z",
        expiresAt: "2026-12-10T12:55:00.000Z",
        ledgerPath,
      });

      // Expired session -> MUST appear in listReapableSessions.
      registerActiveSession({
        sessionId: "expired-1",
        provider: "codespaces",
        machineId: "cs-old",
        purpose: "check",
        mode: "ephemeral",
        startedAt: "2026-12-10T10:00:00.000Z",
        expiresAt: "2026-12-10T11:00:00.000Z",
        ledgerPath,
      });

      const all = listActiveSessions(ledgerPath);
      const existing = all.find((s) => s.machineId === "vm-existing")!;
      expect(existing).toMatchObject({
        sessionId: "existing-1",
        purpose: "check",
        mode: "ephemeral",
        startedAt: "2026-12-10T11:50:00.000Z",
        lifetimeMinutes: 60,
        expiresAt: "2026-12-10T12:50:00.000Z",
        needsReap: true,
      });
      expect(existing.destroyFailedAt).toBeTruthy();
      expect(existing.destroyError).not.toContain("secret-tok-123");
      expect(existing.destroyError).not.toContain("abc123");
      expect(existing.destroyError).not.toContain("ghp_1234567890abcdef");

      const orphan = all.find((s) => s.machineId === "sb-orphan")!;
      expect(orphan).toMatchObject({ provider: "modal", machineId: "sb-orphan", mode: "ephemeral", needsReap: true });
      expect(orphan.destroyError).not.toContain("p4ss");
      expect(orphan.destroyError).not.toContain("\n");

      const reapableIds = listReapableSessions(ledgerPath, nowMs).map((s) => s.machineId).sort();
      expect(reapableIds).toEqual(["cs-old", "sb-orphan", "vm-existing"]);
    }

    // Unwritable ledger path never throws.
    const blocker = join(tempDir(), "not-a-dir");
    writeFileSync(blocker, "x");
    expect(() => markActiveSessionNeedsReap("freestyle", "vm-x", "boom", join(blocker, "agenthaul.db"))).not.toThrow();
  });
});

describe("budget enforcement and concurrency config in CLI", () => {
  test("validates usage.enforce and usage.maxConcurrent schema fields", () => {
    expect(() => validateConfig({ usage: { enforce: false, maxConcurrent: 2 } }, "ok.ts")).not.toThrow();
    expect(() => validateConfig({ usage: { enforce: true, maxConcurrent: { freestyle: 3, modal: 1 } } }, "ok.ts")).not.toThrow();
    expect(() => validateConfig({ usage: { maxConcurrent: 0 } }, "bad.ts")).toThrow(/Invalid bad\.ts/);
    expect(() => validateConfig({ usage: { maxConcurrent: { freestyle: -1 } } }, "bad.ts")).toThrow(/Invalid bad\.ts/);
    expect(() => validateConfig({ usage: { enforce: "no" } }, "bad.ts")).toThrow(/Invalid bad\.ts/);
  });

  test("CLI enforces configured monthly budgets and honors usage.enforce: false", async () => {
    const dir = gitRepo({ "README.md": "x" });
    const ledgerPath = join(dir, ".agenthaul/enforce.db");
    const now = new Date();
    recordUsageSession({
      provider: "clienforce",
      machineId: "vm-prev",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(now.getTime() - 120_000).toISOString(),
      endedAt: now.toISOString(),
      ledgerPath,
    });

    const writeCfg = (filename: string, enforce?: boolean) => {
      const cfgPath = join(dir, filename);
      writeFileSync(
        cfgPath,
        `
const provider = {
  name: "clienforce",
  maxExecMs: 300000,
  async create() { return "box-1"; },
  async lookup() { return { id: "box-1", state: "running" }; },
  async wake() {},
  async exec() { return { code: 0, stdout: "user=u\\nhome=/tmp\\narch=x86_64\\ncpus=2\\nmem=1024\\ndisk=10\\nkvm=absent\\nsudo=false\\nsystemd=false\\n", stderr: "", timedOut: false }; },
  async write() {},
  async read() { return new Uint8Array(); },
  async destroy() {},
};
export default {
  check: { machine: { provider }, steps: { ok: "true" } },
  usage: {
    ledgerPath: ".agenthaul/enforce.db",
    ${enforce !== undefined ? `enforce: ${enforce},` : ""}
    budgets: { clienforce: { limit: 1, unit: "machineMinutes" } },
  },
};
`,
      );
      return cfgPath;
    };

    const enforcedCfg = writeCfg("enforce.config.mjs");
    await expect(captureCli(["--config", enforcedCfg, "probe", "check"], dir)).rejects.toThrow(
      /Monthly budget exhausted for clienforce/,
    );

    const optOutCfg = writeCfg("optout.config.mjs", false);
    const res = await captureCli(["--config", optOutCfg, "probe", "check"], dir);
    expect(res.code).toBe(0);
  });

  test("CLI accepts --max-machines on check and run and rejects invalid values", async () => {
    const dir = gitRepo({ "README.md": "x" });
    const cfgPath = join(dir, "agenthaul.config.mjs");
    writeFileSync(
      cfgPath,
      `
const provider = {
  name: "climachines",
  maxExecMs: 60000,
  async create() { return "m-1"; },
  async lookup() { return { id: "m-1", state: "running" }; },
  async wake() {},
  async exec(_id, script) {
    if (script.includes("AGENTHAUL-JOB")) return { code: 0, stdout: "AGENTHAUL-JOB 0 0 0 0\\n\\n", stderr: "", timedOut: false };
    if (script.includes('printf %s "$HOME"')) return { code: 0, stdout: ${JSON.stringify(dir)}, stderr: "", timedOut: false };
    return { code: 0, stdout: "0\\n", stderr: "", timedOut: false };
  },
  async write() {},
  async read() { return new Uint8Array(); },
  async destroy() {},
};
export default {
  check: { machine: { provider }, steps: { ok: "true" } },
  run: { machine: { provider } },
  usage: { ledgerPath: ".agenthaul/machines.db" },
};
`,
    );
    await expect(captureCli(["--config", cfgPath, "check", "--max-machines", "0"], dir)).rejects.toThrow(/positive integer/);
    await expect(captureCli(["--config", cfgPath, "run", "--max-machines", "0", "--", "true"], dir)).rejects.toThrow(/positive integer/);
    expect((await captureCli(["--config", cfgPath, "check", "--max-machines", "1"], dir)).code).toBe(0);
    expect((await captureCli(["--config", cfgPath, "run", "--max-machines", "1", "--", "true"], dir)).code).toBe(0);
  });
});
