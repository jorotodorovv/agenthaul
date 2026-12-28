import { randomUUID } from "node:crypto";
import { consumeActiveSession, recordUsageSession, registerActiveSession } from "../core/usage.js";
import { observer } from "../core/telemetry.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Ctx, IosConfig } from "../config.js";
import { isLinuxRunnerMachine } from "../capabilities.js";
import { log, seconds } from "../core/log.js";
import {
  extractArtifact,
  waitForRun,
  withTempBranch,
  type BatchRunner,
  type RunnerStatus,
} from "../core/runner.js";
import type { SyncOptions } from "../core/sync.js";

export interface IosRunOptions {
  onTriggered?: (runner: string, id: string) => void;
  /** Select a runner by name when `ios.runners` is configured. */
  runner?: string;
  /** Existing Git branch/ref to run on (skips temporary working-tree snapshot). */
  ref?: string;
  /** Override simulator device name (e.g. `iPhone 16`). */
  device?: string;
  /** Override runner machine/stack (e.g. `macos-latest`, `mac_mini_m2`). */
  machine?: string;
  /** Override workflow id/file. */
  workflow?: string;
  /** URL (`exp://`, deep link, `https://`) to open on the booted simulator. */
  url?: string;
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

function collectForwardedEnv(config: IosConfig, ctx: Ctx, extra?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...config.env, ...extra };
  for (const name of config.forwardEnv ?? []) {
    const value = ctx.env(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

async function runBatchWorkflow(
  runner: BatchRunner,
  workflow: string,
  env: Record<string, string>,
  ctx: Ctx,
  options: {
    ref?: string;
    machine?: string;
    out: string;
    timeoutMinutes: number;
    onTriggered?: (runner: string, id: string) => void;
    pollMs?: number;
    signal?: AbortSignal;
    sync?: SyncOptions;
  },
): Promise<IosBatchResult> {
  const run = observer.getStore();
  const signals = [run?.signal, options.signal].filter((s): s is AbortSignal => s !== undefined);
  const effectiveSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  effectiveSignal?.throwIfAborted();
  run?.admit(runner.name);
  const started = Date.now();
  const outDir = resolve(options.out);
  mkdirSync(outDir, { recursive: true });

  return withTempBranch(
    ctx.root,
    {
      ...(options.ref !== undefined ? { ref: options.ref } : {}),
      ...(options.sync !== undefined ? { sync: options.sync } : {}),
    },
    async (ref) => {
      effectiveSignal?.throwIfAborted();
      const triggeredAt = new Date();
      const triggered = await runner.trigger({
        ref,
        workflow,
        env,
        ...(options.machine !== undefined ? { machine: options.machine } : {}),
      });
      const sessionId = randomUUID();
      if (run) {
        registerActiveSession({
          sessionId,
          provider: runner.name,
          machineId: triggered.id,
          purpose: "ios",
          mode: "ephemeral",
          startedAt: triggeredAt.toISOString(),
          lifetimeMinutes: options.timeoutMinutes,
          expiresAt: new Date(triggeredAt.getTime() + options.timeoutMinutes * 60_000).toISOString(),
        });
      }
      log(
        `Triggered ${runner.name} run ${triggered.id} on ${ref}${triggered.url ? ` (${triggered.url})` : ""}`,
      );
      options.onTriggered?.(runner.name, triggered.id);
      run?.machine(runner.name, triggered.id, false);
      const final = await waitForRun(runner, triggered.id, {
        ...(effectiveSignal ? { signal: effectiveSignal, handleSignals: false, confirmCancellation: true } : {}),
        timeoutMs: options.timeoutMinutes * 60_000,
        ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      });

      if (run) {
        consumeActiveSession(runner.name, triggered.id, undefined, sessionId);
        recordUsageSession({
          sessionId,
          provider: runner.name,
          machineId: triggered.id,
          mode: "ephemeral",
          purpose: "ios",
          outcome: "destroyed",
          startedAt: triggeredAt,
        });
      }
      const files: string[] = [];
      const artifacts = await runner.artifacts(triggered.id).catch((err: unknown) => {
        log(`Warning: could not list artifacts for ${triggered.id}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      });
      for (const art of artifacts) {
        try {
          const bytes = await runner.downloadArtifact(triggered.id, art);
          const target = artifacts.length === 1 ? outDir : join(outDir, art.name.replace(/[^A-Za-z0-9._-]+/g, "_"));
          files.push(...extractArtifact(bytes, target, art.name));
        } catch (err) {
          log(`Warning: could not download artifact ${art.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (final.status !== "succeeded" && runner.logs) {
        const text = await runner.logs(triggered.id).catch(() => "");
        if (text) {
          run?.line?.("stderr", text, "runner");
          const logFile = join(outDir, "runner.log");
          writeFileSync(logFile, text);
          files.push(logFile);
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
      };
    },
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
  const env = collectForwardedEnv(config, ctx);
  env.AGENTHAUL_MODE = "ios";
  env.AGENTHAUL_IOS_DEVICE = options.device ?? config.device ?? "iPhone 16";
  if (config.setup) env.AGENTHAUL_SETUP = config.setup;
  if (config.buildCommand) env.AGENTHAUL_IOS_BUILD_CMD = config.buildCommand;
  if (config.appPath) env.AGENTHAUL_IOS_APP_PATH = config.appPath;
  if (config.appUrl) env.AGENTHAUL_IOS_APP_URL = config.appUrl;
  const expoSdk = config.expoGo?.sdk(ctx);
  if (expoSdk) env.AGENTHAUL_IOS_EXPO_SDK = expoSdk;
  if (options.url) env.AGENTHAUL_IOS_OPEN_URL = options.url;

  const flowTarget = options.flow !== undefined ? options.flow : config.maestro?.dir;
  if (flowTarget) {
    env.AGENTHAUL_MAESTRO_TARGET = flowTarget;
    if (config.maestro?.version) env.AGENTHAUL_MAESTRO_VERSION = config.maestro.version;
    if (config.maestro?.appId) env.AGENTHAUL_MAESTRO_APP_ID = config.maestro.appId;
    const maestroEnv = await config.maestro?.env?.(ctx);
    if (maestroEnv && Object.keys(maestroEnv).length) {
      env.AGENTHAUL_MAESTRO_ENV_B64 = Buffer.from(JSON.stringify(maestroEnv), "utf8").toString("base64");
    }
  }

  return runBatchWorkflow(runner, workflow, env, ctx, {
    ...(options.ref !== undefined ? { ref: options.ref } : {}),
    ...(effectiveMachine ? { machine: effectiveMachine } : {}),
    out: options.out ?? "agenthaul-ios-artifacts",
    ...(options.onTriggered && { onTriggered: options.onTriggered }),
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
  const env = collectForwardedEnv(config, ctx, options.env);
  env.AGENTHAUL_MODE = "cmd";
  env.AGENTHAUL_CMD = options.command;
  if (config.setup) env.AGENTHAUL_SETUP = config.setup;
  if (options.artifacts?.length) env.AGENTHAUL_ARTIFACTS = options.artifacts.join("\n");

  return runBatchWorkflow(runner, workflow, env, ctx, {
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
