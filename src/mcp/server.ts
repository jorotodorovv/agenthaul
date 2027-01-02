import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer as SdkServer, type Server, type ServerContext } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import type { AgenthaulConfig, Ctx } from "../config.js";
import { raceAbort } from "../core/abort.js";
import { resolveWithHome } from "../core/env.js";
import type { GitHubOptions } from "../core/github.js";
import { errorMessage } from "../core/json.js";
import { log, packageVersion } from "../core/log.js";
import type { Machine } from "../core/machine.js";
import { isNotFound } from "../core/provider.js";
import type { SyncOptions } from "../core/sync.js";
import { observer } from "../core/telemetry.js";
import type { UsageConfig } from "../core/usage.js";
import { PhoneTools } from "./phone.js";
import {
  PROGRESS_CARD_TOOL_META,
  PROGRESS_STATE_TOOL_META,
  PROGRESS_STATE_TOOL_NAME,
  ProgressCardTracker,
  registerUiResources,
  type ProgressStructuredEvent,
} from "./progress-card.js";
import {
  jsonText, MAX_JOB_WAIT_SECONDS, toolFields, type McpToolResult, type ProgressReporter, type RemoteRun, type ToolCallContext,
} from "./tools.js";
import {
  EvidenceCostEstimateSchema,
  EvidenceViewportInputSchema,
} from "../evidence/manifest.js";

const DEFAULT_JOB_WAIT_SECONDS = 60;
const DEFAULT_SYNC_WAIT_SECONDS = 120;
const MAX_RETAINED_FINISHED_JOBS = 50;
const MAX_JOB_RECENT_EVENTS = 20;
const JOB_CANCEL_WAIT_MS = 5_000;
const WORKSPACE_ACTIONS = ["status", "up", "suspend", "watch"] as const;

export { packageVersion };

let historyMod: typeof import("./history.js") | undefined;

function trackTool(
  id: string,
  tool: string,
  signal: AbortSignal,
  cancellable: boolean,
  fn: () => Promise<McpToolResult>,
): Promise<McpToolResult> {
  if (!process.env.AGENTHAUL_RUN_SCOPE || tool === "agenthaul_job" || tool === "agenthaul_usage") return fn();
  if (historyMod) return historyMod.track(id, tool, signal, cancellable, fn);
  return import("./history.js").then((m) => {
    historyMod = m;
    return m.track(id, tool, signal, cancellable, fn);
  });
}

export type {
  JSONRPCResponse as JsonRpcResponse,
  JSONRPCNotification as JsonRpcNotification,
  Tool as McpToolDefinition,
} from "@modelcontextprotocol/server";
export type JsonRpcError = import("@modelcontextprotocol/server").JSONRPCErrorResponse["error"];
export type { McpToolResult } from "./tools.js";
export type McpContentBlock = McpToolResult["content"][number];

type JobStatus = "running" | "done" | "cancelled" | "unknown";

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

export function registerSkills(mcp: SdkServer) {
  for (const [file, name] of [["SKILL.md", "Agenthaul skill"], ["references/pr-comment.md", "PR comment example"]] as const) {
    const uri = `agenthaul://skill/${file}`;
    const mimeType = "text/markdown";
    mcp.registerResource(name, uri, { mimeType }, () => ({
      contents: [{ uri, mimeType, text: readFileSync(new URL(`../../skills/agenthaul/${file}`, import.meta.url), "utf8") }],
    }));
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

function readContainedRegularFile(file: string, rootDir: string): Buffer | undefined {
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  let realFile: string;
  try {
    realFile = realpathSync(file);
  } catch {
    return undefined;
  }
  const rel = relative(rootDir, realFile);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  let fd: number | undefined;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(realFile, flags);
    if (!fstatSync(fd).isFile()) return undefined;
    return readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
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
  /** Optional progress card tracker instance (primarily for tests). */
  progressCards?: ProgressCardTracker;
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
  readonly #usage: UsageConfig;
  readonly #syncWaitMs: number;
  readonly #phones: PhoneTools;
  readonly #progressCards: ProgressCardTracker;
  #hasUiTools = false;
  // Foreground calls also own machines, but only detached jobs belong in the client-visible history.
  readonly #running = new Set<BackgroundJob>();
  readonly #jobs = new Map<string, BackgroundJob>();
  #slots: typeof import("./slots.js") | undefined;
  #cleanupPromise: Promise<void> | undefined;

  constructor(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}) {
    super({ name: "agenthaul", version: options.version ?? packageVersion() });
    this.#options = options;
    this.#progressCards = options.progressCards ?? new ProgressCardTracker();
    // HTTP workers all use the daemon's ledger and policy. A checkout must not
    // be able to weaken the shared limits or redirect its own accounting.
    this.#usage = process.env.AGENTHAUL_RUN_SCOPE
      ? { ...JSON.parse(process.env.AGENTHAUL_POLICY ?? "{}"), ledgerPath: process.env.AGENTHAUL_USAGE_LEDGER }
      : config.usage?.ledgerPath
        ? { ...config.usage, ledgerPath: resolveWithHome(config.usage.ledgerPath, ctx.root) }
        : (config.usage ?? {});
    this.#phones = new PhoneTools(options.maxPhones);
    this.#syncWaitMs = options.syncWaitMs ?? DEFAULT_SYNC_WAIT_SECONDS * 1000;
    registerSkills(this);
    registerUiResources(this);
    this.#registerTools(config, ctx);
  }

  async start() {
    try {
      await runStdio(this.server, this.#options);
    } finally {
      this.#phones.shuttingDown = true;
      await this.cleanup();
    }
  }

  #recordJobStage(job: BackgroundJob, message: string, isDetail: boolean): void {
    if (!isDetail) observer.getStore()?.line?.("stage", message);
    const cleaned = message.trim().slice(0, 200);
    if (!cleaned) return;
    job.stage = cleaned;
    this.#progressCards.recordStageMessage(job.id, cleaned, isDetail);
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
      this.#slots?.jobOwner(job.id, false);
    }
  }

  #createBackgroundJob(name: string, run: (ctx: ToolCallContext) => Promise<McpToolResult>, listener: ProgressReporter, trackCard = false): BackgroundJob {
    const id = `job-${randomUUID()}`;
    const controller = new AbortController();
    if (trackCard) {
      this.#progressCards.startRun({ runId: id, jobId: id, tool: name });
    }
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
    const progress: ProgressReporter = {
      emit: (message: string) => this.#recordJobStage(job, message, false),
      detail: (line: string) => this.#recordJobStage(job, line, true),
      event: (event: ProgressStructuredEvent) => {
        if (trackCard) this.#progressCards.recordEvent(id, event);
      },
    };
    this.#running.add(job);
    job.completion = trackTool(id, name, controller.signal, true, () => run({
      progress, signal: controller.signal,
      onRemote: remote => { job.remote = remote; },
      onMachine: machine => {
        if (machine.owned) job.machines.add(machine);
        if (trackCard) {
          this.#progressCards.recordEvent(id, {
            type: "machine",
            machineId: machine.id,
            provider: machine.provider.name,
            stage: `Machine ready (${machine.id})`,
          });
        }
      },
    }))
      .catch(error => jsonText(errorMessage(error), true))
      .then(result => {
        job.status = job.remote?.status ?? (controller.signal.aborted && !job.remote ? "cancelled" : "done");
        const finalResult = trackCard
          ? this.#progressCards.attachToResult(id, result, job.status === "cancelled" ? "cancelled" : result.isError ? "failed" : "done")
          : result;
        if (job.remote || job.status === "done") job.result = finalResult;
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
    ui: boolean | "passthrough" = true,
    preload?: () => Promise<unknown>,
  ): void {
    const advertiseUi = ui !== false;
    const trackCard = ui === true;
    if (advertiseUi) this.#hasUiTools = true;
    const defaultWaitLabel =
      this.#syncWaitMs >= 1000 ? `${Math.round(this.#syncWaitMs / 1000)}s` : `${this.#syncWaitMs}ms`;
    this.registerTool(name, {
      description: supportsAsync
        ? `${description} Automatically detaches into a background job after \`waitSeconds\` (default ${defaultWaitLabel}, max ${MAX_JOB_WAIT_SECONDS}s) and returns \`{ status: "running", jobId }\` to avoid MCP client RPC timeouts (e.g. 180s). Pass \`async: true\` to return a \`jobId\` immediately and poll with \`agenthaul_job\` instead of falling back to the CLI.`
        : description,
      inputSchema: schema,
      ...(advertiseUi ? { _meta: PROGRESS_CARD_TOOL_META } : {}),
    }, async (args, { mcpReq }) => {
      const { signal } = mcpReq;
      signal.throwIfAborted();
      const progress = reportProgress(mcpReq, name, this.#options);
      try {
        const [{ withUsagePolicy }] = await Promise.all([
          import("../core/usage.js"),
          preload?.(),
          process.env.AGENTHAUL_RUN_SCOPE && !historyMod ? import("./history.js").then(m => { historyMod = m; }) : undefined,
          process.env.AGENTHAUL_DAEMON_ID && !this.#slots ? import("./slots.js").then(m => { this.#slots = m; }) : undefined,
        ]);
        signal.throwIfAborted();
        const invoke = (ctx: ToolCallContext) => withUsagePolicy(this.#usage, () => handler(args, ctx));
        if (!supportsAsync) {
          const runId = `job-${randomUUID()}`;
          if (trackCard) this.#progressCards.startRun({ runId, tool: name });
          const syncProgress: ProgressReporter = {
            emit: (message: string) => {
              progress.emit(message);
              if (trackCard) this.#progressCards.recordStageMessage(runId, message, false);
            },
            detail: (line: string) => {
              progress.detail(line);
              if (trackCard) this.#progressCards.recordStageMessage(runId, line, true);
            },
            event: (event: ProgressStructuredEvent) => {
              if (trackCard) this.#progressCards.recordEvent(runId, event);
            },
          };
          try {
            const result = await trackTool(runId, name, signal, false, () => invoke({ progress: syncProgress, signal }));
            return trackCard ? this.#progressCards.attachToResult(runId, result) : result;
          } catch (error) {
            if (trackCard) {
              this.#progressCards.finishRun(
                runId,
                signal.aborted ? "cancelled" : "failed",
                jsonText(errorMessage(error), true),
              );
            }
            throw error;
          }
        }
        const { async, waitSeconds } = args as { async?: boolean; waitSeconds?: number };
        const waitMs = async ? 0 : waitSeconds === undefined ? this.#syncWaitMs : Math.round(waitSeconds * 1000);
        const job = this.#createBackgroundJob(name, invoke, progress, trackCard);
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
        this.#slots?.jobOwner(job.id, true);
        if (!waitMs) {
          const pending = this.#jobResult(job);
          return trackCard ? this.#progressCards.attachToResult(job.id, pending, "running") : pending;
        }
        const detached = jsonText({
          ok: true, ...this.#jobSnapshot(job), backgrounded: true,
          message: `Still running after ${waitMs}ms. Call agenthaul_job({ action: "wait", id: "${job.id}" }) or cancel with action "cancel".`,
        });
        return trackCard ? this.#progressCards.attachToResult(job.id, detached, "running") : detached;
      } finally {
        progress.stop();
      }
    });
  }

  #registerTools(config: AgenthaulConfig, ctx: Ctx): void {
    const fields = toolFields(Math.round(this.#syncWaitMs / 1000));
    const { text, strings, publishFields, waitSeconds, asyncFields } = fields;
    const sharedEnv =
      config.env !== undefined || config.forwardEnv !== undefined
        ? { ...(config.env !== undefined ? { env: config.env } : {}), ...(config.forwardEnv !== undefined ? { forwardEnv: config.forwardEnv } : {}) }
        : undefined;
    const syncOptions = (skipSecretScan?: boolean) => {
      const sync = skipSecretScan ? { ...config.sync, secretScan: false } : config.sync;
      return { ...(sync && { sync }), ...(config.cache && { cache: config.cache }), ...(sharedEnv && { sharedEnv }) };
    };

    const ws = config.workspace;
    if (ws) {
      let wsMod: typeof import("../presets/workspace.js") | undefined;
      this.#register(
        "agenthaul_workspace",
        "Control the persistent workspace. status never wakes it. Use up before delegation. " +
          (ws.idleCheck
            ? "suspend checks the queue and idle probe. Use watch with async: true to suspend after sustained idle."
            : "Only call suspend after confirming all external tasks have finished. Agenthaul checks its own queue."),
        z.object({ action: z.enum(ws.idleCheck ? WORKSPACE_ACTIONS : ["status", "up", "suspend"] as const), ...asyncFields }),
        async ({ action }, { progress, signal, onRemote }) => {
          const { workspace } = wsMod ?? await import("../presets/workspace.js");
          let remote: RemoteRun | undefined;
          try {
            const info = await workspace(ws, action, signal, message => progress.emit(message), {
              onSuspendSubmitted: machineId => {
                remote = { runner: ws.machine.provider.name, id: machineId };
                onRemote?.(remote);
              },
            });
            return jsonText(info);
          } catch (error) {
            if (!remote) throw error;
            remote.status = "unknown";
            return jsonText({ ok: false, ...remote, error: errorMessage(error) }, true);
          }
        },
        true,
        true,
        async () => { wsMod ??= await import("../presets/workspace.js"); },
      );
    }

    if (config.check) {
      const checkConfig = config.check;
      let checkMod: typeof import("../presets/check.js") | undefined;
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
          const { runCheck } = checkMod ?? await import("../presets/check.js");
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
        true,
        async () => { checkMod ??= await import("../presets/check.js"); },
      );
    }

    const runMachine = config.run?.machine ?? config.check?.machine;
    if (runMachine) {
      let runMod: typeof import("../presets/run.js") | undefined;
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
          const { runRemote } = runMod ?? await import("../presets/run.js");
          progress.emit("Starting remote command...");
          const lines: string[] = [];
          const code = await runRemote(runMachine, ctx, {
            ...syncOptions(args.skipSecretScan),
            ...args,
            timeoutMinutes: args.timeoutMinutes ?? config.run?.timeoutMinutes ?? 30,
            ...(config.run?.env !== undefined ? { env: config.run.env } : {}),
            ...(config.run?.forwardEnv !== undefined ? { forwardEnv: config.run.forwardEnv } : {}),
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
        true,
        async () => { runMod ??= await import("../presets/run.js"); },
      );
    }

    this.#phones.register(this.#register.bind(this), config, ctx, fields);

    const ios = config.ios;
    if (ios) {
      let iosMod: typeof import("../presets/ios.js") | undefined;
      this.#register("agenthaul_ios_run", "Run iOS Simulator checks on a configured CI runner.", z.object({
        runner: text.exactOptional(),
        ref: text.exactOptional(),
        harnessRef: text.exactOptional(),
        device: text.exactOptional(),
        machine: text.exactOptional(),
        url: text.exactOptional(),
        command: text.exactOptional(),
        flow: z.string().exactOptional(),
        out: text.exactOptional(),
        timeoutMinutes: z.number().positive().exactOptional(),
        ...asyncFields,
      }), async (args, job) => {
        const { iosRun } = iosMod ?? await import("../presets/ios.js");
        let remote: RemoteRun | undefined;
        try {
          const result = await iosRun(ios, ctx, {
            ...args, ...syncOptions(), signal: job.signal,
            onProgress: job.progress.emit,
            onTriggered(runner, id) {
              remote = { runner, id };
              job.onRemote?.(remote);
              job.progress.event?.({ type: "machine", machineId: id, provider: runner, stage: `Triggered ${runner} run ${id}` });
            },
          });
          let outDirRoot: string | undefined;
          try {
            outDirRoot = realpathSync(result.outDir);
          } catch {
            outDirRoot = undefined;
          }
          if (outDirRoot && result.screenshots.length) {
            const { contentTypeOf } = await import("../sinks/types.js");
            for (const file of result.screenshots) {
              const bytes = readContainedRegularFile(file, outDirRoot);
              if (!bytes) continue;
              const mimeType = contentTypeOf(file);
              job.progress.event?.({
                type: "capture",
                key: file,
                name: basename(file),
                dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
                mimeType,
              });
            }
          }
          if (remote && result.status === "cancelled") remote.status = result.status;
          return jsonText(result, !result.ok);
        } catch (error) {
          if (!remote) throw error;
          remote.status = "unknown";
          return jsonText({ ok: false, ...remote, error: errorMessage(error) }, true);
        }
      }, true, true, async () => { iosMod ??= await import("../presets/ios.js"); });
    }
    const hasManagedMachines = Boolean(runMachine || config.phone);
    if (hasManagedMachines || ws || ios) {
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
            return this.#progressCards.attachExisting(
              job.id,
              jsonText({ ok: true, ...this.#jobSnapshot(job), cancellationRequested: job.controller.signal.aborted }),
            );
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
          return this.#progressCards.attachExisting(job.id, this.#jobResult(job));
        },
        false,
        "passthrough",
      );
    }

    if (Object.keys(config.sinks ?? {}).length || config.phone || config.ios || config.evidence?.captures.length) {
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
        marker: z.string().regex(/\S/).exactOptional().describe("Optional non-empty HTML comment marker used when updateComment is true."),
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
          const [{ assertNoSecretsInText }, { collectPublishArtifacts, jobSummary, markdownTable, publishPrReport, upload }, { localSink }] =
            await Promise.all([
              import("../core/secrets.js"),
              import("../reporters/index.js"),
              import("../sinks/index.js"),
            ]);
          const title = args.title ?? "Screenshots";
          const publishSync: SyncOptions | undefined =
            config.publish?.secretScan !== undefined
              ? { ...config.sync, secretScan: config.publish.secretScan }
              : config.sync;
          const commentOptions = {
            ...this.#options.github,
            ...(publishSync !== undefined ? { sync: publishSync } : {}),
            ...(args.updateComment ? { update: true, marker: args.marker ?? `<!-- agenthaul:publish:${title} -->` } : {}),
          };
          if (args.marker !== undefined) {
            assertNoSecretsInText("PR comment marker", args.marker, publishSync);
          }
          if (commentOptions.marker !== undefined && commentOptions.marker !== args.marker) {
            assertNoSecretsInText("PR comment marker", commentOptions.marker, publishSync);
          }
          const sinkName = args.sink ?? "default";
          const sink =
            config.sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
          const reportFields = (report: Awaited<ReturnType<typeof publishPrReport>>) =>
            report.kind === "artifact"
              ? { prArtifactUrl: report.url, artifactNumber: report.number, artifactName: report.name, created: report.created }
              : { prCommentUrl: report.url };
          if (args.markdown !== undefined) {
            if (args.pr === undefined || args.files || args.dir) {
              return jsonText({ ok: false, error: 'Use "markdown" with "pr" and without "files" or "dir".' }, true);
            }
            if (!sink) return jsonText({ ok: false, error: `No sink named ${sinkName} in the config.` }, true);
            assertNoSecretsInText("markdown", args.markdown, publishSync);
            const report = await publishPrReport(
              sink,
              { pr: args.pr, body: args.markdown, ...(args.title !== undefined ? { title: args.title } : {}) },
              commentOptions,
            );
            return jsonText({
              ok: true,
              ...(report.kind === "artifact" ? { sink: sinkName } : {}),
              markdown: args.markdown,
              ...reportFields(report),
            });
          }
          if (!args.files?.length && !args.dir) {
            return jsonText({ ok: false, error: 'Provide at least one of "files" or "dir".' }, true);
          }
          if (!sink) return jsonText({ ok: false, error: `No sink named ${sinkName} in the config.` }, true);
          const items = collectPublishArtifacts(ctx.root, args.files, args.dir, {
            enforceContainment: true,
            ...(config.publish?.allowOutsidePaths !== undefined
              ? { allowOutsidePaths: config.publish.allowOutsidePaths }
              : {}),
            allowedTempDirs: this.#phones.allowedTempDirs(),
            ...(publishSync !== undefined ? { sync: publishSync } : {}),
          });
          if (!items.length) {
            return jsonText({ ok: false, error: "No files found to publish." }, true);
          }
          const prefix = args.prefix ?? (args.pr !== undefined ? `pr-${args.pr}` : "uploads");
          progress.emit(`Uploading ${items.length} file(s) to sink "${sinkName}"...`);
          const published = await upload(
            sink,
            items,
            prefix,
            args.pr !== undefined ? { pr: args.pr } : undefined,
            publishSync !== undefined ? { sync: publishSync } : undefined,
          );
          const markdown = markdownTable(published, title);
          let reportOut: Record<string, unknown> = { prCommentUrl: undefined };
          if (args.pr !== undefined && !args.uploadOnly) {
            progress.emit(
              sink.publishPr
                ? `Publishing PR artifact on PR #${args.pr}...`
                : `${args.updateComment ? "Updating" : "Posting"} comment on PR #${args.pr}...`,
            );
            const report = await publishPrReport(
              sink,
              { pr: args.pr, body: markdown, ...(args.title !== undefined ? { title: args.title } : {}) },
              commentOptions,
            );
            reportOut = reportFields(report);
            log(report.kind === "artifact" ? `Published PR artifact: ${report.url}` : `Commented: ${report.url}`);
          }
          const addedJobSummary = args.uploadOnly ? false : jobSummary(markdown);
          if (addedJobSummary) log("Added to the GitHub job summary.");
          return jsonText({
            ok: true,
            sink: sinkName,
            prefix,
            published,
            markdown,
            ...reportOut,
            jobSummary: addedJobSummary,
          });
        },
      );
    }

    if (config.evidence?.captures.length) {
      const evidenceSchema = z.object({
        captures: strings.exactOptional().describe("Capture names to run (defaults to all configured evidence.captures)."),
        baseRef: text.exactOptional().describe("Base git ref to compare against."),
        headRef: text.exactOptional().describe("Head git ref (defaults to current working tree HEAD)."),
        ...publishFields,
        marker: z.string().regex(/\S/).exactOptional().describe("Non-empty HTML comment marker used for PR comment upsert (ignored by githubPrArtifactSink, which updates artifacts by title)."),
        device: text.exactOptional().describe("Optional device label recorded in the evidence manifest."),
        viewport: EvidenceViewportInputSchema.optional().describe("Optional viewport specification recorded in the evidence manifest."),
        costEstimate: EvidenceCostEstimateSchema.optional().describe("Optional cost estimate recorded in the evidence manifest."),
        notChecked: strings.exactOptional().describe("Consumer-supplied notes listing what was not checked in this run."),
        uploadOnly: z.boolean().optional().describe("Upload paired artifacts and return manifest + URLs without posting a PR comment or PR artifact."),
      });
      this.#register(
        "agenthaul_evidence",
        "Run configured opaque evidence captures on base and head refs, pair collected media by filename, build a structured evidence manifest, upload via sink, and optionally publish a PR artifact (with githubPrArtifactSink, updated by title) or upsert one tagged PR comment (matched by marker).",
        evidenceSchema,
        async (args, { progress, signal }) => {
          const { runEvidence } = await import("../evidence/index.js");
          const evidenceSync: SyncOptions | undefined =
            config.publish?.secretScan !== undefined
              ? { ...config.sync, secretScan: config.publish.secretScan }
              : config.sync;
          const result = await runEvidence(config, ctx, {
            ...(args.captures !== undefined ? { captures: args.captures } : {}),
            ...(args.baseRef !== undefined ? { baseRef: args.baseRef } : {}),
            ...(args.headRef !== undefined ? { headRef: args.headRef } : {}),
            ...(args.pr !== undefined ? { pr: args.pr } : {}),
            ...(args.sink !== undefined ? { sink: args.sink } : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.marker !== undefined ? { marker: args.marker } : {}),
            ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
            ...(args.device !== undefined ? { device: args.device } : {}),
            ...(args.viewport !== undefined ? { viewport: args.viewport } : {}),
            ...(args.costEstimate !== undefined ? { costEstimate: args.costEstimate } : {}),
            ...(args.notChecked !== undefined ? { notChecked: args.notChecked } : {}),
            ...(evidenceSync !== undefined ? { sync: evidenceSync } : {}),
            ...(args.uploadOnly ? { uploadOnly: true } : {}),
            ...(this.#options.github !== undefined ? { github: this.#options.github } : {}),
            signal,
            onProgress: (msg) => progress.emit(msg),
          });
          return jsonText({ ok: true, ...result });
        },
      );
    }

    if (hasManagedMachines || (ios && process.env.AGENTHAUL_RUN_SCOPE)) {
      const reapSchema = z.object({
        dryRun: z.boolean().exactOptional(),
        all: z.boolean().exactOptional(),
      });
      this.#register(
        "agenthaul_reap",
        "List or delete expired (or with `all: true`, all non-persistent) agenthaul-labelled cloud machines.",
        reapSchema,
        async (args, { progress }) => {
          const { reap } = await import("../core/reaper.js");
          progress.emit(args.dryRun ? "Listing agenthaul machines..." : "Reaping agenthaul machines...");
          const r = await reap(config, args);
          const phoneProvider = config.phone?.machine.provider.name;
          if (!args.dryRun && phoneProvider) {
            const gone = new Set([
              ...r.deleted.filter((m) => m.provider === phoneProvider).map((m) => m.id),
              ...r.prunedSessions.filter((s) => s.provider === phoneProvider).map((s) => s.machineId),
            ]);
            for (const id of gone) await this.#phones.releasePhone(id);
            if (process.env.AGENTHAUL_DAEMON_ID && gone.size) {
              this.#slots ??= await import("./slots.js");
              this.#slots.releasePhones([...gone]);
            }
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

    if (runMachine || config.phone) {
      const machines = { check: config.check?.machine, run: runMachine, phone: config.phone?.machine };
      const probeJobs = (["check", "run", "phone"] as const).filter(job => machines[job]);
      this.#register(
        "agenthaul_probe",
        `Inspect capabilities (KVM, GPU, CPUs, memory, disk, tools) of a configured machine (${probeJobs.join(", ")}), optionally asserting required capabilities.`,
        z.object({
          job: z.enum(probeJobs),
          require: z.array(z.string()).optional(),
        }),
        async ({ job, require: requirements }, { progress, signal }) => {
          const spec = machines[job];
          if (!spec) throw new Error(`No ${job} machine configured.`);
          progress.emit(`Probing ${job} machine...`);
          const { probeMachine } = await import("../core/probe.js");
          const payload = await probeMachine(spec, requirements ?? [], {
            signal,
            onMachine: (machine) => {
              progress.event?.({
                type: "machine",
                machineId: machine.id,
                provider: machine.provider.name,
                stage: `Probing ${machine.id}...`,
              });
            },
          });
          return payload.requirements && !payload.requirements.ok
            ? { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], isError: true }
            : jsonText(payload);
        },
      );
    }

    if (hasManagedMachines || config.usage !== undefined || ios) {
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
          const { summarizeUsage } = await import("../core/usage.js");
          const { ledger = config.usage?.ledgerPath, ...filters } = args;
          if (process.env.AGENTHAUL_RUN_SCOPE) {
            const { records } = await import("./history.js");
            return jsonText(summarizeUsage({
              ...filters, config: this.#usage, records: records(),
            }));
          }
          return jsonText(summarizeUsage({
            ...filters,
            ...(ledger && { ledgerPath: resolveWithHome(ledger, ctx.root) }),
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
          const { probeCache, resolveCacheConfig, resolveCacheEnv } = await import("../core/cache.js");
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

    if (this.#hasUiTools) {
      this.registerTool(
        PROGRESS_STATE_TOOL_NAME,
        {
          description: "Return live structured progress card state for an active or recent Agenthaul MCP run (used by the MCP Apps progress card).",
          inputSchema: z.object({
            runId: text.exactOptional(),
            jobId: text.exactOptional(),
          }),
          _meta: PROGRESS_STATE_TOOL_META,
        },
        async (args) => {
          if (!args.runId && !args.jobId) {
            return jsonText({ ok: false, error: "Provide runId or jobId to query progress state." });
          }
          const state = this.#progressCards.getState({
            ...(args.runId ? { runId: args.runId } : {}),
            ...(args.jobId ? { jobId: args.jobId } : {}),
          });
          const result = jsonText({ ok: Boolean(state), ...(state ? { state } : { error: "No matching run found." }) });
          if (state) {
            result["_meta"] = { progressCard: state };
          }
          return result;
        },
      );
    }
  }

  /** Machine ids of ephemeral phones currently tracked by this MCP session. */
  activePhoneIds(): string[] {
    return this.#phones.activePhoneIds();
  }

  /** Abort running background jobs and destroy every open phone and in-flight ephemeral machine (idempotent). */
  async cleanup(): Promise<void> {
    if (this.#cleanupPromise) return this.#cleanupPromise;
    const runningJobs = [...this.#running].map(job => {
      job.controller.abort("server shutting down");
      return job.completion;
    });
    const { phones, pooledMachines } = this.#phones.drain();
    if (!phones.length && !pooledMachines.length && !runningJobs.length) return;
    this.#cleanupPromise = (async () => {
      const [{ claimIdleForRetirement, releaseRetirementClaim, removePooledPhone }, { withUsagePolicy }] = await Promise.all([
        import("../phone/index.js"),
        import("../core/usage.js"),
      ]);
      await withUsagePolicy(this.#usage, async () => {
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
          this.#phones.releaseSlot(machine.id);
        } catch (error) {
          if (isNotFound(error)) {
            removePooledPhone(machine.id, removeOpts);
            this.#phones.releaseSlot(machine.id);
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
      });
      this.#cleanupPromise = undefined;
    })();
    return this.#cleanupPromise;
  }
}

/** Create a configured MCP server instance. */
export function createMcpServer(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}): McpServer {
  return new McpServer(config, ctx, options);
}
