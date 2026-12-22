import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Ctx } from "../config.js";
import { raceAbort, raceResource, throwIfAborted } from "../core/abort.js";
import { resolveCacheEnv, type TurboCacheConfig } from "../core/cache.js";
import { acquire, isPersistent, type Machine, type MachineSpec } from "../core/machine.js";
import { takeLease } from "../core/lease.js";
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
export async function runRemote(spec: MachineSpec, ctx: Ctx, options: RunOptions): Promise<number> {
  const { signal, onMachine, onProgress } = options;
  throwIfAborted(signal);
  const started = Date.now();
  const timeoutMinutes = options.timeoutMinutes ?? 30;
  const cacheEnv = resolveCacheEnv(options.cache, { env: ctx.env });
  const machine = await raceResource(
    acquire(spec, "run"),
    signal,
    (m) => (m.owned ? m.destroy() : m.close()),
  );
  onMachine?.(machine);
  let lease: Awaited<ReturnType<typeof takeLease>> | undefined;
  try {
    if (isPersistent(spec) && spec.queue !== false) {
      lease = await takeLease(machine, MACHINE_QUEUE, {
        leaseMinutes: timeoutMinutes + 5,
        ...(signal !== undefined ? { signal } : {}),
        ...(onProgress !== undefined ? { onProgress } : {}),
      });
    }
    throwIfAborted(signal);
    onProgress?.(`Uploading workspace to ${machine.id}...`);
    const ws = await raceAbort(uploadTree(machine, ctx.root, options.sync), signal);
    const readyMsg = `Machine ${machine.id} ready in ${seconds(Date.now() - started)} (${ws.files} files)`;
    log(readyMsg);
    onProgress?.(readyMsg);
    const onLine = options.onLine ?? ((line: string) => process.stdout.write(`${line}\n`));
    const r = await raceAbort(
      machine.job(`${exportsFor({ CI: "1", ...cacheEnv, ...options.env })} cd ${quote(ws.dir)} && { ${options.command}\n}`, {
        name: "run",
        timeoutMs: timeoutMinutes * 60_000,
        onLine,
        ...(signal !== undefined ? { signal } : {}),
      }),
      signal,
    );
    if (options.artifacts?.length) {
      throwIfAborted(signal);
      const out = resolve(options.out ?? "agenthaul-artifacts");
      mkdirSync(out, { recursive: true });
      // Globs expand on the machine; missing matches are skipped rather than failing the copy.
      const globs = options.artifacts.map((g) => g.replace(/[^A-Za-z0-9_@%+=:,./*?[\]-]/g, "")).join(" ");
      const pack = await raceAbort(
        machine.sh(
          `cd ${quote(ws.dir)} && shopt -s nullglob globstar && set -- ${globs} && [ $# -gt 0 ] && tar -czf /tmp/agenthaul-artifacts.tgz "$@"`,
        ),
        signal,
      );
      if (pack.ok) {
        const bytes = await raceAbort(machine.read("/tmp/agenthaul-artifacts.tgz"), signal);
        const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
        if (x.code === 0) log(`Artifacts saved to ${out}`);
      } else {
        log("No artifacts matched.");
      }
    }
    if (r.timedOut) log(`Timed out after ${timeoutMinutes} minutes.`);
    return r.code ?? 124;
  } finally {
    await lease?.release();
    await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
  }
}
