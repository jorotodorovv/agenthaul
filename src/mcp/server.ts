import { records, track } from "./history.js";
import { jobOwner, releasePhones, reserve } from "./slots.js";
import { iosRun } from "../presets/ios.js";
import { observer } from "../core/telemetry.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer as SdkServer, type Server, type ServerContext } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import type { AgenthaulConfig, Ctx } from "../config.js";
import { raceAbort, raceResource } from "../core/abort.js";
import { probeCache, resolveCacheConfig, resolveCacheEnv } from "../core/cache.js";
import type { GitHubOptions } from "../core/github.js";
import { errorMessage, parseJson } from "../core/json.js";
import { log } from "../core/log.js";
import { acquire, type Machine } from "../core/machine.js";
import { probe } from "../core/probe.js";
import { isNotFound } from "../core/provider.js";
import { reap } from "../core/reaper.js";
import { summarizeUsage } from "../core/usage.js";
import { runCheck } from "../presets/check.js";
import { Phone, PhoneActStepSchema, phoneAt, phoneUp, type PhoneShot } from "../presets/phone/index.js";
import {
  claimIdleForRetirement,
  listPooledPhones,
  projectIsolationKey,
  releaseRetirementClaim,
  removePooledPhone,
  wasPooledPhoneDeleted,
} from "../presets/phone/pool.js";
import { phoneVerify } from "../presets/phone/verify.js";
import { runRemote } from "../presets/run.js";
import { jobSummary, markdownTable, parseArtifactArg, publishPrReport, upload, type Artifact } from "../reporters/index.js";
import { localSink } from "../sinks/index.js";

const DEFAULT_JOB_WAIT_SECONDS = 60;
const MAX_JOB_WAIT_SECONDS = 120;
const DEFAULT_SYNC_WAIT_SECONDS = 120;
const MAX_RETAINED_FINISHED_JOBS = 50;
const MAX_JOB_RECENT_EVENTS = 20;
const JOB_CANCEL_WAIT_MS = 5_000;
const PHONE_LIMIT_ERROR =
  "Phone limit reached. List open phones with agenthaul_phone_session (action: list), reuse one or wait.";

class PhoneLimitReachedError extends Error {}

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
  onMachine?: (machine: Machine) => void;
  onRemote?: (remote: RemoteRun) => void;
  progress: ProgressReporter;
  signal: AbortSignal;
}

type JobStatus = "running" | "done" | "cancelled" | "unknown";

interface RemoteRun {
  runner: string;
  id: string;
  status?: "cancelled" | "unknown";
}

interface BackgroundJob {
  readonly id: string;
  readonly tool: string;
  remote?: RemoteRun;
  readonly startedAt: number;
  finishedAt: number | undefined;
  status: JobStatus;
  stage: string;
  readonly recent: string[];
  result: McpToolResult | undefined;
  readonly controller: AbortController;
  completion: Promise<void>;
  readonly listeners: Set<ProgressReporter>;
  readonly machines: Set<Machine>;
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

function phoneResult(
  summary: { ok: boolean; [key: string]: unknown },
  shots: PhoneShot[],
  includeImages = true,
  field: "shots" | "screenshots" = "screenshots",
) {
  const metadata = shots.map(({ path, caption }) => ({ path, caption }));
  const result = jsonText({ ...summary, [field]: metadata }, !summary.ok);
  if (includeImages) {
    for (const { bytes } of shots) {
      result.content.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" });
    }
  }
  return result;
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

type PublishFileInput = string | (Artifact & { caption?: string });

function collectPublishArtifacts(root: string, files: readonly PublishFileInput[] = [], dir?: string): Artifact[] {
  const items = new Map<string, Artifact>();
  function add(file: string, description?: string, requireDir = false) {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) throw new Error(`File or directory not found: ${file}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(file).sort((a, b) => a.localeCompare(b))) {
        if (!name.startsWith(".")) add(join(file, name), description);
      }
    } else if (requireDir) {
      throw new Error(`Not a directory: ${file}`);
    } else if (stat.isFile() && !items.has(file)) {
      items.set(file, description === undefined ? { file } : { file, description });
    }
  }
  for (const entry of files) {
    const { file, description, caption }: Artifact & { caption?: string } = typeof entry === "string" ? parseArtifactArg(entry) : entry;
    add(resolve(root, file), description ?? caption);
  }
  if (dir) add(resolve(root, dir), undefined, true);
  return [...items.values()];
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
  readonly #releases = new Map<string, () => void>();
  readonly #activePhones = new Map<string, Phone>();
  readonly #pooledMachines = new Map<string, Machine>();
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

  #reconcilePooledPhones(): void {
    for (const id of [...this.#pooledMachines.keys()]) {
      if (this.#activePhones.has(id)) continue;
      if (wasPooledPhoneDeleted(id)) {
        this.#releaseTrackedPhone(id);
      }
    }
  }

  #localPhoneCount(): number {
    this.#reconcilePooledPhones();
    const ids = new Set<string>(this.#activePhones.keys());
    for (const id of this.#pooledMachines.keys()) ids.add(id);
    return ids.size + this.#bootingPhones;
  }

  #acquirePhoneSlot(): { keep: (id: string) => void; release: () => void } | undefined {
    this.#reconcilePooledPhones();
    const daemon = process.env.AGENTHAUL_DAEMON_ID;
    const slot = daemon ? reserve(daemon, this.#options.maxPhones ?? 1) : undefined;
    if (daemon ? !slot : this.#localPhoneCount() >= (this.#options.maxPhones ?? Infinity)) {
      return undefined;
    }
    this.#bootingPhones++;
    let held = false;
    let released = false;
    return {
      keep: (id: string) => {
        if (!slot || held) return;
        slot.open(id);
        this.#releases.set(id, slot.release);
        held = true;
      },
      release: () => {
        if (released) return;
        released = true;
        if (!held) slot?.release();
        this.#bootingPhones--;
      },
    };
  }

  async #withPhoneSlot(fn: (keep: (id: string) => void) => Promise<McpToolResult>): Promise<McpToolResult> {
    const lease = this.#acquirePhoneSlot();
    if (!lease) {
      return jsonText({ ok: false, error: PHONE_LIMIT_ERROR }, true);
    }
    try {
      return await fn(lease.keep);
    } finally {
      lease.release();
    }
  }

  #releaseTrackedPhone(id: string) {
    this.#activePhones.delete(id);
    this.#pooledMachines.delete(id);
    this.#releases.get(id)?.();
    this.#releases.delete(id);
    releasePhones([id]);
  }

  #releasePhone(id: string) {
    removePooledPhone(id);
    this.#releaseTrackedPhone(id);
  }

  #recordJobStage(job: BackgroundJob, message: string, isDetail: boolean): void {
    if (!isDetail) observer.getStore()?.line?.("stage", message);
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
      ...(job.remote && { remote: job.remote }),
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
      jobOwner(job.id, false);
    }
  }

  #createBackgroundJob(name: string, run: (ctx: ToolCallContext) => Promise<McpToolResult>, listener: ProgressReporter): BackgroundJob {
    const id = `job-${randomUUID()}`;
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
      machines: new Set(),
    };
    const progress = {
      emit: (message: string) => this.#recordJobStage(job, message, false),
      detail: (line: string) => this.#recordJobStage(job, line, true),
    };
    this.#running.add(job);
    job.completion = track(id, name, controller.signal, true, () => run({
      progress, signal: controller.signal,
      onRemote: remote => { job.remote = remote; },
      onMachine: machine => { if (machine.owned) job.machines.add(machine); },
    }))
      .catch(error => jsonText(errorMessage(error), true))
      .then(result => {
        job.status = job.remote?.status ?? (controller.signal.aborted && !job.remote ? "cancelled" : "done");
        if (job.remote || job.status === "done") job.result = result;
        job.finishedAt = performance.now();
        this.#running.delete(job);
        job.listeners.clear();
        job.machines.clear();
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
    if (job.result) return job.result;
    if (job.status === "cancelled") return jsonText({ ok: false, ...this.#jobSnapshot(job), error: "Job cancelled." }, true);
    return jsonText({ ok: true, ...this.#jobSnapshot(job) });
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
        if (!supportsAsync) return await track(`job-${randomUUID()}`, name, signal, false, () => handler(args, { progress, signal }));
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
        jobOwner(job.id, true);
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
    const text = z.string().min(1);
    const strings = z.array(text);
    const publishFields = {
      pr: z.number().int().positive().exactOptional(),
      sink: text.exactOptional(),
      title: text.exactOptional(),
      prefix: text.exactOptional(),
    };
    const waitSeconds = z.number().min(0).max(MAX_JOB_WAIT_SECONDS).optional();
    const asyncFields = {
      async: z.boolean().optional().describe("Return a jobId immediately and poll with agenthaul_job instead of waiting."),
      waitSeconds: waitSeconds.describe(`Soft wait budget in seconds before detaching into a background job (default ${defaultSyncWaitSeconds}, max ${MAX_JOB_WAIT_SECONDS}).`),
    };
    const syncOptions = (skipSecretScan?: boolean) => {
      const sync = skipSecretScan ? { ...config.sync, secretScan: false } : config.sync;
      return { ...(sync && { sync }), ...(config.cache && { cache: config.cache }) };
    };

    if (config.check) {
      const checkConfig = config.check;
      const checkSchema = z.object({
        steps: strings.exactOptional(),
        skipSecretScan: z.boolean().optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_check",
        `Run configured repository checks remotely (${Object.keys(checkConfig.steps).join(", ")}). Prefer \`async: true\` for multi-step or cold-cache runs.`,
        checkSchema,
        async (args, { progress, ...job }) => {
          const stepList = (args.steps?.length ? args.steps : (checkConfig.defaultSteps ?? Object.keys(checkConfig.steps))).join(", ");
          progress.emit(`Starting remote check (${stepList})...`);
          const r = await runCheck(checkConfig, ctx, args.steps ?? [], {
            ...syncOptions(args.skipSecretScan),
            ...job,
            onProgress: progress.emit,
            onOutput: (output) => {
              if (!observer.getStore()?.line) process.stderr.write(output);
              for (const line of output.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || line.startsWith("    ")) continue;
                progress.emit(trimmed);
              }
            },
          });
          return jsonText({ ok: r.ok, steps: r.steps, logsDir: r.logs }, !r.ok);
        },
        true,
      );
    }

    const runMachine = config.run?.machine ?? config.check?.machine;
    if (runMachine) {
      const runSchema = z.object({
        command: text,
        artifacts: strings.exactOptional(),
        out: text.exactOptional(),
        timeoutMinutes: z.number().int().positive().optional(),
        skipSecretScan: z.boolean().optional(),
        ...asyncFields,
      });
      this.#register(
        "agenthaul_run",
        "Run an arbitrary shell command in the uploaded repository working tree on a remote machine. Prefer `async: true` for builds, installs, or long-running commands.",
        runSchema,
        async (args, { progress, ...job }) => {
          progress.emit("Starting remote command...");
          const env: Record<string, string> = {};
          for (const name of config.run?.forwardEnv ?? []) {
            const v = ctx.env(name);
            if (v !== undefined) env[name] = v;
          }
          const lines: string[] = [];
          const code = await runRemote(runMachine, ctx, {
            ...syncOptions(args.skipSecretScan),
            ...args,
            timeoutMinutes: args.timeoutMinutes ?? config.run?.timeoutMinutes ?? 30,
            env,
            ...job,
            onProgress: progress.emit,
            onLine: (line) => {
              lines.push(line);
              if (!observer.getStore()?.line) process.stderr.write(`${line}\n`);
              progress.detail(line);
            },
          });
          const artifactsDir = args.artifacts?.length ? resolve(args.out ?? "agenthaul-artifacts") : undefined;
          return jsonText({ ok: code === 0, code, output: lines.join("\n"), artifactsDir }, code !== 0);
        },
        true,
      );
    }

    if (config.phone) {
      const phoneConfig = config.phone;

      const prepareFields = {
        skipPrepare: z.boolean().exactOptional(),
        args: z.record(z.string(), z.string()).exactOptional(),
      };
      const interactiveSchema = z.object({
        id: text,
        includeImages: z.boolean().optional(),
        logcatFailOn: strings.exactOptional(),
      });
      const phoneVerifySchema = z.object({
        flow: text.exactOptional(),
        steps: z.array(PhoneActStepSchema).exactOptional(),
        ...publishFields,
        failOn: strings.exactOptional(),
        out: text.exactOptional(),
        keepOnFailure: z.boolean().exactOptional(),
        reusePhone: z
          .boolean()
          .exactOptional()
          .describe("Opt-in: reuse a healthy idle phone in this trusted project's bounded pool (or boot one into the pool), resetting app/session state between previews. Disposable per-run VMs remain the default."),
        phoneId: text
          .exactOptional()
          .describe("Opt-in: explicitly reuse a specific idle phone in this project's managed reuse pool (health-checked and reset between runs)."),
        reuseScope: text.exactOptional().describe("Optional isolation scope tag for reusePhone (default: 'default')."),
        keepPhone: z
          .boolean()
          .exactOptional()
          .describe("Keep a newly booted phone alive in the reusable pool after verification succeeds (implied by reusePhone: true)."),
        includeImages: z.boolean().optional(),
        ...prepareFields,
        ...asyncFields,
      });
      const projectKey = projectIsolationKey(ctx.root);
      const listProjectPooled = () =>
        listPooledPhones({ projectKey, provider: phoneConfig.machine.provider.name }).map((p) => ({
          id: p.machineId,
          scope: p.scope,
          status: p.status,
          reuseCount: p.reuseCount,
          maxReuses: p.maxReuses,
          expiresAt: p.expiresAt,
        }));

      this.#register(
        "agenthaul_phone_verify",
        "Atomically boot a cloud Android phone (or opt in to reuse a healthy running phone via `reusePhone`/`phoneId` with state reset), run prepare/act/Maestro/logcat checks, optionally publish screenshots, and clean up. Disposable VMs are the default. Prefer `async: true` on slower providers, image rebuilds, or multi-flow suites.",
        phoneVerifySchema,
        async (args, { progress, ...job }) => {
          const runVerify = async (keep?: (id: string) => void, allowDynamicSlot = false) => {
            const seenMachines = new Map<string, Machine>();
            let dynamicSlot: { keep: (id: string) => void; release: () => void } | undefined;
            const effectiveKeep = (id: string) => {
              if (keep) keep(id);
              else dynamicSlot?.keep(id);
            };
            try {
              const { shots, act, ...summary } = await phoneVerify(config, ctx, {
                ...args,
                onProgress: progress.emit,
                ...job,
                onMachine: (m) => {
                  seenMachines.set(m.id, m);
                  job.onMachine?.(m);
                },
                resolveTrackedPhone: (id) => this.#activePhones.get(id),
                onPhoneDestroyed: (id) => this.#releaseTrackedPhone(id),
                ...(allowDynamicSlot
                  ? {
                      onBeforeBoot: () => {
                        dynamicSlot = this.#acquirePhoneSlot();
                        if (!dynamicSlot) throw new PhoneLimitReachedError(PHONE_LIMIT_ERROR);
                      },
                    }
                  : {}),
              });
              if (summary.pooled && summary.machineId) {
                const created = seenMachines.get(summary.machineId);
                if (created) this.#pooledMachines.set(summary.machineId, created);
                effectiveKeep(summary.machineId);
              } else if (summary.kept && summary.machineId) {
                this.#pooledMachines.delete(summary.machineId);
                effectiveKeep(summary.machineId);
              }
              return phoneResult(
                {
                  ...summary,
                  act: act && { ok: act.ok, completed: act.completed, ui: act.ui, error: act.error },
                },
                shots,
                args.includeImages,
              );
            } catch (error) {
              if (error instanceof PhoneLimitReachedError) {
                return jsonText({ ok: false, error: error.message }, true);
              }
              throw error;
            } finally {
              dynamicSlot?.release();
            }
          };

          if (args.phoneId) {
            return this.#withPhoneLock(args.phoneId, () => runVerify());
          }
          if (args.reusePhone) {
            this.#reconcilePooledPhones();
            const projectPooled = listPooledPhones({
              projectKey,
              provider: phoneConfig.machine.provider.name,
            });
            const requestedScope = args.reuseScope ?? "default";
            const candidate =
              projectPooled.find((p) => p.scope === requestedScope && p.status === "idle") ??
              projectPooled.find((p) => p.status === "expired" || p.status === "retiring");
            if (candidate) {
              return this.#withPhoneLock(candidate.machineId, () => runVerify(undefined, true));
            }
          }
          return this.#withPhoneSlot((keep) => runVerify(keep));
        },
        true,
      );

      const usePhone = (id: string, signal: AbortSignal, run: (phone: Phone) => Promise<McpToolResult>) =>
        this.#withPhoneLock(id, async () => {
          signal.throwIfAborted();
          const tracked = this.#activePhones.get(id);
          if (tracked) {
            observer.getStore()?.machine(tracked.machine.provider.name,id,tracked.machine.owned);
            return run(tracked);
          }
          const phone = await raceResource(phoneAt(phoneConfig, ctx, id), signal, p => p.machine.close());
          try {
            return await run(phone);
          } finally {
            await phone.machine.close();
          }
        });

      const phoneSessionSchema = z.object({
        action: z.enum(["up", "down", "list"]),
        id: text.exactOptional(),
        ...prepareFields,
        ...asyncFields,
      });
      this.#register(
        "agenthaul_phone_session",
        "Start (`up`), list (`list`) or destroy (`down`) interactive cloud Android phones. Open phones are shared by clients of this worker until explicitly closed or the worker exits. Prefer `async: true` for `up` when booting cold or rebuilding images.",
        phoneSessionSchema,
        async (args, { progress, ...job }) => {
          if (args.action === "list") {
            return jsonText({ ok: true, ids: this.activePhoneIds(), booting: this.#bootingPhones, pooled: listProjectPooled() });
          }
          if (args.action === "up") {
            return this.#withPhoneSlot(async keep => {
              progress.emit("Booting cloud phone...");
              const phone = await phoneUp(phoneConfig, ctx, { ...args, ...job });
              if (this.#shuttingDown || job.signal.aborted) {
                await phone.machine.destroy().catch(() => undefined);
                return jsonText({ ok: false, action: "up", error: "MCP server is shutting down." }, true);
              }
              this.#activePhones.set(phone.machine.id, phone);
              keep(phone.machine.id);
              progress.emit(`Phone ready (${phone.machine.id})`);
              return jsonText({ ok: true, action: "up", id: phone.machine.id });
            });
          }
          if (!args.id) {
            return jsonText({ ok: false, error: 'Missing required "id" for action "down".' }, true);
          }
          const id = args.id;
          try {
            return await usePhone(id, job.signal, async phone => {
              progress.emit(`Destroying cloud phone (${id})...`);
              await phone.machine.destroy();
              this.#releasePhone(id);
              releasePhones([id]);
              return jsonText({ ok: true, action: "down", id });
            });
          } catch (error) {
            if (isNotFound(error)) {
              const tracked = this.#releases.has(id) || this.#activePhones.has(id);
              this.#releasePhone(id);
              releasePhones([id]);
              if (tracked) return jsonText({ ok: true, action: "down", id });
            }
            throw error;
          }
        },
        true,
      );

      const runInteractive = (
        args: z.infer<typeof interactiveSchema>,
        { progress, signal }: ToolCallContext,
        field: "shots" | "screenshots",
        run: (phone: Phone) => Promise<{ ok: boolean; shots: PhoneShot[]; error?: string }>,
      ) => usePhone(args.id, signal, async phone => {
        const { shots, ...result } = await run(phone);
        if (!args.logcatFailOn?.length) return phoneResult(result, shots, args.includeImages, field);
        progress.emit("Checking React Native logcat...");
        const logcat = await raceAbort(phone.logcat(args.logcatFailOn), signal);
        const hits = logcat.hits.length;
        const errors = [result.error, hits ? `Found ${hits} logcat line(s) matching logcatFailOn.` : undefined];
        return phoneResult({
          ...result, logcat, ok: result.ok && !hits, error: errors.filter(Boolean).join(" ") || undefined,
        }, shots, args.includeImages, field);
      });

      this.#register(
        "agenthaul_phone_act",
        "Run a batch of UI/adb/screenshot steps on an open cloud Android phone, returning the latest UI tree and inline PNG screenshots.",
        interactiveSchema.extend({ steps: z.array(PhoneActStepSchema).min(1) }),
        async (args, call) => runInteractive(args, call, "shots", async phone => {
          call.progress.emit(`Running ${args.steps.length} step(s) on phone ${args.id}...`);
          return phone.act(args.steps);
        }),
      );
      this.#register(
        "agenthaul_phone_maestro",
        "Run a Maestro flow or suite on an open cloud Android phone session, returning captured screenshots inline and optional logcat checks. Prefer `async: true` for multi-flow suites.",
        interactiveSchema.extend({ flow: text.exactOptional(), out: text.exactOptional(), ...asyncFields }),
        async (args, call) => runInteractive(args, call, "screenshots", async phone => {
          call.progress.emit(`Running Maestro flows${args.flow ? ` (${args.flow})` : ""} on phone ${args.id}...`);
          const outDir = args.out ? resolve(ctx.root, args.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-maestro-"));
          mkdirSync(outDir, { recursive: true });
          const maestro = await raceAbort(phone.maestro(args.flow, outDir), call.signal);
          const shots = maestro.files.map(path => ({ path, bytes: readFileSync(path) }));
          const ok = maestro.code === 0;
          return {
            ok, id: args.id, outDir, maestro, shots,
            ...(!ok && { error: `Maestro exited with code ${maestro.code ?? "null"}.` }),
          };
        }),
        true,
      );
    }

    const ios = config.ios;
    if (ios && process.env.AGENTHAUL_RUN_SCOPE) {
      this.#register("agenthaul_ios_run", "Run iOS Simulator checks on a configured CI runner.", z.object({
        runner: text.exactOptional(), ref: text.exactOptional(), device: text.exactOptional(),
        flow: z.string().exactOptional(), ...asyncFields,
      }), async (args, job) => {
        let remote: RemoteRun | undefined;
        try {
          const result = await iosRun(ios, ctx, {
            ...args, ...syncOptions(),
            onTriggered(runner, id) {
              remote = { runner, id };
              job.onRemote?.(remote);
            },
          });
          if (remote && result.status === "cancelled") remote.status = result.status;
          return jsonText(result, !result.ok);
        } catch (error) {
          if (!remote) throw error;
          remote.status = "unknown";
          return jsonText({ ok: false, ...remote, error: errorMessage(error) }, true);
        }
      }, true);
    }
    const hasMachines = Boolean(runMachine || config.phone);
    if (hasMachines || (ios && process.env.AGENTHAUL_RUN_SCOPE)) {
      const jobSchema = z.object({
        action: z.enum(["wait", "cancel", "list"]),
        id: text.exactOptional(),
        waitSeconds: waitSeconds.describe(`Seconds to wait for completion (default ${DEFAULT_JOB_WAIT_SECONDS}, max ${MAX_JOB_WAIT_SECONDS}; 0 for an instant status check).`),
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
          const job = this.#jobs.get(args.id) ?? [...this.#running].find(j => j.id === args.id);
          if (!job) {
            return jsonText({ ok: false, error: `Unknown job: ${args.id}` }, true);
          }
          if (args.action === "cancel") {
            if (job.status === "running") {
              job.controller.abort("cancelled by agenthaul_job");
              await this.#waitForJob(job, JOB_CANCEL_WAIT_MS, signal);
            }
            if (job.remote && job.result) return job.result;
            return jsonText({ ok: true, ...this.#jobSnapshot(job), cancellationRequested: job.controller.signal.aborted });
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

    if (Object.keys(config.sinks ?? {}).length || config.phone || config.ios) {
      const publishFileSchema = z.union([
        text,
        z.object({
          file: text,
          description: z.string().exactOptional(),
          caption: z.string().exactOptional(),
        }),
      ]);
      const publishSchema = z.object({
        markdown: z.string().regex(/\S/).optional().describe("Finished PR comment or PR artifact body with uploaded URLs. Supply pr and omit files and dir."),
        files: z.array(publishFileSchema).min(1).optional(),
        dir: text.exactOptional(),
        ...publishFields,
        updateComment: z.boolean().optional(),
        uploadOnly: z
          .boolean()
          .optional()
          .describe("Upload files and return their URLs without posting a PR comment or PR artifact yet (useful with githubPrArtifactSink before posting custom markdown)."),
      });
      this.#register(
        "agenthaul_publish",
        "Upload files and optionally publish as a PR comment table or GitHub PR artifact (when the sink is githubPrArtifactSink). For a custom layout, upload without pr (or with pr and uploadOnly: true for PR-scoped sinks), then post the finished markdown with pr.",
        publishSchema,
        async (args, { progress }) => {
          const title = args.title ?? "Screenshots";
          const commentOptions = {
            ...this.#options.github,
            ...(args.updateComment ? { update: true, marker: `<!-- agenthaul:publish:${title} -->` } : {}),
          };
          const sinkName = args.sink ?? "default";
          const sink =
            config.sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
          if (args.markdown !== undefined) {
            if (args.pr === undefined || args.files || args.dir) {
              return jsonText({ ok: false, error: 'Use "markdown" with "pr" and without "files" or "dir".' }, true);
            }
            if (!sink) {
              return jsonText({ ok: false, error: `No sink named ${sinkName} in the config.` }, true);
            }
            const report = await publishPrReport(
              sink,
              {
                pr: args.pr,
                body: args.markdown,
                ...(args.title !== undefined ? { title: args.title } : {}),
              },
              commentOptions,
            );
            if (report.kind === "artifact") {
              return jsonText({
                ok: true,
                sink: sinkName,
                markdown: args.markdown,
                prArtifactUrl: report.url,
                artifactNumber: report.number,
                artifactName: report.name,
                created: report.created,
              });
            }
            return jsonText({ ok: true, markdown: args.markdown, prCommentUrl: report.url });
          }
          if (!args.files?.length && !args.dir) {
            return jsonText({ ok: false, error: 'Provide at least one of "files" or "dir".' }, true);
          }
          if (!sink) {
            return jsonText({ ok: false, error: `No sink named ${sinkName} in the config.` }, true);
          }
          const items = collectPublishArtifacts(ctx.root, args.files, args.dir);
          if (!items.length) {
            return jsonText({ ok: false, error: "No files found to publish." }, true);
          }
          const prefix = args.prefix ?? (args.pr !== undefined ? `pr-${args.pr}` : "uploads");
          progress.emit(`Uploading ${items.length} file(s) to sink "${sinkName}"...`);
          const published = await upload(sink, items, prefix, args.pr !== undefined ? { pr: args.pr } : undefined);
          const markdown = markdownTable(published, title);
          let prCommentUrl: string | undefined;
          let prArtifactUrl: string | undefined;
          let artifactNumber: number | undefined;
          let artifactName: string | undefined;
          let created: boolean | undefined;
          if (args.pr !== undefined && !args.uploadOnly) {
            progress.emit(
              sink.publishPr
                ? `Publishing PR artifact on PR #${args.pr}...`
                : `${args.updateComment ? "Updating" : "Posting"} comment on PR #${args.pr}...`,
            );
            const report = await publishPrReport(
              sink,
              {
                pr: args.pr,
                body: markdown,
                ...(args.title !== undefined ? { title: args.title } : {}),
              },
              commentOptions,
            );
            if (report.kind === "artifact") {
              prArtifactUrl = report.url;
              artifactNumber = report.number;
              artifactName = report.name;
              created = report.created;
              log(`Published PR artifact: ${prArtifactUrl}`);
            } else {
              prCommentUrl = report.url;
              log(`Commented: ${prCommentUrl}`);
            }
          }
          const addedJobSummary = args.uploadOnly ? false : jobSummary(markdown);
          if (addedJobSummary) log("Added to the GitHub job summary.");
          return jsonText({
            ok: true,
            sink: sinkName,
            prefix,
            published,
            markdown,
            prCommentUrl,
            ...(prArtifactUrl !== undefined ? { prArtifactUrl, artifactNumber, artifactName, created } : {}),
            jobSummary: addedJobSummary,
          });
        },
      );
    }

    if (hasMachines || (ios && process.env.AGENTHAUL_RUN_SCOPE)) {
      const reapSchema = z.object({
        dryRun: z.boolean().exactOptional(),
        all: z.boolean().exactOptional(),
      });
      this.#register(
        "agenthaul_reap",
        "List or delete expired (or with `all: true`, all non-persistent) agenthaul-labelled cloud machines.",
        reapSchema,
        async (args, { progress }) => {
          progress.emit(args.dryRun ? "Listing agenthaul machines..." : "Reaping agenthaul machines...");
          const r = await reap(config, args);
          const phoneProvider = config.phone?.machine.provider.name;
          if (!args.dryRun && phoneProvider) {
            const gone = new Set([
              ...r.deleted.filter((m) => m.provider === phoneProvider).map((m) => m.id),
              ...r.prunedSessions.filter((s) => s.provider === phoneProvider).map((s) => s.machineId),
            ]);
            for (const id of gone) this.#releasePhone(id);
            releasePhones([...gone]);
          }
          if (process.env.AGENTHAUL_RUN_SCOPE && args.dryRun) {
            const phone = config.phone;
            const image = phone?.image;
            const snapshot = image && await phone.machine.provider.images?.get(image.snapshot);
            return jsonText({ ...r, phone: phone && {
              avd: phone.avd ?? "agenthaul_pixel", snapshot, image: image?.snapshot,
              maestro: phone.maestro?.version ?? "2.13.0", expoSdk: image?.expoSdk?.(ctx) ?? phone.expoGo?.sdk(ctx),
            }, runners: Object.keys(config.ios?.runners ?? {}), runner: config.ios?.runner?.name }, r.errors.length > 0);
          }
          return jsonText(r, r.errors.length > 0);
        },
      );

    }

    if (hasMachines) {
      const machines = { check: config.check?.machine, run: runMachine, phone: config.phone?.machine };
      const probeJobs = (["check", "run", "phone"] as const).filter(job => machines[job]);
      this.#register(
        "agenthaul_probe",
        `Inspect capabilities (KVM, CPUs, memory, disk, tools) of a configured machine (${probeJobs.join(", ")}).`,
        z.object({ job: z.enum(probeJobs) }),
        async ({ job }, { progress }) => {
          const spec = machines[job];
          if (!spec) throw new Error(`No ${job} machine configured.`);
          progress.emit(`Probing ${job} machine...`);
          const machine = await acquire(spec, "probe");
          try {
            return jsonText({ provider: machine.provider.name, id: machine.id, ...await probe(machine) });
          } finally {
            await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
          }
        },
      );
    }

    if (hasMachines || config.usage !== undefined || (ios && process.env.AGENTHAUL_RUN_SCOPE)) {
      const usageSchema = z.object({
        month: text.exactOptional(),
        all: z.boolean().exactOptional(),
        provider: text.exactOptional(),
        ledger: text.exactOptional(),
      });
      this.#register(
        "agenthaul_usage",
        "Summarize monthly machine-minutes and phone-hours from the local usage ledger against free-tier budgets.",
        usageSchema,
        async (args) => {
          const { ledger = config.usage?.ledgerPath, ...filters } = args;
          if (process.env.AGENTHAUL_RUN_SCOPE) return jsonText(summarizeUsage({
            ...filters, config: JSON.parse(process.env.AGENTHAUL_POLICY ?? "{}"), records: records(),
          }));
          return jsonText(summarizeUsage({
            ...filters,
            ...(ledger && { ledgerPath: resolveConfiguredPath(ledger, ctx.root) }),
            ...(config.usage && { config: config.usage }),
          }));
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
    const pooledMachines = [...this.#pooledMachines.values()];
    this.#pooledMachines.clear();
    if (!phones.length && !pooledMachines.length && !runningJobs.length) return;
    this.#cleanupPromise = (async () => {
      const destroyMachine = async (machine: Machine, mode: "active" | "pooled" | "in-flight"): Promise<void> => {
        let retiringOwnerId: string | undefined;
        if (mode !== "active") {
          const claim = claimIdleForRetirement(machine.id, { requireExisting: mode === "pooled" });
          if (!claim.claimed) {
            log(
              claim.wasPooled
                ? `Skipping pooled phone ${machine.id} during shutdown because another live process holds its lease or cleanup claim.`
                : `Skipping previously pooled phone ${machine.id} during shutdown because its pool record was removed externally.`,
            );
            return;
          }
          retiringOwnerId = claim.retiringOwnerId;
        }
        const removeOpts = retiringOwnerId !== undefined ? { retiringOwnerId } : {};
        try {
          await machine.destroy();
          removePooledPhone(machine.id, removeOpts);
          this.#releases.get(machine.id)?.();
          this.#releases.delete(machine.id);
          releasePhones([machine.id]);
        } catch (error) {
          if (isNotFound(error)) {
            removePooledPhone(machine.id, removeOpts);
            this.#releases.get(machine.id)?.();
            this.#releases.delete(machine.id);
            releasePhones([machine.id]);
          } else {
            if (retiringOwnerId !== undefined) releaseRetirementClaim(machine.id, retiringOwnerId);
            log(`Failed to destroy machine ${machine.id}: ${errorMessage(error)}`);
          }
        }
      };
      const jobWait = raceAbort(Promise.allSettled(runningJobs), AbortSignal.timeout(JOB_CANCEL_WAIT_MS));
      const activeMachines = new Map<string, Machine>();
      for (const phone of phones) activeMachines.set(phone.machine.id, phone.machine);
      if (activeMachines.size) {
        log(`Cleaning up ${activeMachines.size} open phone session(s)...`);
      }
      await Promise.allSettled([...[...activeMachines.values()].map((machine) => destroyMachine(machine, "active")), jobWait]);

      const pooledOnly = pooledMachines.filter((machine) => !activeMachines.has(machine.id));
      if (pooledOnly.length) {
        log(`Cleaning up ${pooledOnly.length} idle pooled phone(s)...`);
        await Promise.allSettled(pooledOnly.map((machine) => destroyMachine(machine, "pooled")));
      }

      const handledIds = new Set<string>([...activeMachines.keys(), ...pooledOnly.map((m) => m.id)]);
      const remaining = [...this.#running].flatMap(job => [...job.machines]).filter(machine => !handledIds.has(machine.id));
      for (const job of this.#running) job.machines.clear();
      if (remaining.length) {
        log(`Cleaning up ${remaining.length} in-flight ephemeral machine(s)...`);
        await Promise.allSettled(remaining.map((machine) => destroyMachine(machine, "in-flight")));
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
