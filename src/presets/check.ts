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
import {
  DEFAULT_ESTIMATED_MINUTES,
  preflightCost,
  withEffectiveUsagePolicy,
  type CostPreflightEstimate,
  type UsageConfig,
} from "../core/usage.js";
import { repoName, uploadTree } from "../core/workspace.js";
import type { SyncOptions } from "../core/sync.js";
import { exportsFor, quote } from "../core/shell.js";
import { log, seconds } from "../core/log.js";

export { MACHINE_QUEUE };

const LOCKFILES = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;

export interface CheckResult {
  ok: boolean;
  steps: { name: string; ok: boolean; ms: number }[];
  logs: string;
  preflight?: CostPreflightEstimate;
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
 * setup stops the run.
 */
export async function runCheck(
  config: CheckConfig,
  ctx: Ctx,
  requested: readonly string[],
  options: {
    sync?: SyncOptions;
    logsDir?: string;
    cache?: TurboCacheConfig;
    usage?: UsageConfig;
    /** Explicit approval when estimated cost exceeds `usage.confirmAboveUsd` (`--yes` / `--approve-cost`). */
    approveCost?: boolean;
    onOutput?: (text: string) => void;
    onProgress?: (message: string) => void;
    signal?: AbortSignal;
    onMachine?: (machine: Machine) => void;
  } = {},
): Promise<CheckResult> {
  return withEffectiveUsagePolicy(options.usage, async () => {
  const { signal, onMachine, onProgress } = options;
  throwIfAborted(signal);
  const writeOut = options.onOutput ?? ((text: string) => process.stdout.write(text));
  const steps = pickSteps(config, requested);
  const timeoutMinutes = config.timeoutMinutes ?? 30;
  const defaultLifetime = Math.max(timeoutMinutes + 15, 30);
  const machineSpecs = normalizeMachineSpecs(config.machine).map((s) =>
    isPersistent(s) ? s : { ...s, lifetimeMinutes: s.lifetimeMinutes ?? defaultLifetime },
  );
  const primarySpec = machineSpecs[0];
  if (!primarySpec) throw new Error("Missing check machine spec.");
  const preflight = preflightCost({
    provider: primarySpec.provider.name,
    purpose: "check",
    fallbackMinutes: Math.min(timeoutMinutes, DEFAULT_ESTIMATED_MINUTES.check ?? 5),
    ...(options.approveCost !== undefined ? { approved: options.approveCost } : {}),
    ...(options.usage !== undefined ? { config: options.usage } : {}),
  });
  const logs = options.logsDir ?? mkdtempSync(join(tmpdir(), "agenthaul-check-"));
  mkdirSync(logs, { recursive: true });
  const started = Date.now();
  const cacheEnv = resolveCacheEnv(options.cache, { env: ctx.env });
  const forwarded: Record<string, string> = {};
  for (const name of config.forwardEnv ?? []) {
    const value = ctx.env(name);
    if (value !== undefined) forwarded[name] = value;
  }

  let machine: Machine | undefined;
  let lease: Lease | undefined;
  let remoteWorkUnclean = false;
  let destroyError: Error | undefined;
  const results: CheckResult["steps"] = [];
  let effectivePreflight: CostPreflightEstimate = preflight;
  let result: CheckResult = { ok: false, steps: results, logs, preflight: effectivePreflight };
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
        preflight,
        ...(options.usage !== undefined ? { usage: options.usage } : {}),
        ...(options.approveCost !== undefined ? { approveCost: options.approveCost } : {}),
        ...(signal !== undefined ? { signal } : {}),
      }),
      signal,
      (m) => (m.owned ? destroyEphemeral(m, "check abort") : m.close()),
    );
    effectivePreflight = machine.preflight ?? preflight;
    result = { ok: false, steps: results, logs, preflight: effectivePreflight };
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
    const env = { CI: "1", ...cacheEnv, ...expandHome(config.env ?? {}, ws.home), ...forwarded };
    const deadline = started + timeoutMinutes * 60_000;

    interface StepOutcome {
      name: string;
      ok: boolean;
      ms: number;
      timedOut: boolean;
      file: string;
    }

    const executeStep = async (name: string, script: string): Promise<StepOutcome> => {
      throwIfAborted(workSignal);
      onProgress?.(`Running ${name}...`);
      const file = join(logs, `${name}.log`);
      appendFileSync(file, "");
      const t = Date.now();
      const r = await activeMachine.job(`${exportsFor(env)} cd ${quote(ws.dir)} && { ${script}\n} 2>&1`, {
        name: `check-${name}-${Date.now()}`,
        timeoutMs: Math.max(60_000, deadline - Date.now()),
        onLine: (line) => appendFileSync(file, `${line}\n`),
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
      };
    };

    const reportStep = (o: StepOutcome): void => {
      results.push({ name: o.name, ok: o.ok, ms: o.ms });
      writeOut(`${statusLine(o.name, o.ok, o.ms)}${o.timedOut ? " (timed out)" : ""}\n`);
      if (!o.ok) {
        for (const line of tail(readFileSync(o.file, "utf8"), config.tailLines ?? 30)) {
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
        results.push({ name: "setup", ok: true, ms: 0 });
        writeOut(`${statusLine("setup", true, 0)} (cached)\n`);
      } else {
        const outcome = await executeStep("setup", config.setup);
        reportStep(outcome);
        if (!outcome.ok) {
          await activeMachine.sh(`rm -f ${quote(setupMarker)}`).catch(() => undefined);
          setupFailed = true;
          result = { ok: false, steps: results, logs, preflight: effectivePreflight };
        } else {
          await activeMachine.write(setupMarker, hash);
        }
      }
    }

    if (!setupFailed) {
      if (config.parallel && steps.length > 1) {
        const outcomes = await Promise.all(
          steps.flatMap((step) => {
            const script = config.steps[step];
            return script !== undefined ? [executeStep(step, script)] : [];
          }),
        );
        for (const o of outcomes) reportStep(o);
      } else {
        for (const step of steps) {
          const script = config.steps[step];
          if (script !== undefined) reportStep(await executeStep(step, script));
        }
      }
      result = { ok: results.every((s) => s.ok), steps: results, logs, preflight: effectivePreflight };
    }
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
  });
}
