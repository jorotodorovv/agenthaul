import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Ctx } from "../config.js";
import { raceAbort, raceResource, throwIfAborted } from "../core/abort.js";
import { resolveCacheEnv, type TurboCacheConfig } from "../core/cache.js";
import { acquire, destroyEphemeral, isPersistent, type Machine } from "../core/machine.js";
import { normalizeMachineSpecs, type MachineSpecInput } from "../core/routing.js";
import { takeLease } from "../core/lease.js";
import { DEFAULT_ESTIMATED_MINUTES, preflightCost, type UsageConfig } from "../core/usage.js";
import { uploadTree } from "../core/workspace.js";
import { runLocal } from "../core/proc.js";
import { exportsFor, quote } from "../core/shell.js";
import { log, seconds } from "../core/log.js";
import type { SyncOptions } from "../core/sync.js";
import { MACHINE_QUEUE } from "./check.js";

export interface RunOptions {
  /** The command, run by bash in the uploaded tree. */
  command: string;
  /** Paths or globs (relative to the tree) to copy back after the command, even when it fails. */
  artifacts?: string[];
  /** Local directory for artifacts. Default `./agenthaul-artifacts`. */
  out?: string;
  env?: Record<string, string>;
  timeoutMinutes?: number;
  sync?: SyncOptions;
  cache?: TurboCacheConfig;
  usage?: UsageConfig;
  /** Explicit approval when estimated cost exceeds `usage.confirmAboveUsd` (`--yes` / `--approve-cost`). */
  approveCost?: boolean;
  /** Line sink for streamed command output. Defaults to writing lines to stdout. */
  onLine?: (line: string) => void;
  /** Optional stage/progress callback (used by MCP `agenthaul_job` to surface queue status). */
  onProgress?: (message: string) => void;
  /** Abort the remote command early and clean up (destroying ephemeral machines). */
  signal?: AbortSignal;
  /** Called once the machine is acquired so callers can track ephemeral machines for shutdown cleanup. */
  onMachine?: (machine: Machine) => void;
}

/** `agenthaul run -- <cmd>`: upload the tree, run any command remotely, stream it, pull artifacts back. */
export async function runRemote(spec: MachineSpecInput, ctx: Ctx, options: RunOptions): Promise<number> {
  const { signal, onMachine, onProgress } = options;
  throwIfAborted(signal);
  const started = Date.now();
  const timeoutMinutes = options.timeoutMinutes ?? 30;
  const defaultLifetime = Math.max(timeoutMinutes + 15, 30);
  const machineSpecs = normalizeMachineSpecs(spec).map((s) =>
    isPersistent(s) ? s : { ...s, lifetimeMinutes: s.lifetimeMinutes ?? defaultLifetime },
  );
  const primarySpec = machineSpecs[0];
  if (!primarySpec) throw new Error("Missing run machine spec.");
  const preflight = preflightCost({
    provider: primarySpec.provider.name,
    purpose: "run",
    fallbackMinutes: Math.min(timeoutMinutes, DEFAULT_ESTIMATED_MINUTES.run ?? 10),
    ...(options.approveCost !== undefined ? { approved: options.approveCost } : {}),
    ...(options.usage !== undefined ? { config: options.usage } : {}),
  });
  const cacheEnv = resolveCacheEnv(options.cache, { env: ctx.env });
  const machine = await raceResource(
    acquire(machineSpecs, "run", {
      queueName: MACHINE_QUEUE,
      estimatedMinutes: timeoutMinutes,
      preflight: {
        provider: preflight.provider,
        estimatedMinutes: preflight.estimatedMinutes,
        ...(preflight.estimatedCostUsd !== undefined ? { estimatedCostUsd: preflight.estimatedCostUsd } : {}),
      },
      ...(options.approveCost !== undefined ? { approveCost: options.approveCost } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }),
    signal,
    (m) => (m.owned ? destroyEphemeral(m, "run abort") : m.close()),
  );
  onMachine?.(machine);
  let lease: Awaited<ReturnType<typeof takeLease>> | undefined;
  let remoteWorkUnclean = false;
  let destroyError: Error | undefined;
  let exitCode = 1;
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
    const selectedSpec = machine.spec ?? normalizeMachineSpecs(spec)[0];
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
    const readyMsg = `Machine ${machine.id} ready in ${seconds(Date.now() - started)} (${ws.files} files)`;
    log(readyMsg);
    onProgress?.(readyMsg);
    const onLine = options.onLine ?? ((line: string) => process.stdout.write(`${line}\n`));
    const r = await machine.job(`${exportsFor({ CI: "1", ...cacheEnv, ...options.env })} cd ${quote(ws.dir)} && { ${options.command}\n}`, {
      name: "run",
      timeoutMs: timeoutMinutes * 60_000,
      onLine,
      ...(workSignal !== undefined ? { signal: workSignal } : {}),
      ...(leaseFence !== undefined ? { lease: leaseFence } : {}),
      onUncleanAbort: () => {
        remoteWorkUnclean = true;
      },
    });
    if (options.artifacts?.length) {
      throwIfAborted(workSignal);
      const out = resolve(options.out ?? "agenthaul-artifacts");
      mkdirSync(out, { recursive: true });
      // Globs expand on the machine; missing matches are skipped rather than failing the copy.
      const globs = options.artifacts.map((g) => g.replace(/[^A-Za-z0-9_@%+=:,./*?[\]-]/g, "")).join(" ");
      const pack = await runSettled(
        machine.sh(
          `cd ${quote(ws.dir)} && shopt -s nullglob globstar && set -- ${globs} && [ $# -gt 0 ] && tar -czf /tmp/agenthaul-artifacts.tgz "$@"`,
        ),
        workSignal,
      );
      if (pack.ok) {
        const bytes = await runSettled(machine.read("/tmp/agenthaul-artifacts.tgz"), workSignal);
        const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
        if (x.code === 0) log(`Artifacts saved to ${out}`);
      } else {
        log("No artifacts matched.");
      }
    }
    if (r.timedOut) log(`Timed out after ${timeoutMinutes} minutes.`);
    exitCode = r.code ?? 124;
  } finally {
    if (remoteWorkUnclean) lease?.abandon();
    else await lease?.release();
    if (machine.owned) {
      const cleanup = await destroyEphemeral(machine, "run");
      if (!cleanup.ok) {
        destroyError = cleanup.error instanceof Error ? cleanup.error : new Error(String(cleanup.error));
      }
    } else {
      await machine.close();
    }
  }
  if (destroyError) throw destroyError;
  return exitCode;
}
