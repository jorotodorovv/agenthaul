import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer as SdkServer, type Server, type ServerContext } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import type { AgenthaulConfig, Ctx } from "../config.js";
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

const DEFAULT_JOB_WAIT_SECONDS = 60;
const MAX_JOB_WAIT_SECONDS = 120;
const DEFAULT_SYNC_WAIT_SECONDS = 120;
const MAX_RETAINED_FINISHED_JOBS = 50;
const MAX_JOB_RECENT_EVENTS = 20;
const JOB_CANCEL_WAIT_MS = 5_000;

const PackageVersionSchema = z.object({ version: z.string() });

export function packageVersion(): string {
  try {
    const pkg = parseJson(readFileSync(new URL("../../package.json", import.meta.url), "utf8"), PackageVersionSchema, "package.json");
    return pkg.version;
  } catch {
    return "0.0.0";
  }
}

export type {
  JSONRPCResponse as JsonRpcResponse,
  JSONRPCNotification as JsonRpcNotification,
  Tool as McpToolDefinition,
} from "@modelcontextprotocol/server";
export type JsonRpcError = import("@modelcontextprotocol/server").JSONRPCErrorResponse["error"];
export type McpToolResult = import("@modelcontextprotocol/server").CallToolResult;
export type McpContentBlock = McpToolResult["content"][number];

interface ProgressReporter {
  emit(message: string): void;
  detail(line: string): void;
}

interface ToolCallContext {
  progress: ProgressReporter;
  signal: AbortSignal;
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
  readonly listeners: Set<ProgressReporter>;
}

function jsonText(value: unknown, isError = false): McpToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function registerSkills(mcp: SdkServer) {
  for (const [file, name] of [["SKILL.md", "Agenthaul skill"], ["references/pr-comment.md", "PR comment example"]] as const) {
    const uri = `agenthaul://skill/${file}`;
    const mimeType = "text/markdown";
    mcp.registerResource(name, uri, { mimeType }, () => ({
      contents: [{ uri, mimeType, text: readFileSync(new URL(`../../skills/agenthaul/${file}`, import.meta.url), "utf8") }],
    }));
  }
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

function reportProgress(req: ServerContext["mcpReq"], name: string, { progressHeartbeatMs = 15000, progressThrottleMs = 2000 }: McpServerOptions) {
  const progressToken = req["_meta"]?.progressToken;
  let progress = 0;
  let stage = `Running ${name}...`;
  let last = 0;
  const start = performance.now();
  function send(message: string) {
    if (progressToken === undefined || req.signal.aborted) return;
    last = performance.now();
    timer?.refresh();
    void req.notify({ method: "notifications/progress", params: { progressToken, progress: ++progress, message } }).catch(() => {});
  }
  const timer = progressToken !== undefined && progressHeartbeatMs > 0 ? setTimeout(() => {
    const elapsed = Math.max(1, Math.round((performance.now() - start) / 1000));
    send(`${stage} (${elapsed}s elapsed)`);
  }, progressHeartbeatMs).unref() : undefined;
  return {
    emit(message: string) {
      if (!message.trim()) return;
      stage = message.trim();
      send(stage);
    },
    detail(line: string) {
      if (!line.trim()) return;
      stage = line.trim().slice(0, 200);
      if (performance.now() - last >= progressThrottleMs) send(stage);
    },
    stop: () => clearTimeout(timer),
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

export interface McpServerOptions {
  /** Concurrent phone boots, verifications and open interactive phones in this worker. */
  maxPhones?: number;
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

export async function runStdio(server: Server, { input, output, handleSignals = true }: McpServerOptions = {}) {
  const closed = new Promise<void>(done => { server.onclose = done; });
  const stop = () => { void server.close(); };
  if (handleSignals) {
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
  try {
    await server.connect(new StdioServerTransport(input, output));
    await closed;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

export class McpServer extends SdkServer {
  readonly #options: McpServerOptions;
  readonly #syncWaitMs: number;
  #bootingPhones = 0;
  readonly #activePhones = new Map<string, Phone>();
  readonly #inFlightMachines = new Map<string, Machine>();
  // Foreground calls also own machines, but only detached jobs belong in the client-visible history.
  readonly #running = new Set<BackgroundJob>();
  readonly #jobs = new Map<string, BackgroundJob>();
  readonly #phoneLocks = new Map<string, Promise<void>>();
  #cleanupPromise: Promise<void> | undefined;
  #shuttingDown = false;

  constructor(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}) {
    super({ name: "agenthaul", version: options.version ?? packageVersion() });
    this.#options = options;
    this.#syncWaitMs = options.syncWaitMs ?? DEFAULT_SYNC_WAIT_SECONDS * 1000;
    registerSkills(this);
    this.#registerTools(config, ctx);
  }

  async start() {
    try {
      await runStdio(this.server, this.#options);
    } finally {
      this.#shuttingDown = true;
      await this.cleanup();
    }
  }

  /**
   * Serialize operations that target the same phone machine id (`phone_act`, `phone_maestro`, `phone_session down`),
   * while allowing operations on different phones and unrelated tools to run concurrently.
   */
  async #withPhoneLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#phoneLocks.get(id) ?? Promise.resolve();
    const result = previous.then(fn);
    const tail = result.then(() => {}, () => {});
    this.#phoneLocks.set(id, tail);
    try {
      return await result;
    } finally {
      if (this.#phoneLocks.get(id) === tail) this.#phoneLocks.delete(id);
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

  async #withPhoneSlot(fn: (onMachine: (machine: Machine) => void) => Promise<McpToolResult>): Promise<McpToolResult> {
    if (this.#activePhones.size + this.#bootingPhones >= (this.#options.maxPhones ?? Infinity)) {
      return jsonText({ ok: false, error: "Phone limit reached. List open phones with agenthaul_phone_session (action: list), reuse one or wait." }, true);
    }
    this.#bootingPhones++;
    try {
      return await this.#trackMachines(fn);
    } finally {
      this.#bootingPhones--;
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
    for (const listener of job.listeners) {
      if (isDetail) listener.detail(cleaned);
      else listener.emit(cleaned);
    }
  }

  #jobSnapshot(job: BackgroundJob) {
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

  #createBackgroundJob(name: string, run: (ctx: ToolCallContext) => Promise<McpToolResult>, listener: ProgressReporter): BackgroundJob {
    const id = `job-${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    const job: BackgroundJob = {
      id,
      tool: name,
      startedAt: performance.now(),
      finishedAt: undefined,
      status: "running",
      stage: `Starting ${name}...`,
      recent: [],
      result: undefined,
      controller,
      completion: Promise.resolve(),
      listeners: new Set([listener]),
    };
    const progress = {
      emit: (message: string) => this.#recordJobStage(job, message, false),
      detail: (line: string) => this.#recordJobStage(job, line, true),
    };
    this.#running.add(job);
    job.completion = run({ progress, signal: controller.signal })
      .catch(error => jsonText(errorMessage(error), true))
      .then(result => {
        job.status = controller.signal.aborted ? "cancelled" : "done";
        if (job.status === "done") job.result = result;
        job.finishedAt = performance.now();
        this.#running.delete(job);
        job.listeners.clear();
        if (this.#jobs.has(job.id)) this.#pruneFinishedJobs();
      });
    return job;
  }

  async #waitForJob(job: BackgroundJob, waitMs: number, signal: AbortSignal) {
    if (job.status !== "running" || waitMs <= 0) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
    await raceAbort(job.completion, deadline).catch(() => {});
  }

  #jobResult(job: BackgroundJob) {
    if (job.status === "cancelled") return jsonText({ ok: false, ...this.#jobSnapshot(job), error: "Job cancelled." }, true);
    return job.result ?? jsonText({ ok: true, ...this.#jobSnapshot(job) });
  }

  #register<T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    handler: (args: T, callCtx: ToolCallContext) => Promise<McpToolResult>,
    supportsAsync = false,
  ): void {
    const defaultWaitLabel =
      this.#syncWaitMs >= 1000 ? `${Math.round(this.#syncWaitMs / 1000)}s` : `${this.#syncWaitMs}ms`;
    this.registerTool(name, {
      description: supportsAsync
        ? `${description} Automatically detaches into a background job after \`waitSeconds\` (default ${defaultWaitLabel}, max ${MAX_JOB_WAIT_SECONDS}s) and returns \`{ status: "running", jobId }\` to avoid MCP client RPC timeouts (e.g. 180s). Pass \`async: true\` to return a \`jobId\` immediately and poll with \`agenthaul_job\` instead of falling back to the CLI.`
        : description,
      inputSchema: schema,
    }, async (args, { mcpReq }) => {
      const { signal } = mcpReq;
      signal.throwIfAborted();
      const progress = reportProgress(mcpReq, name, this.#options);
      try {
        if (!supportsAsync) return await handler(args, { progress, signal });
        const { async, waitSeconds } = args as { async?: boolean; waitSeconds?: number };
        const waitMs = async ? 0 : waitSeconds === undefined ? this.#syncWaitMs : Math.round(waitSeconds * 1000);
        const job = this.#createBackgroundJob(name, ctx => handler(args, ctx), progress);
        const cancel = () => job.controller.abort(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          if (waitMs > 0) await this.#waitForJob(job, waitMs, signal);
        } finally {
          signal.removeEventListener("abort", cancel);
          job.listeners.delete(progress);
        }
        if (signal.aborted) await job.completion;
        if (job.status !== "running") return this.#jobResult(job);
        this.#jobs.set(job.id, job);
        if (!waitMs) return this.#jobResult(job);
        return jsonText({
          ok: true, ...this.#jobSnapshot(job), backgrounded: true,
          message: `Still running after ${waitMs}ms. Call agenthaul_job({ action: "wait", id: "${job.id}" }) or cancel with action "cancel".`,
        });
      } finally {
        progress.stop();
      }
    });
  }

  #registerTools(config: AgenthaulConfig, ctx: Ctx): void {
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
          this.#withPhoneSlot(async (onMachine) => {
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
        action: z.enum(["up", "down", "list"]),
        id: z.string().min(1).optional(),
        skipPrepare: z.boolean().optional(),
        args: z.record(z.string(), z.string()).optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_phone_session",
        "Start (`up`), list (`list`) or destroy (`down`) interactive cloud Android phones. Open phones are shared by clients of this worker until explicitly closed or the worker exits. Prefer `async: true` for `up` when booting cold or rebuilding images.",
        phoneSessionSchema,
        async (args, { progress, signal }) => {
          if (args.action === "list") {
            return jsonText({ ok: true, ids: this.activePhoneIds(), booting: this.#bootingPhones });
          }
          if (args.action === "up") {
            return this.#withPhoneSlot(async (onMachine) => {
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
              await tracked.machine.destroy();
              this.#activePhones.delete(phoneId);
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
              await this.#waitForJob(job, JOB_CANCEL_WAIT_MS, signal);
            }
            return jsonText({ ok: true, jobId: job.id, tool: job.tool, status: job.status === "running" ? "cancelled" : job.status });
          }
          const waitMs = Math.round((args.waitSeconds ?? DEFAULT_JOB_WAIT_SECONDS) * 1000);
          if (job.status === "running" && waitMs > 0) {
            progress.emit(job.stage);
            job.listeners.add(progress);
            try {
              await this.#waitForJob(job, waitMs, signal);
            } finally {
              job.listeners.delete(progress);
            }
          }
          return this.#jobResult(job);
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
            ...this.#options.github,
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
            ...(this.#options.cacheFetch !== undefined ? { fetch: this.#options.cacheFetch } : {}),
          });
          return jsonText({ ...result, signed, allowAnonymous, envEnabled }, !result.ok);
        },
      );
    }

    for (const [key, tool] of Object.entries(config.tools ?? {})) {
      this.#register(`agenthaul_tool_${key}`, tool.description, tool.input ?? z.object({}), async args => {
        const result = await tool.run(args, ctx);
        return jsonText(result === undefined ? "ok" : result);
      });
    }
  }

  /** Machine ids of ephemeral phones currently tracked by this MCP session. */
  activePhoneIds(): string[] {
    return [...this.#activePhones.keys()];
  }

  /** Abort running background jobs and destroy every open phone and in-flight ephemeral machine (idempotent). */
  async cleanup(): Promise<void> {
    if (this.#cleanupPromise) return this.#cleanupPromise;
    const runningJobs = [...this.#running].map(job => {
      job.controller.abort("server shutting down");
      return job.completion;
    });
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
      const jobWait = raceAbort(Promise.allSettled(runningJobs), AbortSignal.timeout(JOB_CANCEL_WAIT_MS));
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
}

/** Create a configured MCP server instance. */
export function createMcpServer(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}): McpServer {
  return new McpServer(config, ctx, options);
}
