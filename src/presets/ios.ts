import { raceResource } from "../core/abort.js";
import { attachGlobalBudgetReservation, CONTROL_PLANE_URL_ENV } from "../core/control-plane.js";
import { reserveUsage, recordUsageSession, registerActiveSession } from "../core/usage.js";
import { observer } from "../core/telemetry.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type { Ctx, IosConfig } from "../config.js";
import { isLinuxRunnerMachine } from "../capabilities.js";
import { errorMessage } from "../core/json.js";
import { log, seconds } from "../core/log.js";
import { runLocal } from "../core/proc.js";
import { assertNoSecrets, scanContent } from "../core/secrets.js";
import {
  extractArtifact,
  RunnerError,
  waitForRun,
  withTempBranch,
  type BatchRunner,
  type RunStatus,
  type RunnerStatus,
} from "../core/runner.js";
import type { SyncOptions } from "../core/sync.js";
import { packFlows } from "../phone/index.js";

const MAX_INLINE_FLOWS_BYTES = 512 * 1024;

export interface IosRunOptions {
  onTriggered?: (runner: string, id: string) => void;
  /** Optional stage progress callback (used by MCP progress & progress card). */
  onProgress?: (message: string) => void;
  /** Select a runner by name when `ios.runners` is configured. */
  runner?: string;
  /** Existing Git branch/ref to run on (skips temporary working-tree snapshot). */
  ref?: string;
  /** Branch/ref on a separate harness repo (skips local git push, sends Maestro flows inline). */
  harnessRef?: string;
  /** Override simulator device name (e.g. `iPhone 16`). */
  device?: string;
  /** Override runner machine/stack (e.g. `macos-latest`, `mac_mini_m2`). */
  machine?: string;
  /** Override workflow id/file. */
  workflow?: string;
  /** URL (`exp://`, deep link, `https://`) to open on the booted simulator. */
  url?: string;
  /** Arbitrary command run against the booted simulator (with `AGENTHAUL_IOS_UDID` set). */
  command?: string;
  /** Maestro flow file or directory (relative to repo root). Pass `""` to skip Maestro. */
  flow?: string;
  /** Local directory for downloaded artifacts. Default `./agenthaul-ios-artifacts`. */
  out?: string;
  /** Timeout in minutes. */
  timeoutMinutes?: number;
  /** Poll interval in milliseconds. */
  pollMs?: number;
  signal?: AbortSignal;
  sync?: SyncOptions;
}

export interface IosExecOptions {
  command: string;
  artifacts?: readonly string[];
  runner?: string;
  ref?: string;
  machine?: string;
  workflow?: string;
  out?: string;
  timeoutMinutes?: number;
  pollMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  sync?: SyncOptions;
}

export interface IosBatchResult {
  ok: boolean;
  id: string;
  runner: string;
  status: RunnerStatus;
  url?: string;
  outDir: string;
  files: string[];
  screenshots: string[];
  /** Path to `runner.log` when fetched and written during this run. */
  logFile?: string;
}

/** Resolve the active `BatchRunner` from `ios.runner` or `ios.runners`. */
export function pickRunner(config: IosConfig, name?: string): BatchRunner {
  if (config.runners) {
    const names = Object.keys(config.runners);
    if (!names.length) throw new Error("ios.runners has no configured runners.");
    const chosen = name ?? config.defaultRunner ?? names[0];
    const hit = chosen ? config.runners[chosen] : undefined;
    if (!hit) throw new Error(`Unknown iOS runner: ${name} (use: ${names.join(", ")})`);
    return hit;
  }
  if (config.runner) {
    if (name && name !== config.runner.name) {
      throw new Error(`Unknown iOS runner: ${name} (configured: ${config.runner.name})`);
    }
    return config.runner;
  }
  throw new Error("ios config needs either `runner` or `runners`.");
}

const SECRET_ENV_KEY_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)/i;

function isSecretEnvEntry(key: string, value: string): boolean {
  if (!value) return false;
  if (value.trim().length > 0 && SECRET_ENV_KEY_RE.test(key)) return true;
  return scanContent(`env:${key}`, `${key}=${value}\n${key}=${JSON.stringify(value)}`).length > 0;
}

function hasSecretInMaestroEnvB64(b64: string): boolean {
  if (!b64) return false;
  const decoded = Buffer.from(b64, "base64").toString("utf8");
  if (scanContent("env:AGENTHAUL_MAESTRO_ENV_B64", decoded).length > 0) return true;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>).some(
        ([k, v]) => typeof v === "string" && isSecretEnvEntry(k, v),
      );
    }
  } catch {
    // Non-JSON payload was already scanned as raw text above.
  }
  return false;
}

function collectForwardedEnv(
  config: IosConfig,
  ctx: Ctx,
  extra?: Record<string, string>,
): { env: Record<string, string>; secretEnv: Record<string, string> } {
  const env: Record<string, string> = {};
  const secretEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...config.env, ...extra })) {
    const isSecret =
      key === "AGENTHAUL_MAESTRO_ENV_B64"
        ? hasSecretInMaestroEnvB64(value)
        : isSecretEnvEntry(key, value);
    if (isSecret) {
      secretEnv[key] = value;
    } else {
      env[key] = value;
    }
  }
  for (const name of config.forwardEnv ?? []) {
    const value = ctx.env(name);
    if (value !== undefined) {
      secretEnv[name] = value;
      delete env[name];
    }
  }
  return { env, secretEnv };
}

function isArchiveArtifact(bytes: Uint8Array, name: string): boolean {
  return (
    (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) ||
    /\.(zip|tar\.gz|tgz)$/i.test(name)
  );
}

function safeArtifactName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return cleaned || "artifact";
}

function disambiguateName(name: string, used: Set<string>): string {
  const safe = safeArtifactName(name);
  if (!used.has(safe)) {
    used.add(safe);
    return safe;
  }
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  for (let i = 2; ; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function walkRelative(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    const st = statSync(full);
    return st.isDirectory() ? walkRelative(root, full) : [relative(root, full).replace(/\\/g, "/")];
  });
}

function scanPackedFlows(tar: Buffer, sync?: SyncOptions): void {
  const tmp = mkdtempSync(join(tmpdir(), "agenthaul-flows-scan-"));
  try {
    const x = runLocal("tar", ["-xzf", "-", "-C", tmp], { input: tar });
    if (x.code !== 0) throw new Error(`Could not inspect packed Maestro flows: ${x.stderr.trim()}`);
    assertNoSecrets(tmp, walkRelative(tmp), sync);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runBatchWorkflow(
  runner: BatchRunner,
  workflow: string,
  env: Record<string, string>,
  ctx: Ctx,
  options: {
    secretEnv?: Record<string, string>;
    ref?: string;
    skipTempBranch?: boolean;
    machine?: string;
    out: string;
    timeoutMinutes: number;
    onTriggered?: (runner: string, id: string) => void;
    onProgress?: (message: string) => void;
    pollMs?: number;
    signal?: AbortSignal;
    sync?: SyncOptions;
  },
): Promise<IosBatchResult> {
  const run = observer.getStore();
  const signals = [run?.signal, options.signal].filter((s): s is AbortSignal => s !== undefined);
  const effectiveSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  effectiveSignal?.throwIfAborted();
  const started = Date.now();
  const outDir = resolve(options.out);
  mkdirSync(outDir, { recursive: true });

  const execute = async (ref: string) => {
    effectiveSignal?.throwIfAborted();
    run?.admit(runner.name);
    const billingMultiplier = runner.billingMultiplier?.(options.machine);
    const estimate = {
      provider: runner.name, purpose: "ios", estimatedMinutes: options.timeoutMinutes,
      ...(billingMultiplier !== undefined ? { billingMultiplier } : {}),
    };
    const localReservation = reserveUsage(estimate);
    const reservation = process.env[CONTROL_PLANE_URL_ENV]?.trim()
      ? await attachGlobalBudgetReservation(localReservation, estimate)
      : localReservation;
    const { sessionId, ledgerPath } = reservation;
    const triggeredAt = new Date();
    const register = (machineId: string, late = false) => registerActiveSession({
      ...estimate, sessionId, ledgerPath, machineId, mode: "ephemeral",
      startedAt: triggeredAt.toISOString(),
      lifetimeMinutes: options.timeoutMinutes,
      expiresAt: new Date(triggeredAt.getTime() + options.timeoutMinutes * 60_000).toISOString(),
    }, late ? undefined : reservation);
    let triggered: Awaited<ReturnType<BatchRunner["trigger"]>>;
    try {
      options.onProgress?.(`Triggering ${runner.name} workflow (${workflow})...`);
      triggered = await raceResource(runner.trigger({
        ref, workflow, env,
        ...(options.secretEnv && Object.keys(options.secretEnv).length ? { secretEnv: options.secretEnv } : {}),
        ...(options.machine !== undefined ? { machine: options.machine } : {}),
      }), effectiveSignal, async ({ id }) => {
        // A late dispatch may still be billable until cancellation is confirmed.
        try { register(id, true); } finally { await runner.cancel(id); }
      });
      try {
        register(triggered.id);
      } catch (error) {
        await runner.cancel(triggered.id).catch(() => log(`Warning: could not cancel ${runner.name} run ${triggered.id}.`));
        throw error;
      }
    } catch (error) {
      reservation.release();
      throw error;
    }
    const emitPostDispatchProgress = (message: string) => {
      try {
        options.onProgress?.(message);
      } catch {
        // Losing a progress listener after dispatch must not orphan the running workflow.
      }
    };
    log(
      `Triggered ${runner.name} run ${triggered.id} on ${ref}${triggered.url ? ` (${triggered.url})` : ""}`,
    );
    emitPostDispatchProgress(`Triggered ${runner.name} run ${triggered.id}`);
    options.onTriggered?.(runner.name, triggered.id);
    run?.machine(runner.name, triggered.id, false);
    const finish = () => recordUsageSession({
      sessionId, ledgerPath, provider: runner.name, machineId: triggered.id, mode: "ephemeral",
      purpose: "ios", outcome: "destroyed", startedAt: triggeredAt,
      ...(billingMultiplier !== undefined ? { billingMultiplier } : {}),
    }, reservation);
    let final: RunStatus;
    try {
      final = await waitForRun(runner, triggered.id, {
        ...(effectiveSignal ? { signal: effectiveSignal, handleSignals: false, confirmCancellation: true } : {}),
        timeoutMs: options.timeoutMinutes * 60_000,
        ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
        ...(options.onProgress ? { onStatus: (s) => emitPostDispatchProgress(`${runner.name} run ${triggered.id}: ${s.status}`) } : {}),
      });
    } catch (error) {
      if (error instanceof RunnerError && error.code === "not_found") finish();
      throw error;
    }
    finish();
    const files: string[] = [];
    const usedNames = new Set<string>();
    const artifacts = await runner.artifacts(triggered.id).catch((err: unknown) => {
      log(`Warning: could not list artifacts for ${triggered.id}: ${errorMessage(err)}`);
      return [];
    });
    if (artifacts.length > 0) {
      emitPostDispatchProgress(`Downloading ${artifacts.length} artifact(s)...`);
    }
    for (const art of artifacts) {
      try {
        const bytes = await runner.downloadArtifact(triggered.id, art);
        if (artifacts.length === 1) {
          files.push(...extractArtifact(bytes, outDir, art.name));
        } else {
          const uniqueName = disambiguateName(art.name, usedNames);
          const target = isArchiveArtifact(bytes, art.name) ? join(outDir, uniqueName) : outDir;
          files.push(...extractArtifact(bytes, target, uniqueName));
        }
      } catch (err) {
        log(`Warning: could not download artifact ${art.name}: ${errorMessage(err)}`);
      }
    }

    let runnerLogFile: string | undefined;
    if (final.status !== "succeeded" && runner.logs) {
      const text = await runner.logs(triggered.id).catch(() => "");
      if (text) {
        run?.line?.("stderr", text, "runner");
        const logFile = join(outDir, "runner.log");
        rmSync(logFile, { force: true });
        writeFileSync(logFile, text);
        files.push(logFile);
        runnerLogFile = logFile;
      }
    }

    const screenshots = files.filter((f) => /\.png$/i.test(f)).sort();
    log(
      `${runner.name} run ${triggered.id} ${final.status} in ${seconds(Date.now() - started)} (${files.length} file(s), ${screenshots.length} screenshot(s))`,
    );
    return {
      ok: final.status === "succeeded",
      id: triggered.id,
      runner: runner.name,
      status: final.status,
      ...(final.url ?? triggered.url ? { url: final.url ?? triggered.url } : {}),
      outDir,
      files,
      screenshots,
      ...(runnerLogFile !== undefined ? { logFile: runnerLogFile } : {}),
    };
  };

  if (options.skipTempBranch) {
    if (!options.ref) throw new Error("Harness mode requires a target ref/branch.");
    return execute(options.ref);
  }

  return withTempBranch(
    ctx.root,
    {
      ...(options.ref !== undefined ? { ref: options.ref } : {}),
      ...(options.sync !== undefined ? { sync: options.sync } : {}),
    },
    execute,
  );
}

/** Boot an iOS Simulator on a batch CI runner, run app/Expo Go + Maestro, and download screenshots/reports. */
export async function iosRun(config: IosConfig, ctx: Ctx, options: IosRunOptions = {}): Promise<IosBatchResult> {
  const effectiveMachine = options.machine ?? config.machine;
  if (effectiveMachine && isLinuxRunnerMachine(effectiveMachine)) {
    throw new Error(
      `iOS Simulator requires a macOS runner, not "${effectiveMachine}". Use "macos-latest" (GitHub Actions) or "mac_mini_m2" (Codemagic), or pass --machine <macos-label>.`,
    );
  }
  const runner = pickRunner(config, options.runner);
  const workflow = options.workflow ?? config.workflow ?? runner.defaultWorkflow ?? "agenthaul-ios";
  const { env, secretEnv } = collectForwardedEnv(config, ctx);
  const harnessRef =
    (options.harnessRef ?? config.harnessRef ?? config.env?.AGENTHAUL_HARNESS_REF)?.trim() || undefined;
  delete env.AGENTHAUL_HARNESS_REF;
  delete secretEnv.AGENTHAUL_HARNESS_REF;
  env.AGENTHAUL_MODE = "ios";
  env.AGENTHAUL_IOS_DEVICE = options.device ?? config.device ?? "iPhone 16";
  if (config.setup) env.AGENTHAUL_SETUP = config.setup;
  if (config.buildCommand) env.AGENTHAUL_IOS_BUILD_CMD = config.buildCommand;
  if (config.appPath) env.AGENTHAUL_IOS_APP_PATH = config.appPath;
  if (config.appUrl) env.AGENTHAUL_IOS_APP_URL = config.appUrl;
  const expoSdk = config.expoGo?.sdk(ctx);
  if (expoSdk) env.AGENTHAUL_IOS_EXPO_SDK = expoSdk;
  if (options.url) env.AGENTHAUL_IOS_OPEN_URL = options.url;
  if (options.command) env.AGENTHAUL_IOS_CMD = options.command;

  const flowTarget = options.flow !== undefined ? options.flow : config.maestro?.dir;
  if (flowTarget) {
    if (harnessRef) {
      const packed = packFlows(resolve(ctx.root, flowTarget), resolve(ctx.root, config.maestro?.dir ?? ".maestro"));
      scanPackedFlows(packed.tar, options.sync);
      const encoded = packed.tar.toString("base64");
      if (encoded.length > MAX_INLINE_FLOWS_BYTES) {
        throw new Error(
          `Inline Maestro flows bundle is ${encoded.length} bytes (max ${MAX_INLINE_FLOWS_BYTES} bytes base64).`,
        );
      }
      env.AGENTHAUL_MAESTRO_FLOWS_B64 = encoded;
      env.AGENTHAUL_MAESTRO_TARGET = packed.entry;
    } else {
      env.AGENTHAUL_MAESTRO_TARGET = flowTarget;
    }
    if (config.maestro?.version) env.AGENTHAUL_MAESTRO_VERSION = config.maestro.version;
    if (config.maestro?.appId) env.AGENTHAUL_MAESTRO_APP_ID = config.maestro.appId;
    const maestroEnv = await config.maestro?.env?.(ctx);
    if (maestroEnv && Object.keys(maestroEnv).length) {
      const encoded = Buffer.from(JSON.stringify(maestroEnv), "utf8").toString("base64");
      const hasSecret = Object.entries(maestroEnv).some(([k, v]) => isSecretEnvEntry(k, v));
      if (hasSecret) {
        secretEnv.AGENTHAUL_MAESTRO_ENV_B64 = encoded;
        delete env.AGENTHAUL_MAESTRO_ENV_B64;
      } else {
        env.AGENTHAUL_MAESTRO_ENV_B64 = encoded;
      }
    }
  }

  const ref = options.ref ?? harnessRef;
  return runBatchWorkflow(runner, workflow, env, ctx, {
    ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(harnessRef ? { skipTempBranch: true } : {}),
    ...(effectiveMachine ? { machine: effectiveMachine } : {}),
    out: options.out ?? "agenthaul-ios-artifacts",
    ...(options.onTriggered && { onTriggered: options.onTriggered }),
    ...(options.onProgress && { onProgress: options.onProgress }),
    timeoutMinutes: options.timeoutMinutes ?? config.timeoutMinutes ?? 45,
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.sync !== undefined ? { sync: options.sync } : {}),
  });
}

/** Run configured build/lint/test check steps on a batch CI runner (`AGENTHAUL_MODE=cmd`). */
export async function iosCheck(
  config: IosConfig,
  ctx: Ctx,
  requested: readonly string[] = [],
  options: Omit<IosExecOptions, "command" | "artifacts"> = {},
): Promise<IosBatchResult> {
  const checks = config.checks ?? {};
  const names = Object.keys(checks);
  if (!names.length) throw new Error("No `ios.checks` steps configured in agenthaul config.");
  const steps = requested.length ? [...requested] : names;
  const unknown = steps.filter((s) => !names.includes(s));
  if (unknown.length) throw new Error(`Unknown ios check step: ${unknown.join(", ")} (use: ${names.join(" ")})`);
  const command = steps.map((name) => `echo ":: ${name} ::" >&2\n${checks[name]}`).join("\n");
  return iosExec(config, ctx, { ...options, command });
}

/** Run any arbitrary command (build, lint, test, xcodebuild) on a batch CI runner and pull artifacts back. */
export async function iosExec(config: IosConfig, ctx: Ctx, options: IosExecOptions): Promise<IosBatchResult> {
  const runner = pickRunner(config, options.runner);
  const workflow = options.workflow ?? config.workflow ?? runner.defaultWorkflow ?? "agenthaul-ios";
  const { env, secretEnv } = collectForwardedEnv(config, ctx, options.env);
  env.AGENTHAUL_MODE = "cmd";
  env.AGENTHAUL_CMD = options.command;
  if (config.setup) env.AGENTHAUL_SETUP = config.setup;
  if (options.artifacts?.length) env.AGENTHAUL_ARTIFACTS = options.artifacts.join("\n");

  return runBatchWorkflow(runner, workflow, env, ctx, {
    ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
    ...(options.ref !== undefined ? { ref: options.ref } : {}),
    ...(options.machine ?? config.machine ? { machine: options.machine ?? config.machine } : {}),
    out: options.out ?? "agenthaul-ios-artifacts",
    timeoutMinutes: options.timeoutMinutes ?? config.timeoutMinutes ?? 45,
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.sync !== undefined ? { sync: options.sync } : {}),
  });
}

/** Write ready-to-commit CI workflow config file(s) from the configured runner(s) into the repo. */
export function iosInit(
  config: IosConfig,
  ctx: Ctx,
  options: { runner?: string; force?: boolean } = {},
): { written: string[]; skipped: string[] } {
  const runners: BatchRunner[] = options.runner
    ? [pickRunner(config, options.runner)]
    : config.runners
      ? Object.values(config.runners)
      : config.runner
        ? [config.runner]
        : [];
  if (!runners.length) throw new Error("No iOS runners configured.");

  const written: string[] = [];
  const skipped: string[] = [];
  for (const r of runners) {
    if (!r.workflowTemplate) {
      log(`Skipping ${r.name}: runner does not provide a workflow template.`);
      continue;
    }
    const tpl = r.workflowTemplate({
      ...(config.workflow !== undefined ? { workflow: config.workflow } : {}),
      ...(config.machine !== undefined ? { machine: config.machine } : {}),
      ...(config.forwardEnv?.length ? { secretNames: config.forwardEnv } : {}),
    });
    const dest = resolve(ctx.root, tpl.path);
    if (existsSync(dest) && !options.force) {
      skipped.push(tpl.path);
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, tpl.content);
    written.push(tpl.path);
  }
  return { written, skipped };
}
