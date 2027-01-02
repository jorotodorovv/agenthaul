import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { assertCheckout, type CheckoutExpectation } from "../checkout.js";
import type { Ctx } from "../config.js";
import { throwIfAborted } from "../core/abort.js";
import { resolveCacheEnv, type TurboCacheConfig } from "../core/cache.js";
import { resolveJobEnv, type EnvConfig, type EnvSource } from "../core/env.js";
import type { Machine } from "../core/machine.js";
import type { MachineSpecInput } from "../core/routing.js";
import { runLocal } from "../core/proc.js";
import { exportsFor, quote } from "../core/shell.js";
import { log, seconds } from "../core/log.js";
import type { SyncOptions } from "../core/sync.js";
import { withRemoteSession } from "./check.js";

export interface RunOptions {
  /** The command, run by bash in the uploaded tree. */
  command: string;
  /** Paths or globs (relative to the tree) to copy back after the command, even when it fails. */
  artifacts?: string[];
  /** Local directory for artifacts. Default `./agenthaul-artifacts`. */
  out?: string;
  env?: EnvConfig;
  forwardEnv?: readonly string[];
  sharedEnv?: EnvSource;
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
  /** Optional preflight assertion verified before acquiring a machine or uploading files. */
  expectedCheckout?: CheckoutExpectation;
  /** Optional explicit config file path used when verifying `expectedCheckout`. */
  configFile?: string;
  /** Optional SHA-256 digest of the loaded config used when verifying `expectedCheckout`. */
  configHash?: string | null;
}

/** `agenthaul run -- <cmd>`: upload the tree, run any command remotely, stream it, pull artifacts back. */
export async function runRemote(spec: MachineSpecInput, ctx: Ctx, options: RunOptions): Promise<number> {
  const { signal, onMachine, onProgress } = options;
  throwIfAborted(signal);
  if (options.expectedCheckout) {
    assertCheckout(ctx.root, options.expectedCheckout, {
      ...(options.configFile !== undefined ? { configFile: options.configFile } : {}),
      ...(options.configHash !== undefined ? { configHash: options.configHash } : {}),
      action: "run",
    });
  }
  const started = Date.now();
  const timeoutMinutes = options.timeoutMinutes ?? 30;
  const cacheEnv = resolveCacheEnv(options.cache, { env: ctx.env });

  return withRemoteSession(
    spec,
    "run",
    ctx.root,
    {
      timeoutMinutes,
      ...(options.sync !== undefined ? { sync: options.sync } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(onProgress !== undefined ? { onProgress } : {}),
      ...(onMachine !== undefined ? { onMachine } : {}),
    },
    async ({ machine, ws, workSignal, leaseFence, runSettled, markUnclean }) => {
      const readyMsg = `Machine ${machine.id} ready in ${seconds(Date.now() - started)} (${ws.files} files)`;
      log(readyMsg);
      onProgress?.(readyMsg);
      const onLine = options.onLine ?? ((line: string) => process.stdout.write(`${line}\n`));
      const env = resolveJobEnv(ctx, [options.sharedEnv, options], { base: { CI: "1", ...cacheEnv }, home: ws.home });
      const r = await machine.job(`${exportsFor(env)} cd ${quote(ws.dir)} && { ${options.command}\n}`, {
        name: "run",
        timeoutMs: timeoutMinutes * 60_000,
        onLine,
        ...(workSignal !== undefined ? { signal: workSignal } : {}),
        ...(leaseFence !== undefined ? { lease: leaseFence } : {}),
        onUncleanAbort: markUnclean,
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
        );
        if (pack.ok) {
          const bytes = await runSettled(machine.read("/tmp/agenthaul-artifacts.tgz"));
          const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
          if (x.code === 0) log(`Artifacts saved to ${out}`);
        } else {
          log("No artifacts matched.");
        }
      }
      if (r.timedOut) log(`Timed out after ${timeoutMinutes} minutes.`);
      return r.code ?? 124;
    },
  );
}
