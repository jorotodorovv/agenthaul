import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckConfig, Ctx } from "../config.js";
import { raceAbort, raceResource, throwIfAborted } from "../core/abort.js";
import { resolveCacheEnv, type TurboCacheConfig } from "../core/cache.js";
import { acquire, destroyEphemeral, isPersistent, type Machine } from "../core/machine.js";
import { normalizeMachineSpecs } from "../core/routing.js";
import { MACHINE_QUEUE, takeLease, type Lease } from "../core/lease.js";
import { repoName, uploadTree } from "../core/workspace.js";
import type { SyncOptions } from "../core/sync.js";
import { exportsFor, quote } from "../core/shell.js";
import { log, seconds } from "../core/log.js";

export { MACHINE_QUEUE };

const LOCKFILES = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;
const MAX_RUN_OUTPUT_BYTES = 16_384;

export interface CheckStepResult {
  name: string;
  ok: boolean;
  ms: number;
}

export interface CheckRunResult {
  /** 1-based iteration number. */
  run: number;
  /** Whether every step in this iteration passed. */
  ok: boolean;
  /** Wall-clock duration of this iteration in milliseconds. */
  ms: number;
  /** Per-step outcomes for this iteration. */
  steps: CheckStepResult[];
  /** Captured combined output from the steps in this iteration (tail-bounded). */
  output: string;
  /** Directory holding the raw step log files for this iteration. */
  logsDir: string;
}

export interface CheckStepSummary {
  name: string;
  passed: number;
  failed: number;
  total: number;
  /** Ratio in [0, 1] (`passed / total`). */
  passRate: number;
  /** Percentage in [0, 100], rounded to 1 decimal place. */
  passRatePercent: number;
  /** True when this step both passed and failed across iterations. */
  flaky: boolean;
  /** Average step duration in milliseconds across executed iterations. */
  avgMs: number;
}

export type CheckFlakeStatus = "passed" | "failed" | "flaky";

export interface CheckSummary {
  /** Requested repeat count. */
  repeat: number;
  /** Number of executed runs. */
  total: number;
  /** Number of passing runs. */
  passed: number;
  /** Number of failing runs. */
  failed: number;
  /** Ratio in [0, 1] (`passed / total`). */
  passRate: number;
  /** Percentage in [0, 100], rounded to 1 decimal place. */
  passRatePercent: number;
  /** True when some runs passed and some runs failed (`passed > 0 && failed > 0`). */
  flaky: boolean;
  /** Overall classification: all passed, all failed, or flaky. */
  status: CheckFlakeStatus;
  /** Whether flaky runs cause overall failure (`ok: false`). */
  failOnFlaky: boolean;
  /** Total wall-clock duration across the check in milliseconds. */
  ms: number;
  /** Per-step pass rate and flake breakdown across executed runs. */
  steps: CheckStepSummary[];
  /** Per-run detailed results. */
  runs: CheckRunResult[];
}

export interface CheckOptions {
  sync?: SyncOptions;
  logsDir?: string;
  cache?: TurboCacheConfig;
  /** Number of times to execute the selected check steps (default 1). */
  repeat?: number;
  /** Fail when flaky (some runs passed and some failed). Default true; set false to allow eventual pass when at least one run passes. */
  failOnFlaky?: boolean;
  onOutput?: (text: string) => void;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  onMachine?: (machine: Machine) => void;
}

export interface CheckResult {
  ok: boolean;
  steps: CheckStepResult[];
  logs: string;
  summary: CheckSummary;
}

/** `~/x` → `<home>/x`, for paths in env values. */
export function expandHome(env: Record<string, string>, home: string): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.startsWith("~/") ? `${home}/${v.slice(2)}` : v]));
}

export function pickSteps(config: CheckConfig, requested: readonly string[]): string[] {
  const names = Object.keys(config.steps);
  const steps = requested.length ? [...requested] : (config.defaultSteps ?? names);
  const unknown = steps.filter((s) => !names.includes(s));
  if (unknown.length) throw new Error(`Unknown step: ${unknown.join(", ")} (use: ${names.join(" ")})`);
  return steps;
}

export function statusLine(name: string, ok: boolean, ms: number): string {
  return `${name.padEnd(10)} ${(ok ? "ok" : "FAILED").padEnd(6)} ${seconds(ms).padStart(5)}`;
}

export function tail(text: string, lines: number): string[] {
  return text.trimEnd().split("\n").slice(-lines);
}

function validateRepeat(repeat: number): number {
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error(`Invalid repeat: "${repeat}" (expected a positive integer).`);
  }
  return repeat;
}

function roundPercent(ratio: number): number {
  return Math.round(ratio * 1000) / 10;
}

function formatPassRate(passRatePercent: number): string {
  return Number.isInteger(passRatePercent) ? `${passRatePercent}%` : `${passRatePercent.toFixed(1)}%`;
}

function combineStepOutputs(entries: readonly { name: string; text: string }[], maxBytes = MAX_RUN_OUTPUT_BYTES): string {
  const nonEmpty = entries
    .map(({ name, text }) => ({ name, text: text.trimEnd() }))
    .filter((e) => e.text.length > 0);
  const first = nonEmpty[0];
  if (!first) return "";
  const combined =
    entries.length === 1
      ? first.text
      : nonEmpty.map((e) => `[${e.name}]\n${e.text}`).join("\n\n");
  const buf = Buffer.from(combined, "utf8");
  if (buf.byteLength <= maxBytes) return combined;
  let start = buf.byteLength - maxBytes;
  // Avoid splitting a multi-byte UTF-8 sequence.
  while (start < buf.byteLength) {
    const byte = buf[start];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    start++;
  }
  return `... (truncated)\n${buf.subarray(start).toString("utf8")}`;
}

export function summarizeCheckRuns(
  runs: readonly CheckRunResult[],
  options: { repeat: number; failOnFlaky: boolean; ms: number },
): CheckSummary {
  const total = runs.length;
  const passed = runs.filter((r) => r.ok).length;
  const failed = total - passed;
  const passRate = total > 0 ? passed / total : 0;
  const passRatePercent = roundPercent(passRate);
  const flaky = passed > 0 && failed > 0;
  const status: CheckFlakeStatus = total > 0 && failed === 0 ? "passed" : passed === 0 ? "failed" : "flaky";

  const stepMap = new Map<string, { passed: number; failed: number; totalMs: number }>();
  for (const run of runs) {
    for (const step of run.steps) {
      let agg = stepMap.get(step.name);
      if (!agg) {
        agg = { passed: 0, failed: 0, totalMs: 0 };
        stepMap.set(step.name, agg);
      }
      if (step.ok) agg.passed += 1;
      else agg.failed += 1;
      agg.totalMs += step.ms;
    }
  }

  const steps: CheckStepSummary[] = [...stepMap.entries()].map(([name, agg]) => {
    const stepTotal = agg.passed + agg.failed;
    const stepRate = stepTotal > 0 ? agg.passed / stepTotal : 0;
    return {
      name,
      passed: agg.passed,
      failed: agg.failed,
      total: stepTotal,
      passRate: stepRate,
      passRatePercent: roundPercent(stepRate),
      flaky: agg.passed > 0 && agg.failed > 0,
      avgMs: stepTotal > 0 ? Math.round(agg.totalMs / stepTotal) : 0,
    };
  });

  return {
    repeat: options.repeat,
    total,
    passed,
    failed,
    passRate,
    passRatePercent,
    flaky,
    status,
    failOnFlaky: options.failOnFlaky,
    ms: options.ms,
    steps,
    runs: [...runs],
  };
}

function isCheckOk(summary: CheckSummary): boolean {
  if (summary.total === 0 || summary.passed === 0) return false;
  if (summary.flaky) return !summary.failOnFlaky;
  return true;
}

/** Format a concise human-readable pass-rate and flake summary table. */
export function formatCheckSummary(summary: CheckSummary): string {
  const runCountLabel =
    summary.total < summary.repeat
      ? `${summary.total}/${summary.repeat} runs`
      : `${summary.total} ${summary.total === 1 ? "run" : "runs"}`;
  const statusLabel = summary.status.toUpperCase();
  const allowedNote = summary.flaky && !summary.failOnFlaky ? ", allowed by --fail-on-flaky=false" : "";
  const lines: string[] = [
    `Flake summary (${runCountLabel})`,
    `Status     ${statusLabel} (${summary.passed}/${summary.total} passed, ${formatPassRate(summary.passRatePercent)} pass rate${allowedNote})`,
  ];

  if (summary.runs.length > 0) {
    lines.push("Run   Result  Duration");
    for (const run of summary.runs) {
      lines.push(
        `${String(run.run).padEnd(5)} ${(run.ok ? "ok" : "FAILED").padEnd(7)} ${seconds(run.ms).padStart(8)}`,
      );
    }
  }

  if (summary.steps.length > 0) {
    const nameWidth = Math.max(10, ...summary.steps.map((s) => s.name.length));
    lines.push(
      `${"Step".padEnd(nameWidth)}  ${"Passed".padEnd(6)}  ${"Failed".padEnd(6)}  ${"Pass Rate".padEnd(9)}  ${"Avg".padStart(5)}  Status`,
    );
    for (const step of summary.steps) {
      const stepStatus = step.flaky ? "FLAKY" : step.failed === 0 ? "ok" : "FAILED";
      lines.push(
        `${step.name.padEnd(nameWidth)}  ${`${step.passed}/${step.total}`.padEnd(6)}  ${`${step.failed}/${step.total}`.padEnd(6)}  ${formatPassRate(step.passRatePercent).padEnd(9)}  ${seconds(step.avgMs).padStart(5)}  ${stepStatus}`,
      );
    }
  }

  return lines.join("\n");
}

function setupDigest(root: string, setupScript: string): { hash: string; hasPackageJson: boolean } {
  const h = createHash("sha256");
  h.update(setupScript);
  let hasPackageJson = false;
  for (const name of LOCKFILES) {
    const full = join(root, name);
    if (!existsSync(full)) continue;
    if (name === "package.json") hasPackageJson = true;
    h.update("\0");
    h.update(name);
    h.update("\0");
    h.update(readFileSync(full));
  }
  return { hash: h.digest("hex"), hasPackageJson };
}

/**
 * Run the repo's checks on the check machine: one line per step, the failing log's tail, and a
 * non-zero result when any step fails. Every step runs even when an earlier one fails; a failing
 * setup stops the run. When `repeat > 1`, runs the selected steps N times and computes pass-rate
 * and flake classification evidence.
 */
export async function runCheck(
  config: CheckConfig,
  ctx: Ctx,
  requested: readonly string[],
  options: CheckOptions = {},
): Promise<CheckResult> {
  const { signal, onMachine, onProgress } = options;
  throwIfAborted(signal);
  const repeat = options.repeat === undefined ? 1 : validateRepeat(options.repeat);
  const failOnFlaky = options.failOnFlaky ?? true;
  const writeOut = options.onOutput ?? ((text: string) => process.stdout.write(text));
  const steps = pickSteps(config, requested);
  const timeoutMinutes = config.timeoutMinutes ?? 30;
  const logs = options.logsDir ?? mkdtempSync(join(tmpdir(), "agenthaul-check-"));
  mkdirSync(logs, { recursive: true });
  const started = Date.now();
  const cacheEnv = resolveCacheEnv(options.cache, { env: ctx.env });
  const forwarded: Record<string, string> = {};
  for (const name of config.forwardEnv ?? []) {
    const value = ctx.env(name);
    if (value !== undefined) forwarded[name] = value;
  }

  const defaultLifetime = Math.max(timeoutMinutes + 15, 30);
  const machineSpecs = normalizeMachineSpecs(config.machine).map((s) =>
    isPersistent(s) ? s : { ...s, lifetimeMinutes: s.lifetimeMinutes ?? defaultLifetime },
  );
  let machine: Machine | undefined;
  let lease: Lease | undefined;
  let remoteWorkUnclean = false;
  let destroyError: Error | undefined;
  let setupStep: CheckStepResult | undefined;
  const runs: CheckRunResult[] = [];
  let result: CheckResult = {
    ok: false,
    steps: [],
    logs,
    summary: summarizeCheckRuns([], { repeat, failOnFlaky, ms: 0 }),
  };
  const runSettled = async <T>(promise: Promise<T>, activeSignal: AbortSignal | undefined): Promise<T> => {
    try {
      return await raceAbort(promise, activeSignal);
    } catch (error) {
      if (activeSignal?.aborted) {
        let settled = false;
        await raceAbort(
          promise.then(() => { settled = true; }, () => { settled = true; }),
          AbortSignal.timeout(5_000),
        ).catch(() => undefined);
        if (!settled) remoteWorkUnclean = true;
      }
      throw error;
    }
  };
  try {
    machine = await raceResource(
      acquire(machineSpecs, "check", {
        queueName: MACHINE_QUEUE,
        estimatedMinutes: timeoutMinutes,
        ...(signal !== undefined ? { signal } : {}),
      }),
      signal,
      (m) => (m.owned ? destroyEphemeral(m, "check abort") : m.close()),
    );
    onMachine?.(machine);
    const selectedSpec = machine.spec ?? normalizeMachineSpecs(config.machine)[0];
    if (selectedSpec && isPersistent(selectedSpec) && selectedSpec.queue !== false) {
      lease = await takeLease(machine, MACHINE_QUEUE, {
        leaseMinutes: timeoutMinutes + 5,
        ...(signal !== undefined ? { signal } : {}),
        ...(onProgress !== undefined ? { onProgress } : {}),
      });
    }
    const workSignals = [signal, lease?.signal].filter((s): s is AbortSignal => s !== undefined);
    const workSignal = workSignals.length === 0 ? undefined : workSignals.length === 1 ? workSignals[0] : AbortSignal.any(workSignals);
    const leaseFence = lease ? { name: lease.name, token: lease.token } : undefined;
    throwIfAborted(workSignal);
    onProgress?.(`Uploading workspace to ${machine.id}...`);
    const ws = await runSettled(uploadTree(machine, ctx.root, options.sync), workSignal);
    const readyMsg = `Machine ${machine.id} ready in ${seconds(Date.now() - started)} (${ws.files} files, ${(ws.bytes / 1048576).toFixed(1)} MB)`;
    log(readyMsg);
    onProgress?.(readyMsg);

    const activeMachine = machine;
    const baseEnv = { CI: "1", ...cacheEnv, ...expandHome(config.env ?? {}, ws.home), ...forwarded };
    const deadline = started + timeoutMinutes * 60_000;

    interface StepOutcome {
      name: string;
      ok: boolean;
      ms: number;
      timedOut: boolean;
      file: string;
      text: string;
    }

    const executeStep = async (
      name: string,
      script: string,
      stepLogsDir: string,
      runIndex?: number,
    ): Promise<StepOutcome> => {
      throwIfAborted(workSignal);
      const label = runIndex !== undefined && repeat > 1 ? `Run ${runIndex}/${repeat}: running ${name}...` : `Running ${name}...`;
      onProgress?.(label);
      const file = join(stepLogsDir, `${name}.log`);
      appendFileSync(file, "");
      const lines: string[] = [];
      const env =
        runIndex !== undefined && repeat > 1
          ? { ...baseEnv, AGENTHAUL_CHECK_RUN: String(runIndex), AGENTHAUL_CHECK_REPEAT: String(repeat) }
          : baseEnv;
      const jobPrefix = runIndex !== undefined && repeat > 1 ? `check-r${runIndex}-${name}` : `check-${name}`;
      const t = Date.now();
      const r = await activeMachine.job(`${exportsFor(env)} cd ${quote(ws.dir)} && { ${script}\n} 2>&1`, {
        name: `${jobPrefix}-${Date.now()}`,
        timeoutMs: Math.max(60_000, deadline - Date.now()),
        onLine: (line) => {
          lines.push(line);
          appendFileSync(file, `${line}\n`);
        },
        ...(workSignal !== undefined ? { signal: workSignal } : {}),
        ...(leaseFence !== undefined ? { lease: leaseFence } : {}),
        onUncleanAbort: () => {
          remoteWorkUnclean = true;
        },
      });
      return {
        name,
        ok: r.code === 0 && !r.timedOut,
        ms: Date.now() - t,
        timedOut: r.timedOut,
        file,
        text: lines.join("\n"),
      };
    };

    const reportStep = (o: StepOutcome, target: CheckStepResult[]): void => {
      target.push({ name: o.name, ok: o.ok, ms: o.ms });
      writeOut(`${statusLine(o.name, o.ok, o.ms)}${o.timedOut ? " (timed out)" : ""}\n`);
      if (!o.ok) {
        for (const line of tail(o.text, config.tailLines ?? 30)) {
          writeOut(`    ${line}\n`);
        }
      }
    };

    let setupFailed = false;
    if (config.setup) {
      const { hash, hasPackageJson } = setupDigest(ctx.root, config.setup);
      const setupMarker = `${ws.home}/.agenthaul/manifests/${repoName(ctx.root)}.setup`;
      const checkCmd = hasPackageJson
        ? `test -d ${quote(`${ws.dir}/node_modules`)} && cat ${quote(setupMarker)} 2>/dev/null || true`
        : `cat ${quote(setupMarker)} 2>/dev/null || true`;
      const current = (await runSettled(activeMachine.sh(checkCmd), workSignal)).stdout.trim();
      if (current === hash) {
        setupStep = { name: "setup", ok: true, ms: 0 };
        writeOut(`${statusLine("setup", true, 0)} (cached)\n`);
      } else {
        const outcome = await executeStep("setup", config.setup, logs);
        const setupSteps: CheckStepResult[] = [];
        reportStep(outcome, setupSteps);
        setupStep = setupSteps[0];
        if (!outcome.ok) {
          await activeMachine.sh(`rm -f ${quote(setupMarker)}`).catch(() => undefined);
          setupFailed = true;
          runs.push({
            run: 1,
            ok: false,
            ms: outcome.ms,
            steps: setupSteps,
            output: combineStepOutputs([{ name: "setup", text: outcome.text }]),
            logsDir: logs,
          });
        } else {
          await activeMachine.write(setupMarker, hash);
        }
      }
    }

    if (!setupFailed) {
      for (let runIndex = 1; runIndex <= repeat; runIndex++) {
        throwIfAborted(workSignal);
        const runLogsDir = repeat > 1 ? join(logs, `run-${runIndex}`) : logs;
        mkdirSync(runLogsDir, { recursive: true });
        if (repeat > 1) {
          writeOut(`${runIndex > 1 || setupStep ? "\n" : ""}Run ${runIndex}/${repeat}\n`);
        }
        const runStarted = Date.now();
        const runSteps: CheckStepResult[] = [];
        const stepOutputs: { name: string; text: string }[] = [];

        if (config.parallel && steps.length > 1) {
          const outcomes = await Promise.all(
            steps.flatMap((step) => {
              const script = config.steps[step];
              return script !== undefined ? [executeStep(step, script, runLogsDir, runIndex)] : [];
            }),
          );
          for (const o of outcomes) {
            reportStep(o, runSteps);
            stepOutputs.push({ name: o.name, text: o.text });
          }
        } else {
          for (const step of steps) {
            const script = config.steps[step];
            if (script === undefined) continue;
            const o = await executeStep(step, script, runLogsDir, runIndex);
            reportStep(o, runSteps);
            stepOutputs.push({ name: o.name, text: o.text });
          }
        }

        runs.push({
          run: runIndex,
          ok: runSteps.every((s) => s.ok),
          ms: Date.now() - runStarted,
          steps: runSteps,
          output: combineStepOutputs(stepOutputs),
          logsDir: runLogsDir,
        });
      }
    }

    const summary = summarizeCheckRuns(runs, { repeat, failOnFlaky, ms: Date.now() - started });
    const ok = isCheckOk(summary);
    const finalSteps: CheckStepResult[] = setupFailed
      ? (setupStep ? [setupStep] : [])
      : [...(setupStep ? [setupStep] : []), ...(runs.at(-1)?.steps ?? [])];
    if (repeat > 1) {
      writeOut(`\n${formatCheckSummary(summary)}\n`);
    }
    result = { ok, steps: finalSteps, logs, summary };
  } finally {
    if (remoteWorkUnclean) lease?.abandon();
    else await lease?.release();
    if (machine) {
      if (machine.owned) {
        const cleanup = await destroyEphemeral(machine, "check");
        if (!cleanup.ok) {
          destroyError = cleanup.error instanceof Error ? cleanup.error : new Error(String(cleanup.error));
        }
      } else {
        await machine.close();
      }
    }
    log(`total ${seconds(Date.now() - started)}, logs: ${logs}`);
  }
  if (destroyError) throw destroyError;
  return result;
}
