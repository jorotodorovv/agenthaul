import type { z } from "zod";
import type { Provider } from "./provider.js";
import type { MachineSpec, PersistentSpec } from "./machine.js";
import type { PhoneConfig } from "./phone.js";
import type { EnvConfig } from "./env.js";
import type { UsageConfig } from "../usage.js";

export type MachineSpecInput<P = Provider> = MachineSpec<P> | readonly MachineSpec<P>[];

export interface SecretScanOptions {
  /** Enable or disable pre-upload secret scanning. Default `true`. */
  enabled?: boolean;
  /** File path globs (same syntax as `sync.exclude`/`sync.allow`) skipped by the secret scanner. */
  allowPaths?: readonly string[];
  /** Regular expressions matching safe lines or tokens to ignore as false positives. */
  allowPatterns?: readonly (string | RegExp)[];
  /** Rule IDs to ignore (e.g. `["generic-high-entropy"]`). */
  allowRules?: readonly string[];
  /**
   * Optional external `gitleaks` integration:
   * - `"auto"` (default): run `gitleaks` when installed on `PATH`, alongside the built-in scanner.
   * - `"always"` / `true`: require `gitleaks` (fail clearly if not installed).
   * - `"never"` / `false`: use only the built-in zero-dependency scanner.
   */
  gitleaks?: "auto" | "always" | "never" | boolean;
  /** Explicit path to the `gitleaks` binary (overrides `PATH` lookup). */
  gitleaksPath?: string;
}

export type SecretScanConfig = boolean | SecretScanOptions;

export interface SyncOptions {
  /** Extra patterns to leave out, on top of the secret defaults. */
  exclude?: readonly string[];
  /** Patterns to keep even when a secret pattern matches. */
  allow?: readonly string[];
  /** Pre-upload content secret scanning configuration (`false` to disable). Default enabled. */
  secretScan?: SecretScanConfig;
}

export interface TurboCacheConfig {
  /** Base URL of the Turborepo Remote Cache server (e.g. `https://turbo-cache.you.workers.dev`). */
  url: string;
  /** Team slug/id passed as `TURBO_TEAM`. Defaults to `"default"`. */
  team?: string | undefined;
  /** Bearer token passed as `TURBO_TOKEN`. When omitted, defaults to `TURBO_TOKEN` from the environment or `.env.local`. */
  token?: string | undefined;
  /** Optional HMAC artifact signing key passed as `TURBO_REMOTE_CACHE_SIGNATURE_KEY`. When omitted, defaults to `TURBO_REMOTE_CACHE_SIGNATURE_KEY` from the environment or `.env.local`. */
  signatureKey?: string | undefined;
  /** Request timeout in seconds (`TURBO_REMOTE_CACHE_TIMEOUT`). */
  timeoutSeconds?: number | undefined;
  /** Upload timeout in seconds (`TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT`). */
  uploadTimeoutSeconds?: number | undefined;
  /** Allow injecting `TURBO_API`/`TURBO_TEAM` without a `token` (for trusted private networks). Default false. */
  allowAnonymous?: boolean | undefined;
}

export interface WorkspaceConfig<P = Provider> {
  machine: PersistentSpec<P>;
  /** Required for watch. Omit when the caller confirms external work has finished before suspend. */
  idleCheck?: string;
  /** Continuous idle time before watch suspends. Default 120 seconds. */
  idleSeconds?: number;
  /** Stop watching without suspending after this many minutes. Default 120. */
  timeoutMinutes?: number;
}

/** Context handed to config callbacks. */
export interface Ctx {
  /** Repository root on this machine. */
  root: string;
  /** Read a variable from the environment or .env.local (this checkout's, then the main checkout's). */
  env(name: string): string | undefined;
}

export interface CheckConfig<P = Provider> {
  machine: MachineSpecInput<P>;
  /** Runs before the steps, in the uploaded tree (e.g. `bun install --frozen-lockfile`). A failure stops the run. */
  setup?: string;
  /** Named steps, run in order; every step runs even if an earlier one fails. */
  steps: Record<string, string>;
  /** Steps to run when none are named on the command line. Default: all. */
  defaultSteps?: string[];
  /** Variable names forwarded from this machine (environment or .env.local) to the steps. */
  forwardEnv?: string[];
  /** Extra environment for the steps (static map or `(ctx) => map`). `~/` is expanded to the remote home. */
  env?: EnvConfig;
  /** Run independent steps concurrently on the machine. Default false. */
  parallel?: boolean;
  /** Upper bound for one run, and for how long it holds a shared machine. Default 30. */
  timeoutMinutes?: number;
  /** Lines of a failing step's log to print. Default 30. */
  tailLines?: number;
}

export interface RunConfig<P = Provider> {
  machine: MachineSpecInput<P>;
  timeoutMinutes?: number;
  /** Variable names forwarded from this machine to the command. */
  forwardEnv?: string[];
  /** Extra environment for the command (static map or `(ctx) => map`). `~/` is expanded to the remote home. */
  env?: EnvConfig;
}

export interface IosConfig<R> {
  /** Single batch CI runner (e.g. `githubActions()`, `codemagic()`). */
  runner?: R;
  /** Multiple named batch CI runners so you can pool free macOS minutes via `--runner <name>`. */
  runners?: Record<string, R>;
  /** Default key in `runners` when `--runner` is omitted. */
  defaultRunner?: string;
  /** Workflow id/filename on the CI platform. Defaults to the runner's `defaultWorkflow`. */
  workflow?: string;
  /** Branch/ref on a separate harness repo (skips pushing local repo, sends Maestro flows inline). */
  harnessRef?: string;
  /** Simulator device name (e.g. `"iPhone 16"`). */
  device?: string;
  /** Runner machine/stack override (e.g. `"macos-latest"`, `"mac_mini_m2"`). */
  machine?: string;
  /** Setup script run before iOS simulator or check steps (e.g. `bun install --frozen-lockfile`). */
  setup?: string;
  /** Optional command to build the `.app` simulator bundle on the runner. */
  buildCommand?: string;
  /** Path to an existing `.app` simulator bundle inside the repo or build output. */
  appPath?: string;
  /** URL to a `.zip`/`.tar.gz` archive containing a simulator `.app` bundle. */
  appUrl?: string;
  /** Expo Go: install the simulator Expo Go matching the app's Expo SDK major version. */
  expoGo?: { sdk: (ctx: Ctx) => string | undefined };
  maestro?: {
    /** Flows directory or file, relative to the repo root (e.g. `.maestro`). */
    dir?: string;
    /** Maestro CLI version to install when missing. Default `2.13.0`. */
    version?: string;
    /** App bundle id passed as `APP_ID`. */
    appId?: string;
    /** Extra `-e KEY=VALUE` variables for Maestro runs. */
    env?: (ctx: Ctx) => Promise<Record<string, string>> | Record<string, string>;
  };
  /** Named build/lint/test commands runnable via `agenthaul ios check [step...]`. */
  checks?: Record<string, string>;
  /** Variable names forwarded from this machine (environment or `.env.local`) to the runner. */
  forwardEnv?: string[];
  /** Extra non-secret environment variables passed to the workflow. */
  env?: Record<string, string>;
  /** Upper bound for one batch CI run in minutes. Default 45. */
  timeoutMinutes?: number;
}

export interface PublishConfig {
  /** Additional directories (relative to repo root, absolute, or `~/...`) permitted for MCP `agenthaul_publish`. */
  allowOutsidePaths?: string[];
  /** Secret scanning configuration for published files and PR markdown (`false` to disable). Overrides `sync.secretScan` when set. */
  secretScan?: SecretScanConfig;
}

/** Structured viewport dimensions for a capture. */
export interface EvidenceViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

/** An opaque capture unit defined by the consumer. */
export interface EvidenceCapture {
  /** Unique capture name (e.g. `"home-screen"`). */
  name: string;
  /** Opaque shell command executed for each ref (base and head). */
  run: string;
  /**
   * Output directory where `run` writes collected files, relative to the worktree root
   * (or absolute). When omitted, falls back to `evidence.outDir` or a fresh temp directory
   * provided via `AGENTHAUL_EVIDENCE_OUT`.
   */
  outDir?: string;
  /** Optional extra environment variables passed to `run`. */
  env?: Record<string, string>;
  /** Optional device label recorded in the evidence manifest. */
  device?: string;
  /** Optional viewport specification recorded in the evidence manifest. */
  viewport?: string | EvidenceViewport;
}

/** Generic paired-evidence configuration in `agenthaul.config.*`. */
export interface EvidenceConfig {
  /** Opaque named capture units defined by the consumer. */
  captures: EvidenceCapture[];
  /** Default output directory relative to the worktree. */
  outDir?: string;
  /** Default base git ref when `--base` is omitted (e.g. `"origin/main"`). */
  baseRef?: string;
  /** Default sink name in `config.sinks` (default `"default"`). */
  sink?: string;
  /** Default PR comment/artifact title (default `"Evidence"`). */
  title?: string;
  /** Variable names forwarded from `.env.local` / environment into capture commands. */
  forwardEnv?: string[];
  /** Optional command run in each ref's worktree before captures. */
  setup?: string;
}

export interface CustomToolConfig<Context> {
  description: string;
  input?: z.ZodType;
  run(input: unknown, ctx: Context): unknown;
}

/** The CLI and SDK infer the same Zod input with different callback contexts. */
export function toolDefinition<Context>() {
  function defineTool<S extends z.ZodType>(tool: {
    description: string;
    input: S;
    run(input: z.infer<S>, ctx: Context): unknown;
  }): CustomToolConfig<Context>;
  function defineTool(tool: {
    description: string;
    input?: undefined;
    run(input: Record<string, never>, ctx: Context): unknown;
  }): CustomToolConfig<Context>;
  function defineTool<T>(tool: T): T {
    return tool;
  }
  return defineTool;
}

/** The SDK describes providers, runners and sinks. The runtime supplies their implementations. */
export interface ProjectConfig<P, R, S, Context, Device> {
  workspace?: WorkspaceConfig<P>;
  check?: CheckConfig<P>;
  /** Machine for `agenthaul run`. Default: the check machine. */
  run?: RunConfig<P>;
  phone?: PhoneConfig<P, Device>;
  /** Batch CI iOS Simulator + macOS/Linux build & check configuration. */
  ios?: IosConfig<R>;
  /** Where artifacts go. `default` is used when no sink is named. */
  sinks?: Record<string, S>;
  /** Containment and secret-scan settings for `agenthaul_publish` / `agenthaul publish`. */
  publish?: PublishConfig;
  /** Opaque paired-capture definitions for `agenthaul evidence` / `agenthaul_evidence`. */
  evidence?: EvidenceConfig;
  /** Shared environment variables injected into `check` and `run` jobs (static map or `(ctx) => map`; e.g. Nx, sccache, custom caches). */
  env?: EnvConfig;
  /** Variable names forwarded from this machine (environment or `.env.local`) into `check` and `run` jobs. */
  forwardEnv?: string[];
  /** Turborepo Remote Cache settings, automatically injected into `check` and `run` jobs. */
  cache?: TurboCacheConfig;
  /** Upload filter and pre-upload secret scan settings, on top of .gitignore and the built-in secret patterns. */
  sync?: SyncOptions;
  /** Local usage ledger and per-provider free-tier budget overrides (`agenthaul usage`). */
  usage?: UsageConfig;
  /** Repo-specific custom tools exposed via `agenthaul tool <name>` and `agenthaul mcp`. */
  tools?: Record<string, CustomToolConfig<Context>>;
}
