import { describe, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, type CheckConfig } from "../src/config.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  createRollingTail,
  formatCheckSummary,
  runCheck,
  summarizeCheckRuns,
  type CheckRunResult,
  type CheckSummary,
} from "../src/presets/check.js";
import { connectMcp, gitRepo, localProvider, tempDir } from "./helpers.js";

const CLI_PATH = join(import.meta.dir, "../src/cli.ts");
const HELPERS_URL = new URL("./helpers.ts", import.meta.url).href;

function flakyScript(counterFile: string, failRuns: readonly number[]): string {
  const checks = failRuns.map((n) => `[ "$c" -eq ${n} ]`).join(" || ");
  return [
    `c=0`,
    `if [ -f ${JSON.stringify(counterFile)} ]; then c=$(cat ${JSON.stringify(counterFile)}); fi`,
    `c=$((c + 1))`,
    `echo "$c" > ${JSON.stringify(counterFile)}`,
    `if ${checks}; then echo "attempt-$c-failed"; exit 1; fi`,
    `echo "attempt-$c-passed"`,
  ].join("; ");
}

function makeCliRepo(steps: Record<string, string>, home: string): string {
  const config = `
    import { localProvider } from ${JSON.stringify(HELPERS_URL)};
    const provider = localProvider(${JSON.stringify(home)});
    export default {
      check: {
        machine: { provider, persistent: { name: "local" }, queue: false },
        steps: ${JSON.stringify(steps)},
      },
    };
  `;
  return gitRepo({ "README.md": "hello\n", "agenthaul.config.mjs": config });
}

function runCliCheck(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_PATH, "check", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      AGENTHAUL_AUTO_REAP: "0",
      AGENTHAUL_USAGE_LEDGER: join(tempDir("agenthaul-flake-ledger-"), "usage.jsonl"),
    },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe("check flake summary helpers", () => {
  test("computes pass rate, flaky classification, and formats human table", () => {
    const runs: CheckRunResult[] = [
      {
        run: 1,
        ok: false,
        ms: 1200,
        steps: [
          { name: "lint", ok: true, ms: 200 },
          { name: "test", ok: false, ms: 1000 },
        ],
        output: "[lint]\nlint ok\n\n[test]\nboom",
        logsDir: "/tmp/run-1",
      },
      {
        run: 2,
        ok: true,
        ms: 1400,
        steps: [
          { name: "lint", ok: true, ms: 200 },
          { name: "test", ok: true, ms: 1200 },
        ],
        output: "[lint]\nlint ok\n\n[test]\npass",
        logsDir: "/tmp/run-2",
      },
      {
        run: 3,
        ok: true,
        ms: 1300,
        steps: [
          { name: "lint", ok: true, ms: 200 },
          { name: "test", ok: true, ms: 1100 },
        ],
        output: "[lint]\nlint ok\n\n[test]\npass",
        logsDir: "/tmp/run-3",
      },
    ];

    const summary = summarizeCheckRuns(runs, { repeat: 3, failOnFlaky: true, ms: 3900 });
    expect(summary.total).toBe(3);
    expect(summary.passed).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.passRate).toBeCloseTo(2 / 3);
    expect(summary.passRatePercent).toBe(66.7);
    expect(summary.flaky).toBe(true);
    expect(summary.status).toBe("flaky");
    expect(summary.steps).toEqual([
      { name: "lint", passed: 3, failed: 0, total: 3, passRate: 1, passRatePercent: 100, flaky: false, avgMs: 200 },
      { name: "test", passed: 2, failed: 1, total: 3, passRate: 2 / 3, passRatePercent: 66.7, flaky: true, avgMs: 1100 },
    ]);

    const table = formatCheckSummary(summary);
    expect(table).toContain("Flake summary (3 runs)");
    expect(table).toContain("FLAKY (2/3 passed, 66.7% pass rate)");
    expect(table).toContain("Run   Result  Duration");
    expect(table).toContain("Step");
    expect(table).toContain("Pass Rate");
    expect(table).toContain("lint");
    expect(table).toContain("100%");
    expect(table).toContain("test");
    expect(table).toContain("66.7%");
  });

  test("createRollingTail copies retained slices into fresh backing buffers so oversized lines are not pinned", () => {
    const bound = 16_384;
    const rolling = createRollingTail(bound);
    rolling.pushLine(`${"X".repeat(256 * 1024)}TAIL_MARKER`);
    expect(rolling.isTruncated()).toBe(true);
    expect(rolling.retainedBufferBytes()).toBeLessThanOrEqual(bound);
    expect(rolling.toString().endsWith("TAIL_MARKER")).toBe(true);

    // Partial head trim after pushing a smaller trailing line also copies into a bounded backing buffer.
    rolling.pushLine("END_LINE");
    expect(rolling.retainedBufferBytes()).toBeLessThanOrEqual(bound + 64);
    expect(rolling.toString().endsWith("TAIL_MARKER\nEND_LINE")).toBe(true);
  });
});

describe("runCheck flake mode", () => {
  test("repeat N all-pass reports 100% pass rate, non-flaky, and per-run evidence", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    let captured = "";

    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: { test: 'echo "run-$AGENTHAUL_CHECK_RUN-of-$AGENTHAUL_CHECK_REPEAT-ok"' },
    };

    const res = await runCheck(config, makeCtx(root), [], {
      logsDir,
      repeat: 3,
      onOutput: (chunk) => {
        captured += chunk;
      },
    });

    expect(res.ok).toBe(true);
    expect(res.summary.repeat).toBe(3);
    expect(res.summary.total).toBe(3);
    expect(res.summary.passed).toBe(3);
    expect(res.summary.failed).toBe(0);
    expect(res.summary.passRate).toBe(1);
    expect(res.summary.passRatePercent).toBe(100);
    expect(res.summary.flaky).toBe(false);
    expect(res.summary.status).toBe("passed");
    expect(res.summary.failOnFlaky).toBe(true);
    expect(res.summary.runs).toHaveLength(3);

    for (let i = 0; i < 3; i++) {
      const run = res.summary.runs[i]!;
      expect(run.run).toBe(i + 1);
      expect(run.ok).toBe(true);
      expect(run.ms).toBeGreaterThanOrEqual(0);
      expect(run.output).toBe(`run-${i + 1}-of-3-ok`);
      expect(existsSync(join(run.logsDir, "test.log"))).toBe(true);
      expect(readFileSync(join(run.logsDir, "test.log"), "utf8")).toContain(`run-${i + 1}-of-3-ok`);
    }

    expect(captured).toContain("Run 1/3");
    expect(captured).toContain("Run 2/3");
    expect(captured).toContain("Run 3/3");
    expect(captured).toContain("Flake summary (3 runs)");
    expect(captured).toContain("PASSED (3/3 passed, 100% pass rate)");
  });

  test("repeat N all-fail reports 0% pass rate, non-flaky, and fails regardless of failOnFlaky", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);

    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: { test: 'echo "always-fails-$AGENTHAUL_CHECK_RUN"; exit 1' },
    };

    for (const failOnFlaky of [true, false]) {
      let captured = "";
      const res = await runCheck(config, makeCtx(root), [], {
        logsDir: tempDir(),
        repeat: 3,
        failOnFlaky,
        onOutput: (chunk) => {
          captured += chunk;
        },
      });

      expect(res.ok).toBe(false);
      expect(res.summary.total).toBe(3);
      expect(res.summary.passed).toBe(0);
      expect(res.summary.failed).toBe(3);
      expect(res.summary.passRate).toBe(0);
      expect(res.summary.passRatePercent).toBe(0);
      expect(res.summary.flaky).toBe(false);
      expect(res.summary.status).toBe("failed");
      expect(res.summary.runs.map((r) => r.ok)).toEqual([false, false, false]);
      expect(res.summary.runs[0]!.output).toContain("always-fails-1");
      expect(res.summary.runs[2]!.output).toContain("always-fails-3");
      expect(captured).toContain("FAILED (0/3 passed, 0% pass rate)");
    }
  });

  test("repeat N flaky run fails with failOnFlaky=true even when later runs pass, and passes when failOnFlaky=false", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);

    const runScenario = async (failOnFlaky: boolean) => {
      const counter = join(tempDir(), "counter.txt");
      const config: CheckConfig = {
        machine: { provider, persistent: { name: "local" }, queue: false },
        steps: {
          lint: "echo lint-ok",
          test: flakyScript(counter, [1]),
        },
      };
      let captured = "";
      const res = await runCheck(config, makeCtx(root), [], {
        logsDir: tempDir(),
        repeat: 3,
        failOnFlaky,
        onOutput: (chunk) => {
          captured += chunk;
        },
      });
      return { res, captured };
    };

    const strict = await runScenario(true);
    expect(strict.res.ok).toBe(false);
    expect(strict.res.summary.flaky).toBe(true);
    expect(strict.res.summary.status).toBe("flaky");
    expect(strict.res.summary.failOnFlaky).toBe(true);
    expect(strict.res.summary.passed).toBe(2);
    expect(strict.res.summary.failed).toBe(1);
    expect(strict.res.summary.passRate).toBeCloseTo(2 / 3);
    expect(strict.res.summary.passRatePercent).toBe(66.7);
    expect(strict.res.summary.runs.map((r) => r.ok)).toEqual([false, true, true]);
    expect(strict.res.summary.runs[0]!.output).toContain("attempt-1-failed");
    expect(strict.res.summary.runs[1]!.output).toContain("attempt-2-passed");
    expect(strict.res.summary.runs[2]!.output).toContain("attempt-3-passed");
    expect(strict.res.summary.steps.find((s) => s.name === "lint")).toMatchObject({
      passed: 3,
      failed: 0,
      passRate: 1,
      passRatePercent: 100,
      flaky: false,
    });
    expect(strict.res.summary.steps.find((s) => s.name === "test")).toMatchObject({
      passed: 2,
      failed: 1,
      passRatePercent: 66.7,
      flaky: true,
    });
    expect(strict.captured).toContain("FLAKY (2/3 passed, 66.7% pass rate)");

    const lenient = await runScenario(false);
    expect(lenient.res.ok).toBe(true);
    expect(lenient.res.summary.flaky).toBe(true);
    expect(lenient.res.summary.status).toBe("flaky");
    expect(lenient.res.summary.failOnFlaky).toBe(false);
    expect(lenient.res.summary.passed).toBe(2);
    expect(lenient.res.summary.failed).toBe(1);
    expect(lenient.captured).toContain("allowed by --fail-on-flaky=false");
  });

  test("validates repeat before acquiring a machine and stops cleanly when setup fails", async () => {
    const root = gitRepo({ "a.txt": "1" });
    let acquired = 0;
    const provider = {
      ...localProvider(tempDir()),
      async lookup(input: { id?: string; name?: string }) {
        acquired += 1;
        return { id: input.id ?? input.name ?? "local", state: "running" as const };
      },
    };
    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: { test: "true" },
    };

    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(runCheck(config, makeCtx(root), [], { repeat: bad })).rejects.toThrow(/positive integer/);
    }
    expect(acquired).toBe(0);

    const setupFailConfig: CheckConfig = {
      machine: { provider: localProvider(tempDir()), persistent: { name: "local" }, queue: false },
      setup: 'echo "setup boom"; exit 1',
      steps: { test: "echo should-not-run" },
    };
    const failed = await runCheck(setupFailConfig, makeCtx(root), [], { logsDir: tempDir(), repeat: 3, onOutput: () => {} });
    expect(failed.ok).toBe(false);
    expect(failed.summary.repeat).toBe(3);
    expect(failed.summary.total).toBe(1);
    expect(failed.summary.passed).toBe(0);
    expect(failed.summary.failed).toBe(1);
    expect(failed.summary.flaky).toBe(false);
    expect(failed.summary.status).toBe("failed");
    expect(failed.summary.runs[0]!.output).toContain("setup boom");
  });

  test("bounds in-memory summary output while preserving complete disk logs and full tailLines on failure", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    let captured = "";

    // Emit a single >20 KiB line followed by 250 numbered lines (~25 KiB, > 16 KiB rolling cap) and fail so tailLines=200 reads from disk.
    const script = [
      `${JSON.stringify(process.execPath)} -e 'process.stdout.write("A".repeat(20000) + "\\n"); for (let i = 1; i <= 250; i++) console.log("line-" + i + "-" + "x".repeat(80));'`,
      `exit 1`,
    ].join("; ");

    const res = await runCheck(
      {
        machine: { provider, persistent: { name: "local" }, queue: false },
        steps: { test: script },
        tailLines: 200,
      },
      makeCtx(root),
      [],
      {
        logsDir,
        repeat: 1,
        onOutput: (chunk) => {
          captured += chunk;
        },
      },
    );

    expect(res.ok).toBe(false);
    const run = res.summary.runs[0]!;
    // Summary output is bounded and marked truncated, ending with the tail.
    expect(run.output.startsWith("... (truncated)\n")).toBe(true);
    expect(Buffer.byteLength(run.output, "utf8")).toBeLessThanOrEqual(16_384 + 32);
    expect(run.output).toContain("line-250-");
    expect(run.output).not.toContain("line-1-");

    // Complete log file on disk retains the initial huge line and all 250 numbered lines.
    const diskLog = readFileSync(join(run.logsDir, "test.log"), "utf8");
    expect(diskLog).toContain("A".repeat(20_000));
    expect(diskLog).toContain("line-1-");
    expect(diskLog).toContain("line-250-");

    // Failure tail printed to output honors tailLines=200 from disk even though >16 KiB!
    expect(captured).toContain("    line-51-");
    expect(captured).toContain("    line-250-");
    expect(captured).not.toContain("    line-50-");
  });

  test("gives each repeated run a fresh per-run timeout budget and scales ephemeral lifetimeMinutes to cover all runs", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const base = localProvider(home);
    const seenLifetimes: (number | undefined)[] = [];
    const ephemeralProvider = {
      ...base,
      async create(input: Parameters<typeof base.create>[0]) {
        seenLifetimes.push(input.lifetimeMinutes);
        return base.create(input);
      },
    };

    // With timeoutMinutes = 5 (300s >> 60s minStepTimeoutMs floor) and repeat = 3, advance the clock
    // by 2 minutes after each run (4 minutes total elapsed before run 3 starts). A shared deadline
    // would decay to ~180s on run 2 and 60s on run 3, whereas a per-run budget gives every run ~300s.
    const seenJobTimeouts: number[] = [];
    let fakeNow = Date.parse("2027-01-01T00:00:00.000Z");
    setSystemTime(fakeNow);
    let res: Awaited<ReturnType<typeof runCheck>>;
    try {
      res = await runCheck(
        {
          machine: { provider: ephemeralProvider, lifetimeMinutes: 10 },
          timeoutMinutes: 5,
          steps: { test: 'echo "ok-$AGENTHAUL_CHECK_RUN"' },
        },
        makeCtx(root),
        [],
        {
          logsDir: tempDir(),
          repeat: 3,
          onOutput: () => {},
          onMachine: (m) => {
            const origJob = m.job.bind(m);
            m.job = (async (script, opts) => {
              if (opts?.name?.startsWith("check-r") && opts.timeoutMs !== undefined) {
                seenJobTimeouts.push(opts.timeoutMs);
              }
              const out = await origJob(script, opts);
              if (opts?.name?.startsWith("check-r")) {
                fakeNow += 120_000;
                setSystemTime(fakeNow);
              }
              return out;
            }) as typeof m.job;
          },
        },
      );
    } finally {
      setSystemTime();
    }

    expect(res.ok).toBe(true);
    expect(res.summary.passed).toBe(3);
    expect(res.summary.failed).toBe(0);
    expect(res.summary.flaky).toBe(false);
    expect(seenJobTimeouts).toHaveLength(3);
    // Every run gets nearly the full 5-minute (300,000 ms) budget rather than decaying toward the 60s floor.
    for (const t of seenJobTimeouts) {
      expect(t).toBeGreaterThanOrEqual(290_000);
    }
    // Ephemeral lifetime must cover the full repeated batch (at least defaultLifetime >= 30).
    expect(seenLifetimes[0]).toBeGreaterThanOrEqual(30);

    // Also verify large repeat scales explicit single-run lifetimeMinutes above batch budget.
    seenLifetimes.length = 0;
    const scaled = await runCheck(
      {
        machine: { provider: ephemeralProvider, lifetimeMinutes: 30 },
        timeoutMinutes: 20,
        steps: { test: "echo ok" },
      },
      makeCtx(root),
      [],
      {
        logsDir: tempDir(),
        repeat: 4,
        onOutput: () => {},
      },
    );
    expect(scaled.ok).toBe(true);
    // 20 * 4 + 15 = 95 minutes >= 30 explicit single-run lifetime.
    expect(seenLifetimes[0]).toBe(95);
  }, 15_000);
});

describe("CLI check --repeat, --fail-on-flaky, and --json", () => {
  test("emits valid structured JSON summary on stdout for all-pass, flaky strict, and flaky allowed", () => {
    const home = tempDir();
    const passRepo = makeCliRepo({ test: 'echo "ok-$AGENTHAUL_CHECK_RUN"' }, home);
    const passRun = runCliCheck(passRepo, ["--repeat", "3", "--json"]);
    expect(passRun.status).toBe(0);
    const passJson = JSON.parse(passRun.stdout) as { ok: boolean; logsDir: string; summary: CheckSummary };
    expect(passJson.ok).toBe(true);
    expect(passJson.logsDir).toBeTruthy();
    expect(passJson.summary.status).toBe("passed");
    expect(passJson.summary.flaky).toBe(false);
    expect(passJson.summary.passed).toBe(3);
    expect(passJson.summary.failed).toBe(0);
    expect(passJson.summary.passRate).toBe(1);
    expect(passJson.summary.passRatePercent).toBe(100);
    expect(passJson.summary.runs).toHaveLength(3);
    expect(passJson.summary.runs[0]!.output).toBe("ok-1");

    const counterStrict = join(tempDir(), "strict.count");
    const flakyStrictRepo = makeCliRepo({ test: flakyScript(counterStrict, [1]) }, tempDir());
    const strictRun = runCliCheck(flakyStrictRepo, ["--repeat", "3", "--fail-on-flaky", "--json"]);
    expect(strictRun.status).toBe(1);
    const strictJson = JSON.parse(strictRun.stdout) as { ok: boolean; summary: CheckSummary };
    expect(strictJson.ok).toBe(false);
    expect(strictJson.summary.flaky).toBe(true);
    expect(strictJson.summary.status).toBe("flaky");
    expect(strictJson.summary.failOnFlaky).toBe(true);
    expect(strictJson.summary.passed).toBe(2);
    expect(strictJson.summary.failed).toBe(1);
    expect(strictJson.summary.passRatePercent).toBe(66.7);

    const counterLenient = join(tempDir(), "lenient.count");
    const flakyLenientRepo = makeCliRepo({ test: flakyScript(counterLenient, [2]) }, tempDir());
    const lenientRun = runCliCheck(flakyLenientRepo, ["--repeat", "3", "--fail-on-flaky=false", "--json"]);
    expect(lenientRun.status).toBe(0);
    const lenientJson = JSON.parse(lenientRun.stdout) as { ok: boolean; summary: CheckSummary };
    expect(lenientJson.ok).toBe(true);
    expect(lenientJson.summary.flaky).toBe(true);
    expect(lenientJson.summary.status).toBe("flaky");
    expect(lenientJson.summary.failOnFlaky).toBe(false);
    expect(lenientJson.summary.passed).toBe(2);
    expect(lenientJson.summary.failed).toBe(1);
  });

  test("prints concise pass-rate summary table in human mode and rejects invalid --repeat values", () => {
    const counter = join(tempDir(), "human.count");
    const repo = makeCliRepo({ test: flakyScript(counter, [2]) }, tempDir());
    const res = runCliCheck(repo, ["--repeat", "3"]);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("Run 1/3");
    expect(res.stdout).toContain("Run 2/3");
    expect(res.stdout).toContain("Run 3/3");
    expect(res.stdout).toContain("Flake summary (3 runs)");
    expect(res.stdout).toContain("FLAKY (2/3 passed, 66.7% pass rate)");
    expect(res.stdout).toContain("Pass Rate");

    for (const bad of ["0", "-2", "abc"]) {
      const invalid = runCliCheck(repo, ["--repeat", bad]);
      expect(invalid.status).toBe(1);
      expect(invalid.stdout).toBe("");
      expect(invalid.stderr).toContain("positive integer");
    }
  });
});

describe("MCP agenthaul_check flake mode", () => {
  test("exposes repeat and failOnFlaky and returns structured summary evidence", async () => {
    const root = gitRepo({ "README.md": "hello\n" });
    const home = tempDir();
    const provider = localProvider(home);
    const counter = join(tempDir(), "mcp-flake.count");
    writeFileSync(counter, "0");

    const server = createMcpServer(
      {
        check: {
          machine: { provider, persistent: { name: "local" }, queue: false },
          steps: { test: flakyScript(counter, [1, 4]) },
        },
      },
      makeCtx(root),
      { handleSignals: false },
    );

    const client = await connectMcp(server);
    try {
      const strict = await client.callTool({
        name: "agenthaul_check",
        arguments: { repeat: 3, failOnFlaky: true },
      });
      expect(strict.isError).toBe(true);
      const strictBody = JSON.parse((strict.content as { type: "text"; text: string }[])[0]!.text) as {
        ok: boolean;
        summary: CheckSummary;
      };
      expect(strictBody.ok).toBe(false);
      expect(strictBody.summary.flaky).toBe(true);
      expect(strictBody.summary.passed).toBe(2);
      expect(strictBody.summary.failed).toBe(1);
      expect(strictBody.summary.passRatePercent).toBe(66.7);

      const lenient = await client.callTool({
        name: "agenthaul_check",
        arguments: { repeat: 3, failOnFlaky: false },
      });
      expect(lenient.isError).toBeUndefined();
      const lenientBody = JSON.parse((lenient.content as { type: "text"; text: string }[])[0]!.text) as {
        ok: boolean;
        summary: CheckSummary;
      };
      expect(lenientBody.ok).toBe(true);
      expect(lenientBody.summary.flaky).toBe(true);
      expect(lenientBody.summary.failOnFlaky).toBe(false);

      const invalid = await client.callTool({
        name: "agenthaul_check",
        arguments: { repeat: 0 },
      });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("omits passing run output and caps total failing run output in MCP summary while preserving logsDir", async () => {
    const root = gitRepo({ "README.md": "hello\n" });
    const home = tempDir();
    const provider = localProvider(home);
    const server = createMcpServer(
      {
        check: {
          machine: { provider, persistent: { name: "local" }, queue: false },
          steps: {
            test: [
              'i=1; while [ "$i" -le 180 ]; do echo "run-$AGENTHAUL_CHECK_RUN-line-$i-$(printf %080d 0)"; i=$((i+1)); done',
              'if [ "$AGENTHAUL_CHECK_RUN" -eq 1 ]; then echo "pass-tail"; exit 0; fi',
              'echo "fail-tail-$AGENTHAUL_CHECK_RUN"; exit 1',
            ].join("; "),
          },
        },
      },
      makeCtx(root),
      { handleSignals: false },
    );

    const client = await connectMcp(server);
    try {
      const res = await client.callTool({
        name: "agenthaul_check",
        arguments: { repeat: 5, failOnFlaky: true },
      });
      expect(res.isError).toBe(true);
      const body = JSON.parse((res.content as { type: "text"; text: string }[])[0]!.text) as {
        ok: boolean;
        summary: Omit<CheckSummary, "runs"> & { runs: Array<Omit<CheckRunResult, "output"> & { output?: string }> };
      };
      expect(body.summary.runs).toHaveLength(5);

      // Passing run omits output while keeping logsDir pointing to the full disk log.
      const passingRun = body.summary.runs[0]!;
      expect(passingRun.ok).toBe(true);
      expect(passingRun.output).toBeUndefined();
      expect(existsSync(join(passingRun.logsDir, "test.log"))).toBe(true);

      // Failing runs share a 16 KiB total UTF-8 output budget while keeping logsDir and their failure tails.
      let totalFailingBytes = 0;
      for (const run of body.summary.runs.slice(1)) {
        expect(run.ok).toBe(false);
        expect(existsSync(join(run.logsDir, "test.log"))).toBe(true);
        expect(run.output).toBeDefined();
        expect(run.output).toContain(`fail-tail-${run.run}`);
        totalFailingBytes += Buffer.byteLength(run.output!, "utf8");
      }
      expect(totalFailingBytes).toBeLessThanOrEqual(16_384);
    } finally {
      await client.close();
    }
  });
});
