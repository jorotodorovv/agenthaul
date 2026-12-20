import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgenthaulConfig, Ctx, PhoneConfig } from "../../config.js";
import { raceAbort, throwIfAborted } from "../../core/abort.js";
import { errorMessage } from "../../core/json.js";
import { log } from "../../core/log.js";
import type { Machine } from "../../core/machine.js";
import { jobSummary, markdownTable, publishPrReport, upload, type Artifact, type Published } from "../../reporters/index.js";
import { localSink, type Sink } from "../../sinks/index.js";
import { phoneProgress, timed, timeVerification } from "./timing.js";
import { phoneUp, type PhoneActResult, type PhoneActStep, type PhoneShot } from "./index.js";

export interface PhoneVerifyOptions {
  /** Maestro flow file or directory (relative to repo root). */
  flow?: string;
  /** Optional batched `phone.act` steps to execute before Maestro (or standalone when `flow` is omitted). */
  steps?: readonly PhoneActStep[];
  /** Pull request number to comment uploaded screenshots on. */
  pr?: number;
  /** Sink name from `sinks` (defaults to `"default"` when `pr` is set). */
  sink?: string;
  /** Markdown table title when publishing. Default `"Screenshots"`. */
  title?: string;
  /** Upload prefix when publishing. Default `pr-<n>` when `pr` is set, else `"uploads"`. */
  prefix?: string;
  /** Substrings in React Native logcat that fail verification. */
  failOn?: readonly string[];
  /** Local output directory for screenshots and Maestro artifacts. Default: a temporary directory. */
  out?: string;
  /** Skip `phone.prepare` hook even when configured. Default false. */
  skipPrepare?: boolean;
  /** Keep the phone VM running when verification fails instead of destroying it (useful for debugging selectors). Default false. */
  keepOnFailure?: boolean;
  /** Optional key-value arguments forwarded to `phone.prepare(phone, { ...ctx, args })`. */
  args?: Record<string, string>;
  /** Sinks map used when `config` is a `PhoneConfig` instead of an `AgenthaulConfig`. */
  sinks?: Record<string, Sink>;
  /** Optional stage progress callback (used by MCP `notifications/progress`). */
  onProgress?: (message: string) => void;
  /** Abort verification early and destroy the VM (ignoring `keepOnFailure`). */
  signal?: AbortSignal;
  /** Called as soon as an ephemeral machine is acquired so callers can track it for shutdown cleanup. */
  onMachine?: (machine: Machine) => void;
}

export interface PhoneVerifyResult {
  /** Correlates this run with the local phone timing log. */
  runId?: string;
  ok: boolean;
  outDir: string;
  /** Set when `keepOnFailure` kept the phone VM alive after a failed verification. */
  machineId?: string;
  /** True when the phone VM was kept running because verification failed with `keepOnFailure`. */
  kept?: boolean;
  act?: PhoneActResult;
  maestro?: { code: number | null; files: string[] };
  logcat?: { text: string; hits: string[] };
  shots: PhoneShot[];
  published?: Published[];
  prCommentUrl?: string;
  prArtifactUrl?: string;
  error?: string;
}

function resolvePhoneAndSinks(
  config: PhoneConfig | AgenthaulConfig,
  optionsSinks?: Record<string, Sink>,
): { phoneConfig: PhoneConfig; sinks: Record<string, Sink> | undefined } {
  if ("machine" in config) {
    return { phoneConfig: config, sinks: optionsSinks };
  }
  if (!config.phone) {
    throw new Error("Missing phone config (phone: {...} in agenthaul.config.ts).");
  }
  return { phoneConfig: config.phone, sinks: optionsSinks ?? config.sinks };
}

/**
 * Atomic phone verification flow:
 * `phoneUp` (including `prepare` unless `skipPrepare`) -> `act` / `maestro` -> `logcat` (`failOn`) ->
 * `publish` (when `pr` or `sink` is set and screenshots exist) -> cleanup in `finally`, honoring `keepOnFailure`.
 */
export async function phoneVerify(
  config: PhoneConfig | AgenthaulConfig,
  ctx: Ctx,
  options: PhoneVerifyOptions = {},
): Promise<PhoneVerifyResult> {
  return timeVerification(options.onProgress, async (runId) => ({
    ...await verify(config, ctx, options),
    runId,
  }));
}

async function verify(config: PhoneConfig | AgenthaulConfig, ctx: Ctx, options: PhoneVerifyOptions): Promise<PhoneVerifyResult> {
  const { signal, onMachine } = options;
  throwIfAborted(signal);
  const { phoneConfig, sinks } = resolvePhoneAndSinks(config, options.sinks);

  const wantPublish = options.pr !== undefined || options.sink !== undefined;
  let sink: Sink | undefined;
  if (wantPublish) {
    const sinkName = options.sink ?? "default";
    sink = sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
    if (!sink) throw new Error(`No sink named ${sinkName} in the config.`);
  }

  const outDir = options.out ? resolve(options.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-verify-"));
  mkdirSync(outDir, { recursive: true });

  phoneProgress("Booting cloud phone...");
  const phone = await phoneUp(phoneConfig, ctx, {
    ...(options.skipPrepare !== undefined ? { skipPrepare: options.skipPrepare } : {}),
    ...(options.args !== undefined ? { args: options.args } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(onMachine !== undefined ? { onMachine } : {}),
  });
  phoneProgress(`Phone ready (${phone.machine.id})`);

  let verified = false;
  try {
    let ok = true;
    const errors: string[] = [];
    const shots: PhoneShot[] = [];
    const seenPaths = new Set<string>();

    let act: PhoneActResult | undefined;
    const steps = options.steps;
    if (steps?.length) {
      throwIfAborted(signal);
      phoneProgress(`Running ${steps.length} phone act step(s)...`);
      act = await raceAbort(timed("actions", () => phone.act(steps, { outDir }), (r) => ({ failed: !r.ok })), signal);
      for (const shot of act.shots) {
        if (!seenPaths.has(shot.path)) {
          seenPaths.add(shot.path);
          shots.push(shot);
        }
      }
      if (!act.ok) {
        ok = false;
        errors.push(act.error ?? "Phone act steps failed.");
      }
    }

    let maestro: { code: number | null; files: string[] } | undefined;
    const defaultMaestroPath = resolve(ctx.root, phoneConfig.maestro?.dir ?? ".maestro");
    const shouldRunMaestro =
      ok &&
      (options.flow !== undefined ||
        (!options.steps?.length && (phoneConfig.maestro !== undefined || existsSync(defaultMaestroPath))));
    if (shouldRunMaestro) {
      throwIfAborted(signal);
      phoneProgress("Running Maestro flows...");
      maestro = await raceAbort(phone.maestro(options.flow, outDir), signal);
      for (const file of maestro.files) {
        if (!seenPaths.has(file)) {
          seenPaths.add(file);
          shots.push({ path: file, bytes: new Uint8Array(readFileSync(file)) });
        }
      }
      if (maestro.code !== 0) {
        ok = false;
        errors.push(`Maestro exited with code ${maestro.code ?? "null"}.`);
      }
    }

    let logcat: { text: string; hits: string[] } | undefined;
    if (options.failOn?.length) {
      throwIfAborted(signal);
      phoneProgress("Checking React Native logcat...");
      logcat = await raceAbort(timed("logcat", () => phone.logcat(options.failOn), (r) => ({ failed: r.hits.length > 0 })), signal);
      if (logcat.hits.length) {
        ok = false;
        errors.push(`Found ${logcat.hits.length} logcat line(s) matching failOn.`);
      }
    }

    let published: Published[] | undefined;
    let prCommentUrl: string | undefined;
    let prArtifactUrl: string | undefined;
    if (sink && shots.length > 0) {
      throwIfAborted(signal);
      phoneProgress(`Publishing ${shots.length} screenshot(s)...`);
      const artifacts: Artifact[] = shots.map((s) => ({
        file: s.path,
        ...(s.caption !== undefined ? { description: s.caption } : {}),
      }));
      const prefix = options.prefix ?? (options.pr !== undefined ? `pr-${options.pr}` : "uploads");
      const pr = options.pr;
      published = await raceAbort(
        timed("publish", () => upload(sink, artifacts, prefix, pr !== undefined ? { pr } : undefined)),
        signal,
      );
      const table = markdownTable(published, options.title ?? "Screenshots");
      if (pr !== undefined) {
        throwIfAborted(signal);
        const report = await raceAbort(
          timed(sink.publishPr ? "PR artifact" : "PR comment", () =>
            publishPrReport(sink, {
              pr,
              body: table,
              ...(options.title !== undefined ? { title: options.title } : {}),
            }),
          ),
          signal,
        );
        if (report.kind === "artifact") {
          prArtifactUrl = report.url;
          log(`Published PR artifact: ${prArtifactUrl}`);
        } else {
          prCommentUrl = report.url;
          log(`Commented: ${prCommentUrl}`);
        }
      }
      if (jobSummary(table)) log("Added to the GitHub job summary.");
    }

    verified = ok;
    const kept = Boolean(options.keepOnFailure && !ok);
    return {
      ok,
      outDir,
      ...(kept ? { kept: true, machineId: phone.machine.id } : {}),
      ...(act !== undefined ? { act } : {}),
      ...(maestro !== undefined ? { maestro } : {}),
      ...(logcat !== undefined ? { logcat } : {}),
      shots,
      ...(published !== undefined ? { published } : {}),
      ...(prCommentUrl !== undefined ? { prCommentUrl } : {}),
      ...(prArtifactUrl !== undefined ? { prArtifactUrl } : {}),
      ...(errors.length ? { error: errors.join(" ") } : {}),
    };
  } finally {
    if (options.keepOnFailure && !verified && !signal?.aborted) {
      await timed("keep phone", () => phone.machine.close());
      phoneProgress(`Keeping cloud phone (${phone.machine.id}) running after verification failure.`);
      log(
        `Keeping phone VM ${phone.machine.id} running (--keep-on-failure). Inspect with \`agenthaul phone ui ${phone.machine.id}\` and delete with \`agenthaul phone down ${phone.machine.id}\`.`,
      );
    } else {
      phoneProgress(`Destroying cloud phone (${phone.machine.id})...`);
      try {
        await timed("cleanup", () => phone.machine.destroy());
      } catch (destroyError) {
        log(
          `WARNING: Failed to destroy phone VM ${phone.machine.id}: ${errorMessage(destroyError)}. Run \`agenthaul phone down ${phone.machine.id}\` or \`agenthaul reap\`.`,
        );
      }
    }
  }
}
