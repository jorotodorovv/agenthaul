import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { track } from "../dashboard/src/history.js";
import { appendLog, insertRun, RunStore } from "../dashboard/src/store.js";
import {
  cleanStepName,
  computeMonthPacing,
  formatDuration,
  formatMinutes,
  formatUnitValue,
  parseAnsi,
  parseLogText,
  percentile,
} from "../dashboard/src/ui/format.js";
import { openLedger, recordUsageSession, registerActiveSession, type UsageRecord } from "../src/core/usage.js";
import { dashboardHost } from "../src/mcp/dashboard.js";
import { records as historyRecords } from "../src/mcp/history.js";
import { gitRepo, tempDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

describe("dashboard UI formatting and log parsing", () => {
  test("parses structured log lines, cleans timestamped check step names, and handles ANSI codes", () => {
    const esc = String.fromCharCode(27);
    const sample = [
      `2026-12-28T12:00:00.000Z [stage]  Starting remote check`,
      `2026-12-28T12:00:01.500Z [stdout] check-typecheck-1798335619372 ${esc}[32mPASS${esc}[0m src/app.ts`,
      `2026-12-28T12:00:02.000Z [stderr] check-lint-1798335619372 ${esc}[1;31merror${esc}[0m unused var`,
      `plain unstructured line`,
    ].join("\n");

    const parsed = parseLogText(sample);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toMatchObject({ stream: "stage", step: "", plain: "Starting remote check", isErrorLike: false });
    expect(parsed[1]).toMatchObject({
      stream: "stdout",
      step: "typecheck",
      plain: "PASS src/app.ts",
      isErrorLike: false,
    });
    expect(parsed[1]?.segments).toEqual([
      { text: "PASS", cls: "ansi-green" },
      { text: " src/app.ts" },
    ]);
    expect(parsed[2]).toMatchObject({
      stream: "stderr",
      step: "lint",
      plain: "error unused var",
      isErrorLike: true,
    });
    expect(parsed[2]?.segments[0]).toEqual({ text: "error", cls: "ansi-red ansi-bold" });
    expect(parsed[3]).toMatchObject({ stream: "stdout", plain: "plain unstructured line" });

    expect(cleanStepName("check-typecheck-1798335619372")).toBe("typecheck");
    expect(cleanStepName("run-1798335619372")).toBe("run");
    expect(cleanStepName("custom")).toBe("custom");
    expect(parseAnsi(`hello ${esc}[33mwarn${esc}[0m`).plain).toBe("hello warn");
  });

  test("computes accurate fractional-day UTC month pacing and guards day-1 spikes", () => {
    // Mid-month: Dec 15 12:00 UTC = 14.5 elapsed days of 31
    const midMonth = Date.UTC(2026, 11, 15, 12, 0, 0);
    const pacing = computeMonthPacing(58, 200, "2026-12", midMonth);
    expect(pacing).not.toBeNull();
    expect(pacing!.reliable).toBe(true);
    expect(pacing!.elapsedDays).toBeCloseTo(14.5, 2);
    expect(pacing!.dailyRate).toBeCloseTo(4, 2);
    expect(pacing!.projected).toBeCloseTo(124, 1);
    expect(pacing!.daysUntilLimit).toBeNull();

    // High burn rate: 150 used by day 15.5 -> projected ~300, hits 200 in ~5.2 days
    const highBurn = computeMonthPacing(150, 200, "2026-12", Date.UTC(2026, 11, 16, 12, 0, 0));
    expect(highBurn!.daysUntilLimit).not.toBeNull();
    expect(highBurn!.daysUntilLimit!).toBeGreaterThan(4);
    expect(highBurn!.daysUntilLimit!).toBeLessThan(6);

    // Day 1 at 02:00 UTC: too early for reliable projection
    const day1 = computeMonthPacing(5, 200, "2026-12", Date.UTC(2026, 11, 1, 2, 0, 0));
    expect(day1!.reliable).toBe(false);
    expect(day1!.projected).toBeNull();

    // Past month returns null (no live projection for historical months)
    expect(computeMonthPacing(50, 200, "2026-11", midMonth)).toBeNull();
  });

  test("formats units, durations, minutes, and percentiles cleanly", () => {
    expect(formatUnitValue(0.0129, "usd")).toBe("$0.01");
    expect(formatUnitValue(0.0042, "usd")).toBe("$0.0042");
    expect(formatUnitValue(55.677, "vcpuHours")).toBe("55.7 vCPU-h");
    expect(formatUnitValue(90, "machineMinutes")).toBe("1h 30m");
    expect(formatMinutes(1615.56)).toBe("26h 56m");
    expect(formatDuration(850)).toBe("850ms");
    expect(formatDuration(135_000)).toBe("2m 15s");
    expect(percentile([10, 20, 30, 40, 50], 0.5)).toBe(30);
    expect(percentile([10, 20, 30, 40, 100], 0.95)).toBeCloseTo(88, 1);
  });
});

describe("dashboard RunStore analytics, usage breakdown, and detailed search", () => {
  test("breaks down completed vs reaped vs active usage accurately and supports month listing", () => {
    const dir = tempDir();
    const ledger = join(dir, "agenthaul.db");
    const db = openLedger(ledger);
    const store = new RunStore(db, "scope-1", dashboardHost);

    const past = new Date(Date.now() - 20 * 86_400_000);
    const month = past.toISOString().slice(0, 7);
    const base = Date.parse(`${past.toISOString().slice(0, 10)}T10:00:00.000Z`);
    const recCompleted: UsageRecord = {
      version: 1,
      sessionId: "s-done",
      provider: "freestyle",
      machineId: "vm-1",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(base).toISOString(),
      endedAt: new Date(base + 30 * 60_000).toISOString(),
      durationMs: 30 * 60_000,
      units: { machineMinutes: 30, phoneHours: 0.5, vcpuHours: 2 },
    };
    const recReaped: UsageRecord = {
      version: 1,
      sessionId: "s-reaped",
      provider: "freestyle",
      machineId: "vm-2",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "reaped",
      startedAt: new Date(base + 3_600_000).toISOString(),
      endedAt: new Date(base + 3_600_000 + 60 * 60_000).toISOString(),
      durationMs: 60 * 60_000,
      units: { machineMinutes: 60, phoneHours: 1, vcpuHours: 4 },
    };
    const recActive: UsageRecord = {
      version: 1,
      sessionId: "s-active",
      provider: "freestyle",
      machineId: "vm-3",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "closed",
      startedAt: new Date(base + 7_200_000).toISOString(),
      endedAt: new Date(base + 7_200_000 + 15 * 60_000).toISOString(),
      durationMs: 15 * 60_000,
      units: { machineMinutes: 15, phoneHours: 0.25, vcpuHours: 1 },
    };

    const report = store.usageReport(month, {}, [recCompleted, recReaped, recActive], [
      {
        version: 1,
        sessionId: "s-active",
        provider: "freestyle",
        machineId: "vm-3",
        purpose: "phone",
        mode: "ephemeral",
        startedAt: recActive.startedAt,
        expiresAt: new Date(base + 7_200_000 + 15 * 60_000).toISOString(),
      },
    ]);

    expect(report.usageBreakdown.freestyle).toMatchObject({
      completedSessions: 1,
      reapedSessions: 1,
      activeSessions: 1,
      completedMinutes: 30,
      reapedMinutes: 60,
      activeMinutes: 15,
      completedUnits: 2,
      reapedUnits: 4,
      activeUnits: 1,
      vcpus: 4,
    });
    expect(report.activeSessions).toHaveLength(1);
    expect(report.usage.providers[0]?.budget?.used).toBe(7);

    // Daily aggregation preserves reaped counts and respects budget overrides
    const daily = store.daily([recCompleted, recReaped], { budgets: { freestyle: { vcpus: 8 } } }, 365);
    expect(daily).toHaveLength(1);
    expect(daily[0]).toMatchObject({
      provider: "freestyle",
      count: 2,
      machineMinutes: 90,
      reapedCount: 1,
      reapedMinutes: 60,
      vcpuHours: 12,
    });
  });

  test("preserves billingMultiplier in history records, daily aggregates, and usageReport breakdown", () => {
    const dir = tempDir();
    const ledger = join(dir, "agenthaul.db");
    const db = openLedger(ledger);
    const store = new RunStore(db, "scope-gha", dashboardHost);
    const past = new Date(Date.now() - 20 * 86_400_000);
    const month = past.toISOString().slice(0, 7);
    const base = Date.parse(`${past.toISOString().slice(0, 10)}T10:00:00.000Z`);

    registerActiveSession({
      sessionId: "gha-act",
      provider: "github-actions",
      machineId: "run-act",
      purpose: "ios",
      mode: "ephemeral",
      startedAt: new Date(base).toISOString(),
      expiresAt: new Date(base + 15 * 60_000).toISOString(),
      billingMultiplier: 10,
      ledgerPath: ledger,
    });

    const activeList = dashboardHost.listActiveSessions(ledger);
    const synthesized = historyRecords(ledger, "github-actions");
    expect(synthesized).toHaveLength(1);
    expect(synthesized[0]).toMatchObject({
      sessionId: "gha-act",
      billingMultiplier: 10,
      durationMs: 15 * 60_000,
      units: { machineMinutes: 150, phoneHours: 0 },
    });

    const recDone: UsageRecord = {
      version: 1,
      sessionId: "gha-done",
      provider: "github-actions",
      machineId: "run-done",
      purpose: "ios",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(base + 3_600_000).toISOString(),
      endedAt: new Date(base + 3_600_000 + 20 * 60_000).toISOString(),
      durationMs: 20 * 60_000,
      billingMultiplier: 10,
      units: { machineMinutes: 200, phoneHours: 0 },
    };
    const recReaped: UsageRecord = {
      version: 1,
      sessionId: "gha-reap",
      provider: "github-actions",
      machineId: "run-reap",
      purpose: "ios",
      mode: "ephemeral",
      outcome: "reaped",
      startedAt: new Date(base + 7_200_000).toISOString(),
      endedAt: new Date(base + 7_200_000 + 10 * 60_000).toISOString(),
      durationMs: 10 * 60_000,
      billingMultiplier: 2,
      units: { machineMinutes: 20, phoneHours: 0 },
    };

    const collapsed = [recDone, recReaped, ...synthesized];
    const report = store.usageReport(month, {}, collapsed, activeList);
    expect(report.usageBreakdown["github-actions"]).toMatchObject({
      completedSessions: 1,
      reapedSessions: 1,
      activeSessions: 1,
      completedMinutes: 200,
      reapedMinutes: 20,
      activeMinutes: 150,
      completedUnits: 200,
      reapedUnits: 20,
      activeUnits: 150,
    });
    expect(report.usage.providers[0]?.budget).toMatchObject({
      unit: "machineMinutes",
      used: 370,
      limit: 2000,
    });

    const daily = store.daily(collapsed, {}, 365);
    expect(daily).toHaveLength(1);
    expect(daily[0]).toMatchObject({
      provider: "github-actions",
      count: 3,
      machineMinutes: 370,
      reapedCount: 1,
      reapedMinutes: 20,
    });
  });

  test("searchDetailed returns match counts and clean snippets for both short and FTS queries", () => {
    const dir = tempDir();
    const db = openLedger(join(dir, "agenthaul.db"));
    const store = new RunStore(db, "scope-search", dashboardHost);
    const now = Date.now();

    insertRun(db, "scope-search", {
      id: "job-1111",
      root: dir,
      project: dir,
      branch: "main",
      sha: "abcdef1",
      tool: "agenthaul_check",
      pid: process.pid,
      cancellable: false,
      started: now - 5000,
      ended: now,
      status: "failed",
      provider: "instabox",
      stages: [],
    });
    let off = 0;
    off = appendLog(db, "job-1111", "stdout", "check-lint-1234567890", off, "2026-12-28T12:00:00.000Z [stdout] check-lint-1234567890 ok\n");
    off = appendLog(db, "job-1111", "stderr", "check-lint-1234567890", off, "2026-12-28T12:00:01.000Z [stderr] check-lint-1234567890 TypeError: unexpected token\n");
    appendLog(db, "job-1111", "stderr", "check-lint-1234567890", off, "2026-12-28T12:00:02.000Z [stderr] check-lint-1234567890 TypeError: second failure\n");

    const hits = store.searchDetailed("typeerror");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      id: "job-1111",
      matchCount: 2,
      stream: "stderr",
    });
    expect(hits[0]!.snippet).toContain("TypeError");

    const shortHits = store.searchDetailed("ok");
    expect(shortHits).toHaveLength(1);
    expect(shortHits[0]!.id).toBe("job-1111");
  });

  test("HTTP /api/usage and /api/search?detailed=1 serve structured snapshots and validate month", async () => {
    const home = tempDir();
    const ledger = join(home, "agenthaul.db");
    const token = randomBytes(32).toString("hex");
    const repo = gitRepo({ "agenthaul.config.mjs": "export default {}" });
    const env = { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: ledger, AGENTHAUL_MCP_TOKEN: token };

    recordUsageSession({
      sessionId: "nov-1",
      provider: "freestyle",
      machineId: "vm-nov",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-11-12T10:00:00.000Z",
      endedAt: "2026-11-12T10:30:00.000Z",
      ledgerPath: ledger,
    });
    registerActiveSession({
      sessionId: "act-1",
      provider: "codemagic",
      machineId: "build-1",
      purpose: "ios",
      mode: "ephemeral",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      ledgerPath: ledger,
    });

    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: repo, env }).status).toBe(0);
    const child = spawn(process.execPath, [cli, "mcp", "serve", "--port", "0", "--global", "--dashboard"], { env });
    const closed = new Promise((resolve) => child.on("close", resolve));
    let listenUrl = "";
    for await (const line of createInterface({ input: child.stderr })) {
      if (line.startsWith("Agenthaul MCP listening at ")) {
        listenUrl = line.split(" ").at(-1)!;
        break;
      }
    }

    try {
      const origin = new URL(listenUrl).origin;
      const authHeaders = { Authorization: `Bearer ${token}` };

      expect((await fetch(`${origin}/api/usage?month=bad`, { headers: authHeaders })).status).toBe(400);

      const novRes = (await (await fetch(`${origin}/api/usage?month=2026-11`, { headers: authHeaders })).json()) as {
        month: string;
        availableMonths: string[];
        usage: { totalMachineMinutes: number };
        usageBreakdown: Record<string, { completedMinutes: number }>;
      };
      expect(novRes.month).toBe("2026-11");
      expect(novRes.availableMonths).toContain("2026-11");
      expect(novRes.usage.totalMachineMinutes).toBe(30);
      expect(novRes.usageBreakdown.freestyle?.completedMinutes).toBe(30);

      const statusRes = (await (await fetch(`${origin}/api/status`, { headers: authHeaders })).json()) as {
        activeSessions: { provider: string; machineId: string }[];
        availableMonths: string[];
      };
      expect(statusRes.activeSessions).toMatchObject([{ provider: "codemagic", machineId: "build-1" }]);
      expect(statusRes.availableMonths).toContain("2026-11");
    } finally {
      child.kill("SIGTERM");
      expect(await closed).toBe(0);
    }
  }, 15000);

  test("track preserves existing source-phone machine metadata when a later validator admission fails", async () => {
    const dir = tempDir();
    const db = openLedger(join(dir, "agenthaul.db"));
    const store = new RunStore(db, "scope-snapshot", dashboardHost);
    const ac = new AbortController();

    const result = await track(
      dashboardHost,
      db,
      "scope-snapshot",
      "run-snap-1",
      "agenthaul_phone_snapshot",
      ac.signal,
      true,
      () => {},
      async () => {
        const obs = dashboardHost.observer.getStore();
        obs?.machine("freestyle", "source-phone-1", false);
        obs?.admit("freestyle");
        return { isError: true, content: [{ type: "text", text: "validator failed" }] };
      },
    );

    expect(result.isError).toBe(true);
    const saved = store.list().find((r) => r.id === "run-snap-1");
    expect(saved?.machine).toBe("source-phone-1");
    expect(saved?.owned).toBe(false);
    expect(saved?.provider).toBe("freestyle");
  });
});
