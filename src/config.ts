import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { validateConfigCapabilities } from "./capabilities.js";
import { resolveSdk } from "./resolve-sdk.js";
import { log } from "./core/log.js";
import type { WorkspaceConfig } from "./presets/workspace.js";
import type { MachineSpec } from "./core/machine.js";
import type { BatchRunner } from "./core/runner.js";
import type { SyncOptions } from "./core/sync.js";
import { phoneConfigSchema, type PhoneConfig } from "./phone/index.js";
export type { PhoneConfig } from "./phone/index.js";
import type { EvidenceConfig } from "./evidence/index.js";
export type { EvidenceCapture, EvidenceConfig } from "./evidence/index.js";
import { safePath, type Sink } from "./sinks/types.js";
import { normalizeCacheUrl, type TurboCacheConfig } from "./core/cache.js";
import { localEnv } from "./core/env.js";
import { repoRoot } from "./core/proc.js";
import { DEFAULT_PROVIDER_BUDGETS, type UsageConfig } from "./core/usage.js";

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
  /** Run independent steps concurrently on the machine. Default false. */
  parallel?: boolean;
  /** Upper bound for one run, and for how long it holds a shared machine. Default 30. */
  timeoutMinutes?: number;
  /** Lines of a failing step's log to print. Default 30. */
  tailLines?: number;
}

export interface RunConfig {
  machine: MachineSpec;
  timeoutMinutes?: number;
  /** Variable names forwarded from this machine to the command. */
  forwardEnv?: string[];
}

export interface IosConfig {
  /** Single batch CI runner (e.g. `githubActions()`, `codemagic()`). */
  runner?: BatchRunner;
  /** Multiple named batch CI runners so you can pool free macOS minutes via `--runner <name>`. */
  runners?: Record<string, BatchRunner>;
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

/** A generic custom tool exposed via both `agenthaul tool <name>` and `agenthaul mcp`. */
export interface CustomToolConfig {
  /** Short description shown to agents and users. */
  description: string;
  /** Optional Zod schema validating the tool's input (exported as MCP JSON Schema). */
  input?: z.ZodType;
  /** Tool implementation invoked with validated input (or `{}` when no schema is set) and repo context. */
  run: (input: unknown, ctx: Ctx) => Promise<unknown> | unknown;
}

/** Type-safe helper for authoring a `CustomToolConfig` with inferred Zod input types. */
export function defineTool<S extends z.ZodType>(tool: {
  description: string;
  input: S;
  run: (input: z.infer<S>, ctx: Ctx) => Promise<unknown> | unknown;
}): CustomToolConfig;
export function defineTool(tool: {
  description: string;
  input?: undefined;
  run: (input: Record<string, never>, ctx: Ctx) => Promise<unknown> | unknown;
}): CustomToolConfig;
export function defineTool<T>(tool: T): T {
  // The CLI runner and MCP SDK validate inputs before calling run.
  return tool;
}

/** Validate `rawInput` against a custom tool's optional Zod schema and invoke its `run` handler. */
export async function runCustomTool(tool: CustomToolConfig, rawInput: unknown, ctx: Ctx, name = "tool"): Promise<unknown> {
  const inputValue = rawInput === undefined ? {} : rawInput;
  if (tool.input) {
    const parsed = tool.input.safeParse(inputValue);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      throw new Error(`Invalid input for tool "${name}": ${path}${issue?.message ?? "validation failed"}`);
    }
    return tool.run(parsed.data, ctx);
  }
  return tool.run(inputValue, ctx);
}

export interface AgenthaulConfig {
  workspace?: WorkspaceConfig;
  check?: CheckConfig;
  /** Machine for `agenthaul run`. Default: the check machine. */
  run?: RunConfig;
  phone?: PhoneConfig;
  /** Batch CI iOS Simulator + macOS/Linux build & check configuration. */
  ios?: IosConfig;
  /** Where artifacts go. `default` is used when no sink is named. */
  sinks?: Record<string, Sink>;
  /** Opaque paired-capture definitions for `agenthaul evidence` / `agenthaul_evidence`. */
  evidence?: EvidenceConfig;
  /** Turborepo Remote Cache settings, automatically injected into `check` and `run` jobs. */
  cache?: TurboCacheConfig;
  /** Upload filter and pre-upload secret scan settings, on top of .gitignore and the built-in secret patterns. */
  sync?: SyncOptions;
  /** Local usage ledger and per-provider free-tier budget overrides (`agenthaul usage`). */
  usage?: UsageConfig;
  /** Repo-specific custom tools exposed via `agenthaul tool <name>` and `agenthaul mcp`. */
  tools?: Record<string, CustomToolConfig>;
}

export function defineConfig(config: AgenthaulConfig): AgenthaulConfig {
  return config;
}

const CONFIG_FILES = ["agenthaul.config.ts", "agenthaul.config.mts", "agenthaul.config.js", "agenthaul.config.mjs"];

/** Root configs win, then the hidden directory, then a tools-only installation. */
export function discoverConfig(root: string): string | undefined {
  for (const dir of ["", ".agenthaul", "tools/agenthaul"]) {
    for (const name of CONFIG_FILES) {
      const file = join(root, dir, name);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

export function makeCtx(root: string): Ctx {
  return { root, env: (name) => localEnv(name, root) };
}

const ProviderShapeSchema = z.looseObject({
  name: z.string().min(1),
  maxExecMs: z.number().positive(),
  create: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  lookup: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  wake: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  exec: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  write: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  read: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  destroy: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
});

const EphemeralSpecSchema = z.object({
  provider: ProviderShapeSchema,
  from: z.string().optional(),
  lifetimeMinutes: z.number().positive().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

const PersistentSpecSchema = z.object({
  provider: ProviderShapeSchema,
  persistent: z
    .object({
      id: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
    })
    .refine((p) => Boolean(p.id || p.name), "persistent machine needs id or name"),
  queue: z.boolean().optional(),
});

const MachineSpecSchema = z.union([PersistentSpecSchema, EphemeralSpecSchema]);

const SinkShapeSchema = z.looseObject({
  name: z.string().min(1),
  maxFiles: z.number().int().positive().optional(),
  put: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  publishPr: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function").optional(),
});

const BatchRunnerShapeSchema = z.looseObject({
  name: z.string().min(1),
  trigger: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  status: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  cancel: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  artifacts: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  downloadArtifact: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
});

const FnSchema = z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function");
const ZodTypeSchema = z.custom<z.ZodType>(
  (v) => typeof v === "object" && v !== null && typeof (v as { safeParse?: unknown }).safeParse === "function",
  "must be a Zod schema",
);
const ToolNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "tool name must start with a letter or digit and contain only letters, digits, '_' or '-'");
const BudgetUnitSchema = z.enum(["vcpuHours", "machineMinutes", "phoneHours", "usd"]);
const ProviderBudgetSchema = z.object({
  label: z.string().min(1).optional(),
  vcpus: z.number().positive().optional(),
  usdPerHour: z.number().nonnegative().optional(),
  limit: z.number().positive().optional(),
  unit: BudgetUnitSchema.optional(),
  warnAt: z.number().gt(0).lte(1).optional(),
  note: z.string().optional(),
});

const SecretScanConfigSchema = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().optional(),
    allowPaths: z.array(z.string().min(1)).optional(),
    allowPatterns: z
      .array(
        z.union([
          z
            .string()
            .min(1)
            .refine((pattern) => {
              try {
                return Boolean(new RegExp(pattern));
              } catch {
                return false;
              }
            }, "must be a valid regular expression"),
          z.instanceof(RegExp),
        ]),
      )
      .optional(),
    allowRules: z.array(z.string().min(1)).optional(),
    gitleaks: z.union([z.enum(["auto", "always", "never"]), z.boolean()]).optional(),
    gitleaksPath: z.string().min(1).optional(),
  }),
]);

const AgenthaulConfigSchema = z.object({
  workspace: z.object({
    machine: PersistentSpecSchema,
    idleCheck: z.string().trim().min(1).optional(),
    idleSeconds: z.number().int().positive().optional(),
    timeoutMinutes: z.number().positive().optional(),
  }).optional(),
  check: z
    .object({
      machine: MachineSpecSchema,
      setup: z.string().optional(),
      steps: z.record(z.string(), z.string()),
      defaultSteps: z.array(z.string()).optional(),
      forwardEnv: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      parallel: z.boolean().optional(),
      timeoutMinutes: z.number().positive().optional(),
      tailLines: z.number().int().positive().optional(),
    })
    .optional(),
  run: z
    .object({
      machine: MachineSpecSchema,
      timeoutMinutes: z.number().positive().optional(),
      forwardEnv: z.array(z.string()).optional(),
    })
    .optional(),
  phone: phoneConfigSchema(MachineSpecSchema, FnSchema).optional(),
  ios: z
    .object({
      runner: BatchRunnerShapeSchema.optional(),
      runners: z.record(z.string(), BatchRunnerShapeSchema).optional(),
      defaultRunner: z.string().min(1).optional(),
      workflow: z.string().min(1).optional(),
      harnessRef: z.string().min(1).optional(),
      device: z.string().min(1).optional(),
      machine: z.string().min(1).optional(),
      setup: z.string().optional(),
      buildCommand: z.string().optional(),
      appPath: z.string().optional(),
      appUrl: z.string().optional(),
      expoGo: z.object({ sdk: FnSchema }).optional(),
      prepare: FnSchema.optional(),
      maestro: z
        .object({
          dir: z.string().optional(),
          version: z.string().optional(),
          appId: z.string().optional(),
          env: FnSchema.optional(),
        })
        .optional(),
      checks: z.record(z.string(), z.string()).optional(),
      forwardEnv: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      timeoutMinutes: z.number().positive().optional(),
    })
    .refine((c) => Boolean(c.runner || (c.runners && Object.keys(c.runners).length > 0)), "ios config needs runner or runners")
    .optional(),
  sinks: z.record(z.string(), SinkShapeSchema).optional(),
  evidence: z
    .object({
      captures: z
        .array(
          z.object({
            name: z.string().min(1),
            run: z.string().min(1),
            outDir: z.string().min(1).optional(),
            env: z.record(z.string(), z.string()).optional(),
          }),
        )
        .min(1)
        .refine(
          (captures) => new Set(captures.map((c) => c.name)).size === captures.length,
          "evidence capture names must be unique",
        )
        .refine(
          (captures) => new Set(captures.map((c) => safePath(c.name))).size === captures.length,
          "evidence capture names must remain unique after sink path normalization",
        ),
      outDir: z.string().min(1).optional(),
      baseRef: z.string().min(1).optional(),
      sink: z.string().min(1).optional(),
      title: z.string().min(1).optional(),
      forwardEnv: z.array(z.string()).optional(),
      setup: z.string().optional(),
    })
    .optional(),
  cache: z
    .object({
      url: z
        .string()
        .min(1)
        .refine((v) => {
          try {
            normalizeCacheUrl(v);
            return true;
          } catch {
            return false;
          }
        }, "must be a valid http:// or https:// URL without query or fragment"),
      team: z.string().min(1).optional(),
      token: z.string().optional(),
      signatureKey: z.string().optional(),
      timeoutSeconds: z.number().positive().optional(),
      uploadTimeoutSeconds: z.number().positive().optional(),
      allowAnonymous: z.boolean().optional(),
    })
    .optional(),
  sync: z
    .object({
      exclude: z.array(z.string()).optional(),
      allow: z.array(z.string()).optional(),
      secretScan: SecretScanConfigSchema.optional(),
    })
    .optional(),
  usage: z
    .object({
      ledgerPath: z.string().min(1).optional(),
      warnAt: z.number().gt(0).lte(1).optional(),
      budgets: z
        .record(z.string().min(1), ProviderBudgetSchema)
        .refine(
          (budgets) =>
            Object.entries(budgets).every(
              ([name, b]) => b.limit === undefined || b.unit !== undefined || DEFAULT_PROVIDER_BUDGETS[name]?.unit !== undefined,
            ),
          "custom provider budget with limit needs a unit (vcpuHours, machineMinutes, phoneHours, or usd)",
        )
        .optional(),
    })
    .optional(),
  tools: z
    .record(
      ToolNameSchema,
      z.object({
        description: z.string().min(1),
        input: ZodTypeSchema.optional(),
        run: FnSchema,
      }),
    )
    .optional(),
});

/** Validate a loaded config object at runtime, failing fast with clear field paths. */
export function validateConfig(
  raw: unknown,
  source = "agenthaul config",
  options?: { silent?: boolean },
): AgenthaulConfig {
  const result = AgenthaulConfigSchema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new Error(`Invalid ${source}: ${path}${issue?.message ?? "validation failed"}`);
  }
  const config = raw as AgenthaulConfig;
  const { errors, warnings } = validateConfigCapabilities(config);
  if (!options?.silent) {
    for (const w of warnings) {
      log(`Warning: ${source}: ${w.path}: ${w.message}${w.suggestion ? ` ${w.suggestion}` : ""}`);
    }
  }
  const first = errors[0];
  if (first) {
    throw new Error(`Invalid ${source}: ${first.path}: ${first.message}${first.suggestion ? ` ${first.suggestion}` : ""}`);
  }
  return config;
}

/** Load and validate a specific config file relative to `root` (even outside a git checkout). */
export async function loadConfigFile(
  file: string,
  root: string,
  options?: { fresh?: boolean; silent?: boolean; sourceName?: string },
): Promise<AgenthaulConfig> {
  const sourceName = options?.sourceName ?? file;
  let importTarget = file;
  let tempFile: string | undefined;
  let queryFallback = false;

  if (options?.fresh) {
    const candidate = join(dirname(file), `.agenthaul-fresh-${randomUUID()}${extname(file) || ".mjs"}`);
    try {
      copyFileSync(file, candidate);
      importTarget = candidate;
      tempFile = candidate;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "EACCES" || code === "EROFS") {
        queryFallback = true;
      } else {
        throw error;
      }
    }
  }

  try {
    const url = pathToFileURL(importTarget);
    if (queryFallback) {
      url.searchParams.set("t", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    }
    const mod = (await import(url.href)) as { default?: unknown };
    if (!mod.default) throw new Error(`${sourceName} has no default export (use \`export default defineConfig({...})\`).`);
    return validateConfig(await resolveSdk(mod.default, root), sourceName, {
      ...(options?.silent !== undefined ? { silent: options.silent } : {}),
    });
  } finally {
    if (tempFile) {
      rmSync(tempFile, { force: true });
    }
  }
}

/** Validate proposed config source text using a sibling temp file before modifying `targetFile`. */
export async function validateConfigSource(
  content: string,
  targetFile: string,
  root: string,
  options?: { silent?: boolean },
): Promise<AgenthaulConfig> {
  const dir = dirname(targetFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tempFile = join(dir, `.agenthaul-validate-${randomUUID()}${extname(targetFile) || ".mjs"}`);
  writeFileSync(tempFile, content);
  try {
    return await loadConfigFile(tempFile, root, {
      fresh: true,
      sourceName: targetFile,
      ...(options?.silent !== undefined ? { silent: options.silent } : {}),
    });
  } finally {
    rmSync(tempFile, { force: true });
  }
}

/** Load the config: --config path, otherwise use the conventional project locations. */
export async function loadConfig(
  explicit?: string,
  cwd: string = process.cwd(),
  options?: { fresh?: boolean },
): Promise<{ config: AgenthaulConfig; root: string; file: string }> {
  const root = repoRoot(cwd);
  const file = explicit ? resolve(cwd, explicit) : discoverConfig(root);
  if (!file || !existsSync(file)) {
    throw new Error(`No agenthaul config found. Create ${CONFIG_FILES[0]} at ${root}, or pass --config <file>.`);
  }
  return { config: await loadConfigFile(file, root, options), root, file };
}
