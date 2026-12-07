import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckConfig, Ctx } from "../config.js";
import { acquire, isPersistent, type Machine } from "../core/machine.js";
import { takeLease, type Lease } from "../core/lease.js";
import { uploadTree } from "../core/workspace.js";
import type { SyncOptions } from "../core/sync.js";
import { exportsFor, quote } from "../core/shell.js";
import { log, seconds } from "../core/log.js";

/** Runs on one shared machine wait in this queue, whatever command they are. */
export const MACHINE_QUEUE = "machine";

export interface CheckResult {
  ok: boolean;
  steps: { name: string; ok: boolean; ms: number }[];
  logs: string;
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

/**
 * Run the repo's checks on the check machine: one line per step, the failing log's tail, and a
 * non-zero result when any step fails. Every step runs even when an earlier one fails; a failing
 * setup stops the run.
 */
export async function runCheck(
  config: CheckConfig,
  ctx: Ctx,
  requested: readonly string[],
  options: { sync?: SyncOptions; logsDir?: string } = {},
): Promise<CheckResult> {
  const steps = pickSteps(config, requested);
  const timeoutMinutes = config.timeoutMinutes ?? 30;
  const logs = options.logsDir ?? mkdtempSync(join(tmpdir(), "agenthaul-check-"));
  mkdirSync(logs, { recursive: true });
  const started = Date.now();
  const forwarded: Record<string, string> = {};
  for (const name of config.forwardEnv ?? []) {
    const value = ctx.env(name);
    if (value !== undefined) forwarded[name] = value;
  }

  let machine: Machine | undefined;
  let lease: Lease | undefined;
  const results: CheckResult["steps"] = [];
  try {
    machine = await acquire(config.machine, "check");
    if (isPersistent(config.machine) && config.machine.queue !== false) {
      lease = await takeLease(machine, MACHINE_QUEUE, { leaseMinutes: timeoutMinutes + 5 });
    }
    const ws = await uploadTree(machine, ctx.root, options.sync);
    log(`Machine ${machine.id} ready in ${seconds(Date.now() - started)} (${ws.files} files, ${(ws.bytes / 1048576).toFixed(1)} MB)`);

    const env = { CI: "1", ...expandHome(config.env ?? {}, ws.home), ...forwarded };
    const deadline = started + timeoutMinutes * 60_000;
    const runStep = async (name: string, script: string): Promise<boolean> => {
      const file = join(logs, `${name}.log`);
      appendFileSync(file, "");
      const t = Date.now();
      const r = await machine!.job(`${exportsFor(env)} cd ${quote(ws.dir)} && { ${script}\n} 2>&1`, {
        name: `check-${name}-${Date.now()}`,
        timeoutMs: Math.max(60_000, deadline - Date.now()),
        onLine: (line) => appendFileSync(file, `${line}\n`),
      });
      const ok = r.code === 0 && !r.timedOut;
      results.push({ name, ok, ms: Date.now() - t });
      process.stdout.write(`${statusLine(name, ok, Date.now() - t)}${r.timedOut ? " (timed out)" : ""}\n`);
      if (!ok) for (const line of tail(readFileSync(file, "utf8"), config.tailLines ?? 30)) process.stdout.write(`    ${line}\n`);
      return ok;
    };

    if (config.setup && !(await runStep("setup", config.setup))) return { ok: false, steps: results, logs };
    for (const step of steps) await runStep(step, config.steps[step]!);
    return { ok: results.every((s) => s.ok), steps: results, logs };
  } finally {
    await lease?.release();
    if (machine) await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
    log(`total ${seconds(Date.now() - started)}, logs: ${logs}`);
  }
}
