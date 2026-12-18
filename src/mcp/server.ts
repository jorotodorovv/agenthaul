import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { runCustomTool, type AgenthaulConfig, type Ctx } from "../config.js";
import { raceAbort } from "../core/abort.js";
import { probeCache, resolveCacheConfig, resolveCacheEnv } from "../core/cache.js";
import type { GitHubOptions } from "../core/github.js";
import { errorMessage, parseJson } from "../core/json.js";
import { log } from "../core/log.js";
import { acquire, type Machine } from "../core/machine.js";
import { probe } from "../core/probe.js";
import { reap, specsFromConfig } from "../core/reaper.js";
import { summarizeUsage } from "../core/usage.js";
import { runCheck } from "../presets/check.js";
import { Phone, PhoneActStepSchema, phoneAt, phoneUp, type PhoneShot } from "../presets/phone/index.js";
import { phoneVerify } from "../presets/phone/verify.js";
import { runRemote } from "../presets/run.js";
import { commentOnPr, jobSummary, markdownTable, parseArtifactArg, upload, type Artifact } from "../reporters/index.js";
import { localSink } from "../sinks/index.js";

const resources = [
  { uri: "agenthaul://skill/SKILL.md", name: "Agenthaul skill", mimeType: "text/markdown" },
  { uri: "agenthaul://skill/references/pr-comment.md", name: "PR comment example", mimeType: "text/markdown" },
];

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_PROGRESS_HEARTBEAT_MS = 15_000;
const DEFAULT_PROGRESS_THROTTLE_MS = 2_000;
const DEFAULT_JOB_WAIT_SECONDS = 60;
const MAX_JOB_WAIT_SECONDS = 120;
const DEFAULT_SYNC_WAIT_SECONDS = 120;
const MAX_RETAINED_FINISHED_JOBS = 50;
const MAX_JOB_RECENT_EVENTS = 20;
const JOB_CANCEL_WAIT_MS = 5_000;

const PackageVersionSchema = z.object({ version: z.string() });

function packageVersion(): string {
  try {
    const pkg = parseJson(readFileSync(new URL("../../package.json", import.meta.url), "utf8"), PackageVersionSchema, "package.json");
    return pkg.version;
  } catch {
    return "0.0.0";
  }
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface ProgressReporter {
  /** Emit an immediate stage progress notification (when `progressToken` was provided). */
  emit(message: string, opts?: { total?: number }): void;
  /** Emit a throttled line-level detail progress notification (e.g. streamed command output). */
  detail(line: string): void;
  /** Stop the heartbeat timer and prevent any further progress notifications. */
  stop(): void;
}

interface ToolCallContext {
  progress: ProgressReporter;
  signal: AbortSignal;
}

interface RegisteredTool extends McpToolDefinition {
  schema: z.ZodType;
  supportsAsync?: boolean;
  handler: (args: unknown, callCtx: ToolCallContext) => Promise<McpToolResult>;
}

type JobStatus = "running" | "done" | "cancelled";

interface BackgroundJob {
  readonly id: string;
  readonly tool: string;
  readonly startedAt: number;
  finishedAt: number | undefined;
  status: JobStatus;
  stage: string;
  readonly recent: string[];
  result: McpToolResult | undefined;
  readonly controller: AbortController;
  completion: Promise<void>;
  readonly waiters: Set<() => void>;
  readonly progressListeners: Set<(message: string, isDetail: boolean) => void>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const InitializeParamsSchema = z
  .object({
    protocolVersion: z.string().optional(),
    capabilities: z.object({ roots: z.object({}).optional() }).optional(),
  })
  .optional();

const ProgressTokenSchema = z.union([z.string().min(1), z.number()]);

const ToolsCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.unknown().optional(),
  _meta: z
    .object({
      progressToken: ProgressTokenSchema.optional(),
    })
    .optional(),
});

const CancelledParamsSchema = z.object({
  requestId: z.union([z.string(), z.number()]),
  reason: z.string().optional(),
});

function zodToInputSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
  if (raw.type === "object") return raw;
  return { type: "object", properties: {}, additionalProperties: true };
}

function formatZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue?.message ?? "validation failed"}`;
}

function jsonText(value: unknown, isError = false): McpToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function appendShotImages(content: McpContentBlock[], shots: readonly PhoneShot[], includeImages: boolean): void {
  if (!includeImages) return;
  for (const shot of shots) {
    content.push({
      type: "image",
      data: Buffer.from(shot.bytes).toString("base64"),
      mimeType: "image/png",
    });
  }
}

function createNoopProgress(): ProgressReporter {
  return {
    emit() {},
    detail() {},
    stop() {},
  };
}

function createProgressReporter(
  token: string | number | undefined,
  label: string,
  send: (notification: JsonRpcNotification) => void,
  heartbeatMs: number,
  throttleMs: number,
): ProgressReporter {
  if (token === undefined) return createNoopProgress();

  let progress = 0;
  let stopped = false;
  let lastEmitAt = 0;
  let stageMessage = label;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = performance.now();

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const emitNow = (message: string, opts?: { total?: number; updateStage?: boolean }): void => {
    if (stopped) return;
    progress += 1;
    lastEmitAt = performance.now();
    if (opts?.updateStage !== false) stageMessage = message;
    send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress,
        ...(opts?.total !== undefined ? { total: opts.total } : {}),
        message,
      },
    });
    scheduleHeartbeat();
  };

  const scheduleHeartbeat = (): void => {
    clearTimer();
    if (stopped || heartbeatMs <= 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      const elapsedSec = Math.max(1, Math.round((performance.now() - startedAt) / 1000));
      emitNow(`${stageMessage} (${elapsedSec}s elapsed)`, { updateStage: false });
    }, heartbeatMs);
    timer.unref?.();
  };

  scheduleHeartbeat();

  return {
    emit(message, opts) {
      const cleaned = message.trim();
      if (!cleaned) return;
      emitNow(cleaned, opts);
    },
    detail(line) {
      if (stopped) return;
      const cleaned = line.trim().slice(0, 200);
      if (!cleaned) return;
      stageMessage = cleaned;
      if (performance.now() - lastEmitAt >= throttleMs) {
        emitNow(cleaned);
      }
    },
    stop() {
      stopped = true;
      clearTimer();
    },
  };
}

function walkRegularFiles(dir: string): string[] {
  const entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
  const out: string[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkRegularFiles(full));
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out;
}

type PublishFileInput = string | { file: string; description?: string | undefined; caption?: string | undefined };

function collectPublishArtifacts(root: string, files?: readonly PublishFileInput[], dir?: string): Artifact[] {
  const out: Artifact[] = [];
  const seen = new Set<string>();

  const pushFile = (file: string, description?: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    out.push({ file, ...(description !== undefined ? { description } : {}) });
  };

  for (const entry of files ?? []) {
    const parsed =
      typeof entry === "string"
        ? parseArtifactArg(entry)
        : {
            file: entry.file,
            ...((entry.description ?? entry.caption) !== undefined ? { description: entry.description ?? entry.caption } : {}),
          };
    const resolved = resolve(root, parsed.file);
    if (!existsSync(resolved)) {
      throw new Error(`File or directory not found: ${parsed.file}`);
    }
    const st = statSync(resolved);
    if (st.isDirectory()) {
      for (const f of walkRegularFiles(resolved)) {
        pushFile(f, parsed.description);
      }
    } else {
      pushFile(resolved, parsed.description);
    }
  }

  if (dir !== undefined) {
    const resolvedDir = resolve(root, dir);
    if (!existsSync(resolvedDir)) {
      throw new Error(`Directory not found: ${dir}`);
    }
    if (!statSync(resolvedDir).isDirectory()) {
      throw new Error(`Not a directory: ${dir}`);
    }
    for (const f of walkRegularFiles(resolvedDir)) {
      pushFile(f);
    }
  }

  return out;
}

function resolveConfiguredPath(value: string, base: string): string {
  return value === "~" || value.startsWith("~/") ? value : resolve(base, value);
}

interface ActiveRequestEntry {
  cancelled: boolean;
  controller: AbortController;
  stopProgress: () => void;
}

export interface McpServerOptions {
  /** Discover one trusted project from the client roots or launch directory. */
  global?: boolean;
  /** Input stream for newline-delimited JSON-RPC requests. Defaults to `process.stdin`. */
  input?: Readable;
  /** Output stream for newline-delimited JSON-RPC responses. Defaults to `process.stdout`. */
  output?: Writable;
  /** Whether `start()` attaches `SIGINT`/`SIGTERM` handlers to destroy open phones. Default true. */
  handleSignals?: boolean;
  /** Server version string reported in `initialize`. Defaults to agenthaul's `package.json` version. */
  version?: string;
  /**
   * Interval in ms between keepalive `notifications/progress` heartbeats when a client supplies `_meta.progressToken`.
   * Set to `0` to disable periodic heartbeats. Default `15000`.
   */
  progressHeartbeatMs?: number;
  /** Minimum interval in ms between throttled line-level progress updates. Default `2000`. */
  progressThrottleMs?: number;
  /**
   * Default soft wait budget in ms for synchronous calls to async-capable tools before detaching into a
   * background job and returning a `jobId`. Default `120000` (120s) to stay safely under fixed MCP client
   * RPC timeouts (e.g. 180s).
   */
  syncWaitMs?: number;
  /** Optional GitHub client options forwarded to `commentOnPr` in `agenthaul_publish`. */
  github?: GitHubOptions;
  /** Optional `fetch` implementation forwarded to `probeCache` in `agenthaul_cache_status`. */
  cacheFetch?: typeof fetch;
}

/** Zero-dependency concurrent newline-delimited JSON-RPC 2.0 MCP stdio server backed by `agenthaul.config.*`. */
export class McpServer {
  readonly #config: AgenthaulConfig;
  readonly #workspace?: Workspace;
  #clientRoots = false;
  readonly #ctx: Ctx;
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #handleSignals: boolean;
  readonly #version: string;
  readonly #progressHeartbeatMs: number;
  readonly #progressThrottleMs: number;
  readonly #syncWaitMs: number;
  readonly #githubOptions: GitHubOptions | undefined;
  readonly #cacheFetch: typeof fetch | undefined;
  readonly #tools = new Map<string, RegisteredTool>();
  readonly #activePhones = new Map<string, Phone>();
  readonly #inFlightMachines = new Map<string, Machine>();
  readonly #jobs = new Map<string, BackgroundJob>();
  readonly #phoneLocks = new Map<string, Promise<void>>();
  readonly #activeRequests = new Map<string | number, ActiveRequestEntry>();
  #cleanupPromise: Promise<void> | undefined;
  #shuttingDown = false;

  constructor(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}) {
    this.#config = config;
    this.#ctx = ctx;
    this.#input = options.input ?? process.stdin;
    this.#output = options.output ?? process.stdout;
    this.#handleSignals = options.handleSignals ?? true;
    this.#version = options.version ?? packageVersion();
    this.#progressHeartbeatMs = options.progressHeartbeatMs ?? DEFAULT_PROGRESS_HEARTBEAT_MS;
    this.#progressThrottleMs = options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
    this.#syncWaitMs = options.syncWaitMs ?? DEFAULT_SYNC_WAIT_SECONDS * 1000;
    this.#githubOptions = options.github;
    this.#cacheFetch = options.cacheFetch;
    if (options.global) this.#workspace = new Workspace(message => this.#writeMessage(message));
    else this.#registerTools();
  }

  #writeMessage(message: JsonRpcResponse | JsonRpcNotification): void {
    if (this.#output.writableEnded || this.#output.destroyed) return;
    this.#output.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Serialize operations that target the same phone machine id (`phone_act`, `phone_maestro`, `phone_session down`),
   * while allowing operations on different phones and unrelated tools to run concurrently.
   */
  async #withPhoneLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#phoneLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.catch(() => undefined).then(() => next);
    this.#phoneLocks.set(id, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#phoneLocks.get(id) === tail) {
        this.#phoneLocks.delete(id);
      }
    }
  }

  async #trackMachines<T>(fn: (onMachine: (machine: Machine) => void) => Promise<T>): Promise<T> {
    const ownedIds = new Set<string>();
    const onMachine = (machine: Machine): void => {
      if (!machine.owned) return;
      ownedIds.add(machine.id);
      this.#inFlightMachines.set(machine.id, machine);
    };
    try {
      return await fn(onMachine);
    } finally {
      for (const id of ownedIds) {
        this.#inFlightMachines.delete(id);
      }
    }
  }

  #recordJobStage(job: BackgroundJob, message: string, isDetail: boolean): void {
    const cleaned = message.trim().slice(0, 200);
    if (!cleaned) return;
    job.stage = cleaned;
    if (!isDetail) {
      job.recent.push(cleaned);
      if (job.recent.length > MAX_JOB_RECENT_EVENTS) {
        job.recent.shift();
      }
    }
    for (const listener of job.progressListeners) {
      listener(cleaned, isDetail);
    }
  }

  #jobSnapshot(job: BackgroundJob): {
    jobId: string;
    tool: string;
    status: JobStatus;
    stage: string;
    elapsedMs: number;
    recent: string[];
  } {
    return {
      jobId: job.id,
      tool: job.tool,
      status: job.status,
      stage: job.stage,
      elapsedMs: Math.round((job.finishedAt ?? performance.now()) - job.startedAt),
      recent: [...job.recent],
    };
  }

  #pruneFinishedJobs(): void {
    const finished = [...this.#jobs.values()].filter((j) => j.status !== "running");
    if (finished.length <= MAX_RETAINED_FINISHED_JOBS) return;
    finished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const job of finished.slice(0, finished.length - MAX_RETAINED_FINISHED_JOBS)) {
      this.#jobs.delete(job.id);
    }
  }

  #createBackgroundJob(
    tool: RegisteredTool,
    args: unknown,
    initialListener?: (message: string, isDetail: boolean) => void,
  ): BackgroundJob {
    const id = `job-${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    const job: BackgroundJob = {
      id,
      tool: tool.name,
      startedAt: performance.now(),
      finishedAt: undefined,
      status: "running",
      stage: `Starting ${tool.name}...`,
      recent: [],
      result: undefined,
      controller,
      completion: Promise.resolve(),
      waiters: new Set(),
      progressListeners: new Set(initialListener ? [initialListener] : []),
    };
    let stopped = false;
    const progress: ProgressReporter = {
      emit: (message) => {
        if (!stopped) this.#recordJobStage(job, message, false);
      },
      detail: (line) => {
        if (!stopped) this.#recordJobStage(job, line, true);
      },
      stop: () => {
        stopped = true;
      },
    };
    job.completion = (async () => {
      try {
        const result = await tool.handler(args, { progress, signal: controller.signal });
        if (controller.signal.aborted) {
          job.status = "cancelled";
        } else {
          job.result = result;
          job.status = "done";
        }
      } catch (error) {
        if (controller.signal.aborted) {
          job.status = "cancelled";
        } else {
          job.result = jsonText(errorMessage(error), true);
          job.status = "done";
        }
      } finally {
        progress.stop();
        job.finishedAt = performance.now();
        for (const wake of job.waiters) wake();
        job.waiters.clear();
        job.progressListeners.clear();
        if (this.#jobs.has(job.id)) {
          this.#pruneFinishedJobs();
        }
      }
    })();
    return job;
  }

  #waitForJob(job: BackgroundJob, waitMs: number, signal: AbortSignal): Promise<void> {
    if (job.status !== "running" || waitMs <= 0 || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolveWait) => {
      if (job.status !== "running" || signal.aborted) {
        resolveWait();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        job.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolveWait();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      job.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #startBackgroundJob(tool: RegisteredTool, args: unknown): McpToolResult {
    if (this.#shuttingDown) {
      return jsonText({ ok: false, error: "MCP server is shutting down." }, true);
    }
    const job = this.#createBackgroundJob(tool, args);
    this.#jobs.set(job.id, job);
    return jsonText({
      ok: true,
      jobId: job.id,
      tool: job.tool,
      status: job.status,
      stage: job.stage,
      elapsedMs: Math.round(performance.now() - job.startedAt),
    });
  }

  #register<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    handler: (args: z.infer<S>, callCtx: ToolCallContext) => Promise<McpToolResult>,
    supportsAsync = false,
  ): void {
    const defaultWaitLabel =
      this.#syncWaitMs >= 1000 ? `${Math.round(this.#syncWaitMs / 1000)}s` : `${this.#syncWaitMs}ms`;
    this.#tools.set(name, {
      name,
      description: supportsAsync
        ? `${description} Automatically detaches into a background job after \`waitSeconds\` (default ${defaultWaitLabel}, max ${MAX_JOB_WAIT_SECONDS}s) and returns \`{ status: "running", jobId }\` to avoid MCP client RPC timeouts (e.g. 180s). Pass \`async: true\` to return a \`jobId\` immediately and poll with \`agenthaul_job\` instead of falling back to the CLI.`
        : description,
      inputSchema: zodToInputSchema(schema),
      schema,
      ...(supportsAsync ? { supportsAsync: true } : {}),
      handler: (args, callCtx) => handler(args as z.infer<S>, callCtx),
    });
  }

  #registerTools(): void {
    const config = this.#config;
    const ctx = this.#ctx;
    const defaultSyncWaitSeconds = Math.round(this.#syncWaitMs / 1000);
    const asyncFields = {
      async: z
        .boolean()
        .optional()
        .describe("Return a jobId immediately and poll with agenthaul_job instead of waiting."),
      waitSeconds: z
        .number()
        .min(0)
        .max(MAX_JOB_WAIT_SECONDS)
        .optional()
        .describe(
          `Soft wait budget in seconds before detaching into a background job (default ${defaultSyncWaitSeconds}, max ${MAX_JOB_WAIT_SECONDS}).`,
        ),
    };

    if (config.check) {
      const checkConfig = config.check;
      const checkSchema = z.object({
        steps: z.array(z.string().min(1)).optional(),
        skipSecretScan: z.boolean().optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_check",
        `Run configured repository checks remotely (${Object.keys(checkConfig.steps).join(", ")}). Prefer \`async: true\` for multi-step or cold-cache runs.`,
        checkSchema,
        async (args, { progress, signal }) =>
          this.#trackMachines(async (onMachine) => {
            const stepList = (args.steps?.length ? args.steps : (checkConfig.defaultSteps ?? Object.keys(checkConfig.steps))).join(", ");
            progress.emit(`Starting remote check (${stepList})...`);
            const sync = args.skipSecretScan ? { ...config.sync, secretScan: false } : config.sync;
            const r = await runCheck(checkConfig, ctx, args.steps ?? [], {
              ...(sync !== undefined ? { sync } : {}),
              ...(config.cache !== undefined ? { cache: config.cache } : {}),
              signal,
              onMachine,
              onOutput: (text) => {
                process.stderr.write(text);
                for (const line of text.split(/\r?\n/)) {
                  const trimmed = line.trim();
                  if (!trimmed || line.startsWith("    ")) continue;
                  progress.emit(trimmed);
                }
              },
            });
            return jsonText({ ok: r.ok, steps: r.steps, logsDir: r.logs }, !r.ok);
          }),
        true,
      );
    }

    if (config.run || config.check) {
      const spec = config.run?.machine ?? config.check?.machine;
      if (spec) {
        const runSchema = z.object({
          command: z.string().min(1),
          artifacts: z.array(z.string().min(1)).optional(),
          out: z.string().min(1).optional(),
          timeoutMinutes: z.number().int().positive().optional(),
          skipSecretScan: z.boolean().optional(),
          ...asyncFields,
        });
        this.#register(
          "agenthaul_run",
          "Run an arbitrary shell command in the uploaded repository working tree on a remote machine. Prefer `async: true` for builds, installs, or long-running commands.",
          runSchema,
          async (args, { progress, signal }) =>
            this.#trackMachines(async (onMachine) => {
              progress.emit("Starting remote command...");
              const env: Record<string, string> = {};
              for (const name of config.run?.forwardEnv ?? []) {
                const v = ctx.env(name);
                if (v !== undefined) env[name] = v;
              }
              const lines: string[] = [];
              const artifactsDir = args.artifacts?.length ? resolve(args.out ?? "agenthaul-artifacts") : undefined;
              const sync = args.skipSecretScan ? { ...config.sync, secretScan: false } : config.sync;
              const code = await runRemote(spec, ctx, {
                command: args.command,
                ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}),
                ...(args.out !== undefined ? { out: args.out } : {}),
                timeoutMinutes: args.timeoutMinutes ?? config.run?.timeoutMinutes ?? 30,
                env,
                ...(sync !== undefined ? { sync } : {}),
                ...(config.cache !== undefined ? { cache: config.cache } : {}),
                signal,
                onMachine,
                onLine: (line) => {
                  lines.push(line);
                  process.stderr.write(`${line}\n`);
                  progress.detail(line);
                },
              });
              return jsonText(
                {
                  ok: code === 0,
                  code,
                  output: lines.join("\n"),
                  ...(artifactsDir !== undefined ? { artifactsDir } : {}),
                },
                code !== 0,
              );
            }),
          true,
        );
      }
    }

    if (config.phone) {
      const phoneConfig = config.phone;

      const phoneVerifySchema = z.object({
        flow: z.string().min(1).optional(),
        steps: z.array(PhoneActStepSchema).optional(),
        pr: z.number().int().positive().optional(),
        sink: z.string().min(1).optional(),
        title: z.string().min(1).optional(),
        prefix: z.string().min(1).optional(),
        failOn: z.array(z.string().min(1)).optional(),
        out: z.string().min(1).optional(),
        skipPrepare: z.boolean().optional(),
        keepOnFailure: z.boolean().optional(),
        args: z.record(z.string(), z.string()).optional(),
        includeImages: z.boolean().optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_phone_verify",
        "Atomically boot a cloud Android phone, run prepare/act/Maestro/logcat checks, optionally publish screenshots, and destroy the VM (unless `keepOnFailure` is true and verification fails). Prefer `async: true` on slower providers, image rebuilds, or multi-flow suites.",
        phoneVerifySchema,
        async (args, { progress, signal }) =>
          this.#trackMachines(async (onMachine) => {
            const r = await phoneVerify(config, ctx, {
              ...(args.flow !== undefined ? { flow: args.flow } : {}),
              ...(args.steps !== undefined ? { steps: args.steps } : {}),
              ...(args.pr !== undefined ? { pr: args.pr } : {}),
              ...(args.sink !== undefined ? { sink: args.sink } : {}),
              ...(args.title !== undefined ? { title: args.title } : {}),
              ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
              ...(args.failOn !== undefined ? { failOn: args.failOn } : {}),
              ...(args.out !== undefined ? { out: args.out } : {}),
              ...(args.skipPrepare !== undefined ? { skipPrepare: args.skipPrepare } : {}),
              ...(args.keepOnFailure !== undefined ? { keepOnFailure: args.keepOnFailure } : {}),
              ...(args.args !== undefined ? { args: args.args } : {}),
              onProgress: (message) => progress.emit(message),
              signal,
              onMachine,
            });
            const summary = {
              ok: r.ok,
              outDir: r.outDir,
              runId: r.runId,
              ...(r.kept && r.machineId !== undefined ? { kept: true, machineId: r.machineId } : {}),
              ...(r.act !== undefined
                ? {
                    act: {
                      ok: r.act.ok,
                      completed: r.act.completed,
                      ...(r.act.ui !== undefined ? { ui: r.act.ui } : {}),
                      ...(r.act.error !== undefined ? { error: r.act.error } : {}),
                    },
                  }
                : {}),
              ...(r.maestro !== undefined ? { maestro: r.maestro } : {}),
              ...(r.logcat !== undefined ? { logcat: r.logcat } : {}),
              screenshots: r.shots.map((s) => ({
                path: s.path,
                ...(s.caption !== undefined ? { caption: s.caption } : {}),
              })),
              ...(r.published !== undefined ? { published: r.published } : {}),
              ...(r.prCommentUrl !== undefined ? { prCommentUrl: r.prCommentUrl } : {}),
              ...(r.error !== undefined ? { error: r.error } : {}),
            };
            const content: McpContentBlock[] = [{ type: "text", text: JSON.stringify(summary, null, 2) }];
            appendShotImages(content, r.shots, args.includeImages !== false);
            return { content, ...(!r.ok ? { isError: true } : {}) };
          }),
        true,
      );

      const phoneSessionSchema = z.object({
        action: z.enum(["up", "down"]),
        id: z.string().min(1).optional(),
        skipPrepare: z.boolean().optional(),
        args: z.record(z.string(), z.string()).optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_phone_session",
        "Start (`up`) or destroy (`down`) an interactive cloud Android phone session. Open phones are auto-destroyed when the MCP session ends. Prefer `async: true` for `up` when booting cold or rebuilding images.",
        phoneSessionSchema,
        async (args, { progress, signal }) => {
          if (args.action === "up") {
            return this.#trackMachines(async (onMachine) => {
              progress.emit("Booting cloud phone...");
              const phone = await phoneUp(phoneConfig, ctx, {
                ...(args.skipPrepare !== undefined ? { skipPrepare: args.skipPrepare } : {}),
                ...(args.args !== undefined ? { args: args.args } : {}),
                signal,
                onMachine,
              });
              if (this.#shuttingDown || signal.aborted) {
                await phone.machine.destroy().catch(() => undefined);
                return jsonText({ ok: false, action: "up", error: "MCP server is shutting down." }, true);
              }
              this.#activePhones.set(phone.machine.id, phone);
              progress.emit(`Phone ready (${phone.machine.id})`);
              return jsonText({ ok: true, action: "up", id: phone.machine.id });
            });
          }
          if (!args.id) {
            return jsonText({ ok: false, error: 'Missing required "id" for action "down".' }, true);
          }
          const phoneId = args.id;
          return this.#withPhoneLock(phoneId, async () => {
            progress.emit(`Destroying cloud phone (${phoneId})...`);
            const tracked = this.#activePhones.get(phoneId);
            if (tracked) {
              this.#activePhones.delete(phoneId);
              await tracked.machine.destroy();
            } else {
              const attached = await phoneAt(phoneConfig, ctx, phoneId);
              try {
                await attached.machine.destroy();
              } finally {
                await attached.machine.close();
              }
            }
            return jsonText({ ok: true, action: "down", id: phoneId });
          });
        },
        true,
      );

      const phoneActSchema = z.object({
        id: z.string().min(1),
        steps: z.array(PhoneActStepSchema).min(1),
        includeImages: z.boolean().optional(),
        logcatFailOn: z.array(z.string().min(1)).optional(),
      });
      this.#register(
        "agenthaul_phone_act",
        "Run a batch of UI/adb/screenshot steps on an open cloud Android phone, returning the latest UI tree and inline PNG screenshots.",
        phoneActSchema,
        async (args, { progress }) =>
          this.#withPhoneLock(args.id, async () => {
            progress.emit(`Running ${args.steps.length} step(s) on phone ${args.id}...`);
            const tracked = this.#activePhones.get(args.id);
            const phone = tracked ?? (await phoneAt(phoneConfig, ctx, args.id));
            try {
              const act = await phone.act(args.steps);
              let logcat: { text: string; hits: string[] } | undefined;
              if (args.logcatFailOn?.length) {
                progress.emit("Checking React Native logcat...");
                logcat = await phone.logcat(args.logcatFailOn);
              }
              const logcatFailed = Boolean(logcat && logcat.hits.length > 0);
              const ok = act.ok && !logcatFailed;
              const errors: string[] = [];
              if (act.error) errors.push(act.error);
              if (logcatFailed && logcat) {
                errors.push(`Found ${logcat.hits.length} logcat line(s) matching logcatFailOn.`);
              }
              const summary = {
                ok,
                completed: act.completed,
                ...(act.ui !== undefined ? { ui: act.ui } : {}),
                shots: act.shots.map((s) => ({
                  path: s.path,
                  ...(s.caption !== undefined ? { caption: s.caption } : {}),
                })),
                ...(logcat !== undefined ? { logcat } : {}),
                ...(errors.length ? { error: errors.join(" ") } : {}),
              };
              const content: McpContentBlock[] = [{ type: "text", text: JSON.stringify(summary, null, 2) }];
              appendShotImages(content, act.shots, args.includeImages !== false);
              return { content, ...(!ok ? { isError: true } : {}) };
            } finally {
              if (!tracked) await phone.machine.close();
            }
          }),
      );

      const phoneMaestroSchema = z.object({
        id: z.string().min(1),
        flow: z.string().min(1).optional(),
        out: z.string().min(1).optional(),
        includeImages: z.boolean().optional(),
        logcatFailOn: z.array(z.string().min(1)).optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_phone_maestro",
        "Run a Maestro flow or suite on an open cloud Android phone session, returning captured screenshots inline and optional logcat checks. Prefer `async: true` for multi-flow suites.",
        phoneMaestroSchema,
        async (args, { progress, signal }) =>
          this.#withPhoneLock(args.id, async () => {
            progress.emit(`Running Maestro flows${args.flow ? ` (${args.flow})` : ""} on phone ${args.id}...`);
            const tracked = this.#activePhones.get(args.id);
            const phone = tracked ?? (await raceAbort(phoneAt(phoneConfig, ctx, args.id), signal));
            try {
              const outDir = args.out ? resolve(ctx.root, args.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-maestro-"));
              mkdirSync(outDir, { recursive: true });
              const maestro = await raceAbort(phone.maestro(args.flow, outDir), signal);
              const shots: PhoneShot[] = maestro.files.map((file) => ({
                path: file,
                bytes: new Uint8Array(readFileSync(file)),
              }));
              let logcat: { text: string; hits: string[] } | undefined;
              if (args.logcatFailOn?.length) {
                progress.emit("Checking React Native logcat...");
                logcat = await raceAbort(phone.logcat(args.logcatFailOn), signal);
              }
              const maestroOk = maestro.code === 0;
              const logcatFailed = Boolean(logcat && logcat.hits.length > 0);
              const ok = maestroOk && !logcatFailed;
              const errors: string[] = [];
              if (!maestroOk) {
                errors.push(`Maestro exited with code ${maestro.code ?? "null"}.`);
              }
              if (logcatFailed && logcat) {
                errors.push(`Found ${logcat.hits.length} logcat line(s) matching logcatFailOn.`);
              }
              const summary = {
                ok,
                id: args.id,
                outDir,
                maestro,
                screenshots: shots.map((s) => ({ path: s.path })),
                ...(logcat !== undefined ? { logcat } : {}),
                ...(errors.length ? { error: errors.join(" ") } : {}),
              };
              const content: McpContentBlock[] = [{ type: "text", text: JSON.stringify(summary, null, 2) }];
              appendShotImages(content, shots, args.includeImages !== false);
              return { content, ...(!ok ? { isError: true } : {}) };
            } finally {
              if (!tracked) await phone.machine.close();
            }
          }),
        true,
      );
    }

    if (config.check || config.run || config.phone) {
      const jobSchema = z.object({
        action: z.enum(["wait", "cancel", "list"]),
        id: z.string().min(1).optional(),
        waitSeconds: z
          .number()
          .min(0)
          .max(MAX_JOB_WAIT_SECONDS)
          .optional()
          .describe(
            `Seconds to wait for completion (default ${DEFAULT_JOB_WAIT_SECONDS}, max ${MAX_JOB_WAIT_SECONDS}; 0 for an instant status check).`,
          ),
      });
      this.#register(
        "agenthaul_job",
        `Wait for, cancel, or list background jobs (started with \`async: true\` or auto-detached after \`waitSeconds\`). \`wait\` polls up to \`waitSeconds\` (default ${DEFAULT_JOB_WAIT_SECONDS}, max ${MAX_JOB_WAIT_SECONDS}) so each RPC stays under client timeouts (e.g. 180s), returning the original tool result (including inline screenshots) once finished.`,
        jobSchema,
        async (args, { progress, signal }) => {
          if (args.action === "list") {
            return jsonText({ ok: true, jobs: [...this.#jobs.values()].map((j) => this.#jobSnapshot(j)) });
          }
          if (!args.id) {
            return jsonText({ ok: false, error: `Missing required "id" for action "${args.action}".` }, true);
          }
          const job = this.#jobs.get(args.id);
          if (!job) {
            return jsonText({ ok: false, error: `Unknown job: ${args.id}` }, true);
          }
          if (args.action === "cancel") {
            if (job.status === "running") {
              job.controller.abort("cancelled by agenthaul_job");
              await Promise.race([
                job.completion,
                raceAbort(
                  new Promise<void>((r) => {
                    const t = setTimeout(r, JOB_CANCEL_WAIT_MS);
                    t.unref?.();
                  }),
                  signal,
                ).catch(() => undefined),
              ]);
            }
            return jsonText({ ok: true, jobId: job.id, tool: job.tool, status: job.status === "running" ? "cancelled" : job.status });
          }
          const waitMs = Math.round((args.waitSeconds ?? DEFAULT_JOB_WAIT_SECONDS) * 1000);
          if (job.status === "running" && waitMs > 0) {
            progress.emit(job.stage);
            const onProgress = (message: string, isDetail: boolean): void => {
              if (isDetail) progress.detail(message);
              else progress.emit(message);
            };
            job.progressListeners.add(onProgress);
            try {
              await this.#waitForJob(job, waitMs, signal);
            } finally {
              job.progressListeners.delete(onProgress);
            }
          }
          if (job.status === "done" && job.result) {
            return job.result;
          }
          if (job.status === "cancelled") {
            return jsonText({ ok: false, ...this.#jobSnapshot(job), error: "Job cancelled." }, true);
          }
          return jsonText({ ok: true, ...this.#jobSnapshot(job) });
        },
      );
    }

    const hasSinks = Boolean(config.sinks && Object.keys(config.sinks).length > 0);
    if (hasSinks || config.phone || config.ios) {
      const publishFileSchema = z.union([
        z.string().min(1),
        z.object({
          file: z.string().min(1),
          description: z.string().optional(),
          caption: z.string().optional(),
        }),
      ]);
      const publishSchema = z.object({
        markdown: z.string().regex(/\S/).optional().describe("Finished PR comment with uploaded URLs. Supply pr and omit files and dir."),
        files: z.array(publishFileSchema).min(1).optional(),
        dir: z.string().min(1).optional(),
        sink: z.string().min(1).optional(),
        pr: z.number().int().positive().optional(),
        title: z.string().min(1).optional(),
        prefix: z.string().min(1).optional(),
        updateComment: z.boolean().optional(),
      });
      this.#register(
        "agenthaul_publish",
        "Upload files and optionally comment as a table. For a custom layout, upload without pr, then post the finished markdown with pr.",
        publishSchema,
        async (args, { progress }) => {
          const title = args.title ?? "Screenshots";
          const commentOptions = {
            ...this.#githubOptions,
            ...(args.updateComment ? { update: true, marker: `<!-- agenthaul:publish:${title} -->` } : {}),
          };
          if (args.markdown !== undefined) {
            if (args.pr === undefined || args.files || args.dir) {
              return jsonText({ ok: false, error: 'Use "markdown" with "pr" and without "files" or "dir".' }, true);
            }
            const prCommentUrl = await commentOnPr(args.pr, args.markdown, commentOptions);
            return jsonText({ ok: true, markdown: args.markdown, prCommentUrl });
          }
          if (!args.files?.length && !args.dir) {
            return jsonText({ ok: false, error: 'Provide at least one of "files" or "dir".' }, true);
          }
          const sinkName = args.sink ?? "default";
          const sink =
            config.sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
          if (!sink) {
            return jsonText({ ok: false, error: `No sink named ${sinkName} in the config.` }, true);
          }
          const items = collectPublishArtifacts(ctx.root, args.files, args.dir);
          if (!items.length) {
            return jsonText({ ok: false, error: "No files found to publish." }, true);
          }
          const prefix = args.prefix ?? (args.pr !== undefined ? `pr-${args.pr}` : "uploads");
          progress.emit(`Uploading ${items.length} file(s) to sink "${sinkName}"...`);
          const published = await upload(sink, items, prefix);
          const markdown = markdownTable(published, title);
          let prCommentUrl: string | undefined;
          if (args.pr !== undefined) {
            progress.emit(`${args.updateComment ? "Updating" : "Posting"} comment on PR #${args.pr}...`);
            prCommentUrl = await commentOnPr(args.pr, markdown, commentOptions);
            log(`Commented: ${prCommentUrl}`);
          }
          const addedJobSummary = jobSummary(markdown);
          if (addedJobSummary) log("Added to the GitHub job summary.");
          return jsonText({
            ok: true,
            sink: sinkName,
            prefix,
            published,
            markdown,
            ...(prCommentUrl !== undefined ? { prCommentUrl } : {}),
            jobSummary: addedJobSummary,
          });
        },
      );
    }

    const hasMachines = specsFromConfig(config).length > 0;
    if (hasMachines) {
      const reapSchema = z.object({
        dryRun: z.boolean().optional(),
        all: z.boolean().optional(),
      });
      this.#register(
        "agenthaul_reap",
        "List or delete expired (or with `all: true`, all non-persistent) agenthaul-labelled cloud machines.",
        reapSchema,
        async (args, { progress }) => {
          progress.emit(args.dryRun ? "Listing agenthaul machines..." : "Reaping agenthaul machines...");
          const r = await reap(config, {
            dryRun: args.dryRun ?? false,
            all: args.all ?? false,
          });
          return jsonText(r, r.errors.length > 0);
        },
      );

      const probeJobs: ("check" | "run" | "phone")[] = [];
      if (config.check) probeJobs.push("check");
      if (config.run || config.check) probeJobs.push("run");
      if (config.phone) probeJobs.push("phone");
      const firstJob = probeJobs[0];
      if (firstJob) {
        const probeSchema = z.object({
          job: z.enum([firstJob, ...probeJobs.slice(1)]),
        });
        this.#register(
          "agenthaul_probe",
          `Inspect capabilities (KVM, CPUs, memory, disk, tools) of a configured machine (${probeJobs.join(", ")}).`,
          probeSchema,
          async (args, { progress }) => {
            const spec =
              args.job === "phone"
                ? config.phone?.machine
                : args.job === "run"
                  ? (config.run?.machine ?? config.check?.machine)
                  : config.check?.machine;
            if (!spec) {
              return jsonText({ ok: false, error: `No ${args.job} machine configured.` }, true);
            }
            progress.emit(`Probing ${args.job} machine...`);
            const machine = await acquire(spec, "probe");
            try {
              const caps = await probe(machine);
              return jsonText({ provider: machine.provider.name, id: machine.id, ...caps });
            } finally {
              await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
            }
          },
        );
      }
    }

    if (hasMachines || config.usage !== undefined) {
      const usageSchema = z.object({
        month: z.string().min(1).optional(),
        all: z.boolean().optional(),
        provider: z.string().min(1).optional(),
        ledger: z.string().min(1).optional(),
      });
      this.#register(
        "agenthaul_usage",
        "Summarize monthly machine-minutes and phone-hours from the local usage ledger against free-tier budgets.",
        usageSchema,
        async (args) => {
          const ledgerPath = args.ledger
            ? resolveConfiguredPath(args.ledger, ctx.root)
            : config.usage?.ledgerPath
              ? resolveConfiguredPath(config.usage.ledgerPath, ctx.root)
              : undefined;
          const summary = summarizeUsage({
            ...(ledgerPath !== undefined ? { ledgerPath } : {}),
            ...(args.month !== undefined ? { month: args.month } : {}),
            ...(args.provider !== undefined ? { provider: args.provider } : {}),
            ...(args.all !== undefined ? { all: args.all } : {}),
            ...(config.usage !== undefined ? { config: config.usage } : {}),
          });
          return jsonText(summary);
        },
      );
    }

    if (config.cache !== undefined) {
      const rawCacheConfig = config.cache;
      const cacheStatusSchema = z.object({
        probe: z.boolean().optional(),
      });
      this.#register(
        "agenthaul_cache_status",
        "Verify configured Turborepo remote cache reachability (and optional PUT/HEAD/GET/DELETE roundtrip with `probe: true`).",
        cacheStatusSchema,
        async (args, { progress }) => {
          const cacheConfig = resolveCacheConfig(rawCacheConfig, ctx.env);
          const signed = Boolean(cacheConfig.signatureKey?.trim());
          const allowAnonymous = Boolean(cacheConfig.allowAnonymous);
          const envEnabled = Object.keys(resolveCacheEnv(cacheConfig, { silent: true })).length > 0;
          progress.emit(`${args.probe ? "Probing" : "Checking"} remote cache...`);
          const result = await probeCache(cacheConfig, {
            roundtrip: args.probe ?? false,
            ...(this.#cacheFetch !== undefined ? { fetch: this.#cacheFetch } : {}),
          });
          return jsonText({ ...result, signed, allowAnonymous, envEnabled }, !result.ok);
        },
      );
    }

    for (const [key, tool] of Object.entries(config.tools ?? {})) {
      const mcpName = `agenthaul_tool_${key}`;
      const schema = tool.input ?? z.object({});
      this.#tools.set(mcpName, {
        name: mcpName,
        description: tool.description,
        inputSchema: zodToInputSchema(schema),
        schema,
        handler: async (args) => {
          const result = await runCustomTool(tool, args, ctx, key);
          if (result === undefined) return jsonText("ok");
          return jsonText(result);
        },
      });
    }
  }

  /** Tool definitions advertised by `tools/list`. */
  listTools(): McpToolDefinition[] {
    return [...this.#tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }

  /** Machine ids of ephemeral phones currently tracked by this MCP session. */
  activePhoneIds(): string[] {
    return [...this.#activePhones.keys()];
  }

  /** Abort running background jobs and destroy every open phone and in-flight ephemeral machine (idempotent). */
  async cleanup(): Promise<void> {
    if (this.#cleanupPromise) return this.#cleanupPromise;
    const runningJobs: Promise<void>[] = [];
    for (const job of this.#jobs.values()) {
      if (job.status === "running") {
        job.controller.abort("server shutting down");
        runningJobs.push(job.completion);
      }
    }
    const phones = [...this.#activePhones.values()];
    this.#activePhones.clear();
    if (!phones.length && !runningJobs.length && !this.#inFlightMachines.size) return;
    this.#cleanupPromise = (async () => {
      const destroyMachine = async (machine: Machine): Promise<void> => {
        try {
          await machine.destroy();
        } catch (error) {
          log(`Failed to destroy machine ${machine.id}: ${errorMessage(error)}`);
        }
      };
      const jobWait = runningJobs.length
        ? Promise.race([
            Promise.allSettled(runningJobs),
            new Promise<void>((r) => {
              const t = setTimeout(r, JOB_CANCEL_WAIT_MS);
              t.unref?.();
            }),
          ])
        : Promise.resolve();
      if (phones.length) {
        log(`Cleaning up ${phones.length} open phone session(s)...`);
      }
      await Promise.allSettled([...phones.map((phone) => destroyMachine(phone.machine)), jobWait]);
      const activeIds = new Set(phones.map((phone) => phone.machine.id));
      const remaining = [...this.#inFlightMachines.values()].filter((m) => !activeIds.has(m.id));
      this.#inFlightMachines.clear();
      if (remaining.length) {
        log(`Cleaning up ${remaining.length} in-flight ephemeral machine(s)...`);
        await Promise.allSettled(remaining.map((machine) => destroyMachine(machine)));
      }
      this.#cleanupPromise = undefined;
    })();
    return this.#cleanupPromise;
  }

  /** Handle a single newline-delimited JSON-RPC 2.0 line; returns a response or `undefined` for notifications. */
  async handleLine(rawLine: string): Promise<JsonRpcResponse | undefined> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawLine);
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${errorMessage(error)}` },
      };
    }

    if (this.#workspace && typeof parsedJson === "object" && parsedJson && !("method" in parsedJson)) {
      const response = z.object({ jsonrpc: z.literal("2.0"), id: z.string(), result: z.unknown().optional() }).safeParse(parsedJson);
      if (response.success && this.#workspace.receive(response.data)) return;
    }
    const req = JsonRpcRequestSchema.safeParse(parsedJson);
    if (!req.success) {
      const maybeId =
        typeof parsedJson === "object" &&
        parsedJson !== null &&
        "id" in parsedJson &&
        (typeof (parsedJson as { id: unknown }).id === "string" || typeof (parsedJson as { id: unknown }).id === "number")
          ? (parsedJson as { id: string | number }).id
          : null;
      return {
        jsonrpc: "2.0",
        id: maybeId,
        error: { code: -32600, message: `Invalid Request: ${formatZodError(req.error)}` },
      };
    }

    const { id, method, params } = req.data;
    const isNotification = id === undefined;

    if (method === "notifications/initialized") {
      this.#workspace?.initialize(this.#clientRoots);
      return undefined;
    }
    if (this.#workspace && method === "notifications/roots/list_changed") {
      this.#workspace.refresh();
      return;
    }
    if (this.#workspace && (method === "tools/list" || method === "tools/call" || method === "notifications/cancelled")) {
      const cancel = method === "notifications/cancelled" ? CancelledParamsSchema.safeParse(params).data?.requestId : undefined;
      return this.#workspace.forward(rawLine, method, id, cancel);
    }

    if (method === "notifications/cancelled") {
      const parsedCancel = CancelledParamsSchema.safeParse(params);
      if (parsedCancel.success) {
        const entry = this.#activeRequests.get(parsedCancel.data.requestId);
        if (entry) {
          entry.cancelled = true;
          entry.stopProgress();
          entry.controller.abort(parsedCancel.data.reason);
        }
      }
      return undefined;
    }

    const reply = (result: unknown): JsonRpcResponse | undefined =>
      isNotification ? undefined : { jsonrpc: "2.0", id, result };
    const fail = (code: number, message: string): JsonRpcResponse | undefined =>
      isNotification ? undefined : { jsonrpc: "2.0", id, error: { code, message } };

    switch (method) {
      case "initialize": {
        const parsed = InitializeParamsSchema.safeParse(params);
        if (!parsed.success) return fail(-32602, `Invalid params: ${formatZodError(parsed.error)}`);
        this.#clientRoots = Boolean(parsed.data?.capabilities?.roots);
        const requested = parsed.data?.protocolVersion;
        const protocolVersion =
          requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
        return reply({
          protocolVersion,
          capabilities: { tools: this.#workspace ? { listChanged: true } : {}, resources: {} },
          serverInfo: { name: "agenthaul", version: this.#version },
        });
      }
      case "ping":
        return reply({});
      case "resources/list":
        return reply({ resources });
      case "resources/read": {
        const uri = z.object({ uri: z.string() }).safeParse(params).data?.uri;
        const resource = resources.find(item => item.uri === uri);
        if (!resource) return fail(-32002, "Unknown Agenthaul resource.");
        const file = resource.uri.slice("agenthaul://skill/".length);
        const text = readFileSync(new URL(`../../skills/agenthaul/${file}`, import.meta.url), "utf8");
        return reply({ contents: [{ uri, mimeType: resource.mimeType, text }] });
      }
      case "tools/list":
        return reply({ tools: this.listTools() });
      case "tools/call": {
        const parsed = ToolsCallParamsSchema.safeParse(params);
        if (!parsed.success) return fail(-32602, `Invalid params: ${formatZodError(parsed.error)}`);
        const tool = this.#tools.get(parsed.data.name);
        if (!tool) return fail(-32602, `Unknown tool: ${parsed.data.name}`);
        const rawArgs = parsed.data.arguments === undefined ? {} : parsed.data.arguments;
        const validated = tool.schema.safeParse(rawArgs);
        if (!validated.success) {
          return reply(jsonText(`Invalid arguments for ${tool.name}: ${formatZodError(validated.error)}`, true));
        }
        if (tool.supportsAsync && typeof validated.data === "object" && validated.data !== null) {
          const asyncArgs = validated.data as { async?: unknown; waitSeconds?: unknown };
          const waitMs =
            asyncArgs.async === true
              ? 0
              : typeof asyncArgs.waitSeconds === "number"
                ? Math.round(asyncArgs.waitSeconds * 1000)
                : this.#syncWaitMs;
          if (waitMs <= 0) {
            return reply(this.#startBackgroundJob(tool, validated.data));
          }
          if (this.#shuttingDown) {
            return reply(jsonText({ ok: false, error: "MCP server is shutting down." }, true));
          }
          const progressToken = parsed.data["_meta"]?.progressToken;
          const progress = createProgressReporter(
            progressToken,
            `Running ${tool.name}...`,
            (notification) => this.#writeMessage(notification),
            this.#progressHeartbeatMs,
            this.#progressThrottleMs,
          );
          const controller = new AbortController();
          const requestEntry: ActiveRequestEntry = {
            cancelled: false,
            controller,
            stopProgress: () => progress.stop(),
          };
          const trackId = id !== undefined && id !== null ? id : undefined;
          if (trackId !== undefined) {
            this.#activeRequests.set(trackId, requestEntry);
          }
          try {
            const onProgress = (message: string, isDetail: boolean): void => {
              if (isDetail) progress.detail(message);
              else progress.emit(message);
            };
            const job = this.#createBackgroundJob(tool, validated.data, onProgress);
            const onCancel = (): void => {
              job.controller.abort(controller.signal.reason);
            };
            controller.signal.addEventListener("abort", onCancel, { once: true });
            try {
              await this.#waitForJob(job, waitMs, controller.signal);
            } finally {
              controller.signal.removeEventListener("abort", onCancel);
              job.progressListeners.delete(onProgress);
            }
            progress.stop();
            if (requestEntry.cancelled) {
              await job.completion;
              return undefined;
            }
            if (job.status === "done" && job.result) {
              return reply(job.result);
            }
            if (job.status === "cancelled") {
              return reply(jsonText({ ok: false, ...this.#jobSnapshot(job), error: "Job cancelled." }, true));
            }
            if (this.#shuttingDown) {
              job.controller.abort("server shutting down");
              await job.completion;
              return reply(jsonText({ ok: false, error: "MCP server is shutting down." }, true));
            }
            this.#jobs.set(job.id, job);
            const waited = waitMs < 1000 ? `${waitMs}ms` : `${Math.round(waitMs / 1000)}s`;
            return reply(
              jsonText({
                ok: true,
                ...this.#jobSnapshot(job),
                backgrounded: true,
                message: `Still running after ${waited}; detached to avoid MCP client timeouts. Call agenthaul_job({ action: "wait", id: "${job.id}" }) to continue waiting or agenthaul_job({ action: "cancel", id: "${job.id}" }) to stop it.`,
              }),
            );
          } finally {
            progress.stop();
            if (trackId !== undefined && this.#activeRequests.get(trackId) === requestEntry) {
              this.#activeRequests.delete(trackId);
            }
          }
        }
        const progressToken = parsed.data["_meta"]?.progressToken;
        const progress = createProgressReporter(
          progressToken,
          `Running ${tool.name}...`,
          (notification) => this.#writeMessage(notification),
          this.#progressHeartbeatMs,
          this.#progressThrottleMs,
        );
        const controller = new AbortController();
        const requestEntry: ActiveRequestEntry = {
          cancelled: false,
          controller,
          stopProgress: () => progress.stop(),
        };
        const trackId = id !== undefined && id !== null ? id : undefined;
        if (trackId !== undefined) {
          this.#activeRequests.set(trackId, requestEntry);
        }
        try {
          const result = await tool.handler(validated.data, { progress, signal: controller.signal });
          progress.stop();
          if (requestEntry.cancelled) return undefined;
          return reply(result);
        } catch (error) {
          progress.stop();
          if (requestEntry.cancelled) return undefined;
          return reply(jsonText(errorMessage(error), true));
        } finally {
          progress.stop();
          if (trackId !== undefined && this.#activeRequests.get(trackId) === requestEntry) {
            this.#activeRequests.delete(trackId);
          }
        }
      }
      default:
        return fail(-32601, `Method not found: ${method}`);
    }
  }

  /** Run the concurrent stdio transport loop until stdin closes or a termination signal arrives. */
  async start(): Promise<void> {
    let buffer = "";
    const inFlight = new Set<Promise<void>>();
    let finished = false;
    this.#shuttingDown = false;

    const dispatchLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const task = (async () => {
        try {
          const response = await this.handleLine(trimmed);
          if (response) this.#writeMessage(response);
        } catch (error) {
          log(`MCP internal error: ${errorMessage(error)}`);
          this.#writeMessage({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: `Internal error: ${errorMessage(error)}` },
          });
        }
      })();
      inFlight.add(task);
      void task.finally(() => {
        inFlight.delete(task);
      });
    };

    return new Promise<void>((resolveDone) => {
      const finish = (waitForInFlight: boolean): void => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        if (!waitForInFlight) {
          this.#shuttingDown = true;
          for (const entry of this.#activeRequests.values()) {
            entry.cancelled = true;
            entry.stopProgress();
            entry.controller.abort("server shutting down");
          }
          void Promise.all([this.cleanup(), this.#workspace?.close(true)]).finally(() => resolveDone());
          return;
        }
        void Promise.allSettled([...inFlight])
          .then(() => {
            this.#shuttingDown = true;
            return Promise.all([this.cleanup(), this.#workspace?.close(false)]);
          })
          .finally(() => resolveDone());
      };

      const onData = (chunk: Buffer | string): void => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          dispatchLine(line);
          newline = buffer.indexOf("\n");
        }
      };

      const onEnd = (): void => {
        if (buffer.trim()) {
          dispatchLine(buffer);
          buffer = "";
        }
        finish(true);
      };

      const onSignal = (signal: NodeJS.Signals): void => {
        log(`Received ${signal}; shutting down agenthaul MCP server.`);
        finish(false);
      };

      const cleanupListeners = (): void => {
        this.#input.off("data", onData);
        this.#input.off("end", onEnd);
        this.#input.off("close", onEnd);
        if (this.#handleSignals) {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        }
      };

      this.#input.on("data", onData);
      this.#input.on("end", onEnd);
      this.#input.on("close", onEnd);
      if (this.#handleSignals) {
        process.on("SIGINT", onSignal);
        process.on("SIGTERM", onSignal);
      }
      this.#input.resume();
    });
  }
}

/** Create a configured MCP server instance. */
export function createMcpServer(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}): McpServer {
  return new McpServer(config, ctx, options);
}
