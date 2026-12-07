import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { MachineSpec } from "./core/machine.js";
import type { Sink } from "./sinks/types.js";
import { localEnv } from "./core/env.js";
import { repoRoot } from "./core/proc.js";

/** Context handed to config callbacks. */
export interface Ctx {
  /** Repository root on this machine. */
  root: string;
  /** Read a variable from the environment or .env.local (this checkout's, then the main checkout's). */
  env(name: string): string | undefined;
}

export interface CheckConfig {
  machine: MachineSpec;
  /** Runs before the steps, in the uploaded tree (e.g. `bun install --frozen-lockfile`). A failure stops the run. */
  setup?: string;
  /** Named steps, run in order; every step runs even if an earlier one fails. */
  steps: Record<string, string>;
  /** Steps to run when none are named on the command line. Default: all. */
  defaultSteps?: string[];
  /** Variable names forwarded from this machine (environment or .env.local) to the steps. */
  forwardEnv?: string[];
  /** Extra environment for the steps. `~/` is expanded to the remote home. */
  env?: Record<string, string>;
  /** Upper bound for one run, and for how long it holds a shared machine. Default 30. */
  timeoutMinutes?: number;
  /** Lines of a failing step's log to print. Default 30. */
  tailLines?: number;
}

export interface PhoneConfig {
  machine: MachineSpec;
  /** AVD name in the image. Default `agenthaul_pixel`. */
  avd?: string;
  /** Android SDK on the machine. Default `/home/ubuntu/Android/Sdk`. */
  sdkDir?: string;
  /** Linux user the emulator runs as. Default `ubuntu`. */
  user?: string;
  /** Quick Boot snapshot saved in the image. Default `ready`. */
  quickBoot?: string;
  /** Expo Go: keep the phone's Expo Go on the app's Expo SDK major version. */
  expoGo?: { sdk: (ctx: Ctx) => string | undefined };
  maestro?: {
    /** Flows directory, relative to the repo root. Default `.maestro`. */
    dir?: string;
    /** Maestro CLI version to install when the image lacks it. Default `2.13.0`. */
    version?: string;
    /** App id passed as `APP_ID`. Default Expo Go's `host.exp.exponent`. */
    appId?: string;
    /** Extra `-e KEY=VALUE` variables for a run; `flows` are the flow files' contents. */
    env?: (ctx: Ctx & { flows: string }) => Promise<Record<string, string>> | Record<string, string>;
  };
  image?: {
    /** Snapshot slug to build and boot from. */
    snapshot: string;
    /** What the image was built from (Expo SDK, lockfile hash...). A different label means stale. */
    label: (ctx: Ctx) => string;
    /** Rebuild automatically on `phone up` when the label differs. Default false. */
    autoRebuild?: boolean;
    /** Expo SDK version (`58.0.0`) for the image's Expo Go. */
    expoSdk?: (ctx: Ctx) => string;
    /**
     * Extra step on the image builder after the phone is set up, e.g. warming package caches:
     * `files` are uploaded first (remote absolute path → bytes), then `script` runs as the phone user.
     */
    warm?: (ctx: Ctx) => { script: string; files?: Record<string, Uint8Array> } | undefined;
    /**
     * Whether a rebuild may start from the current image and only re-run `warm` (fast), given its
     * label and the wanted one. Default: never (always build from plain Ubuntu).
     */
    reuse?: (currentLabel: string, wantLabel: string) => boolean;
  };
}

export interface RunConfig {
  machine: MachineSpec;
  timeoutMinutes?: number;
  /** Variable names forwarded from this machine to the command. */
  forwardEnv?: string[];
}

export interface AgenthaulConfig {
  check?: CheckConfig;
  /** Machine for `agenthaul run`. Default: the check machine. */
  run?: RunConfig;
  phone?: PhoneConfig;
  /** Where artifacts go. `default` is used when no sink is named. */
  sinks?: Record<string, Sink>;
  /** Upload filter, on top of .gitignore and the built-in secret patterns. */
  sync?: { exclude?: string[]; allow?: string[] };
}

export function defineConfig(config: AgenthaulConfig): AgenthaulConfig {
  return config;
}

export const CONFIG_FILES = ["agenthaul.config.ts", "agenthaul.config.mts", "agenthaul.config.js", "agenthaul.config.mjs"];

export function makeCtx(root: string): Ctx {
  return { root, env: (name) => localEnv(name, root) };
}

/** Load the config: --config path, else agenthaul.config.* at the repo root. */
export async function loadConfig(explicit?: string, cwd: string = process.cwd()): Promise<{ config: AgenthaulConfig; root: string; file: string }> {
  const root = repoRoot(cwd);
  const file = explicit ? resolve(cwd, explicit) : CONFIG_FILES.map((f) => join(root, f)).find((f) => existsSync(f));
  if (!file || !existsSync(file)) {
    throw new Error(`No agenthaul config found. Create ${CONFIG_FILES[0]} at ${root}, or pass --config <file>.`);
  }
  const mod = (await import(pathToFileURL(file).href)) as { default?: AgenthaulConfig };
  if (!mod.default) throw new Error(`${file} has no default export (use \`export default defineConfig({...})\`).`);
  return { config: mod.default, root, file };
}
