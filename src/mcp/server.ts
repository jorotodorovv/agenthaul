import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { runCustomTool, type AgenthaulConfig, type Ctx } from "../config.js";
import { errorMessage, parseJson } from "../core/json.js";
import { log } from "../core/log.js";
import { acquire } from "../core/machine.js";
import { probe } from "../core/probe.js";
import { reap, specsFromConfig } from "../core/reaper.js";
import { runCheck } from "../presets/check.js";
import { Phone, PhoneActStepSchema, phoneAt, phoneUp, type PhoneShot } from "../presets/phone/index.js";
import { phoneVerify } from "../presets/phone/verify.js";
import { runRemote } from "../presets/run.js";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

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

interface RegisteredTool extends McpToolDefinition {
  schema: z.ZodType;
  handler: (args: unknown) => Promise<McpToolResult>;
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

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const InitializeParamsSchema = z
  .object({
    protocolVersion: z.string().optional(),
  })
  .optional();

const ToolsCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.unknown().optional(),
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

export interface McpServerOptions {
  /** Input stream for newline-delimited JSON-RPC requests. Defaults to `process.stdin`. */
  input?: Readable;
  /** Output stream for newline-delimited JSON-RPC responses. Defaults to `process.stdout`. */
  output?: Writable;
  /** Whether `start()` attaches `SIGINT`/`SIGTERM` handlers to destroy open phones. Default true. */
  handleSignals?: boolean;
  /** Server version string reported in `initialize`. Defaults to agenthaul's `package.json` version. */
  version?: string;
}

/** Zero-dependency newline-delimited JSON-RPC 2.0 MCP stdio server backed by `agenthaul.config.*`. */
export class McpServer {
  readonly #config: AgenthaulConfig;
  readonly #ctx: Ctx;
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #handleSignals: boolean;
  readonly #version: string;
  readonly #tools = new Map<string, RegisteredTool>();
  readonly #activePhones = new Map<string, Phone>();
  #cleanupPromise: Promise<void> | undefined;

  constructor(config: AgenthaulConfig, ctx: Ctx, options: McpServerOptions = {}) {
    this.#config = config;
    this.#ctx = ctx;
    this.#input = options.input ?? process.stdin;
    this.#output = options.output ?? process.stdout;
    this.#handleSignals = options.handleSignals ?? true;
    this.#version = options.version ?? packageVersion();
    this.#registerTools();
  }

  #register<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    handler: (args: z.infer<S>) => Promise<McpToolResult>,
  ): void {
    this.#tools.set(name, {
      name,
      description,
      inputSchema: zodToInputSchema(schema),
      schema,
      handler: (args) => handler(args as z.infer<S>),
    });
  }

  #registerTools(): void {
    const config = this.#config;
    const ctx = this.#ctx;

    if (config.check) {
      const checkConfig = config.check;
      const checkSchema = z.object({
        steps: z.array(z.string().min(1)).optional(),
        skipSecretScan: z.boolean().optional(),
      });
      this.#register(
        "agenthaul_check",
        `Run configured repository checks remotely (${Object.keys(checkConfig.steps).join(", ")}).`,
        checkSchema,
        async (args) => {
          const sync = args.skipSecretScan ? { ...config.sync, secretScan: false } : config.sync;
          const r = await runCheck(checkConfig, ctx, args.steps ?? [], {
            ...(sync !== undefined ? { sync } : {}),
            ...(config.cache !== undefined ? { cache: config.cache } : {}),
            onOutput: (text) => process.stderr.write(text),
          });
          return jsonText({ ok: r.ok, steps: r.steps, logsDir: r.logs }, !r.ok);
        },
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
        });
        this.#register(
          "agenthaul_run",
          "Run an arbitrary shell command in the uploaded repository working tree on a remote machine.",
          runSchema,
          async (args) => {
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
              onLine: (line) => {
                lines.push(line);
                process.stderr.write(`${line}\n`);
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
          },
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
      });
      this.#register(
        "agenthaul_phone_verify",
        "Atomically boot a cloud Android phone, run prepare/act/Maestro/logcat checks, optionally publish screenshots, and destroy the VM (unless `keepOnFailure` is true and verification fails).",
        phoneVerifySchema,
        async (args) => {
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
          });
          const summary = {
            ok: r.ok,
            outDir: r.outDir,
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
        },
      );

      const phoneSessionSchema = z.object({
        action: z.enum(["up", "down"]),
        id: z.string().min(1).optional(),
        skipPrepare: z.boolean().optional(),
        args: z.record(z.string(), z.string()).optional(),
      });
      this.#register(
        "agenthaul_phone_session",
        "Start (`up`) or destroy (`down`) an interactive cloud Android phone session. Open phones are auto-destroyed when the MCP session ends.",
        phoneSessionSchema,
        async (args) => {
          if (args.action === "up") {
            const phone = await phoneUp(phoneConfig, ctx, {
              ...(args.skipPrepare !== undefined ? { skipPrepare: args.skipPrepare } : {}),
              ...(args.args !== undefined ? { args: args.args } : {}),
            });
            this.#activePhones.set(phone.machine.id, phone);
            return jsonText({ ok: true, action: "up", id: phone.machine.id });
          }
          if (!args.id) {
            return jsonText({ ok: false, error: 'Missing required "id" for action "down".' }, true);
          }
          const tracked = this.#activePhones.get(args.id);
          if (tracked) {
            this.#activePhones.delete(args.id);
            await tracked.machine.destroy();
          } else {
            const attached = await phoneAt(phoneConfig, ctx, args.id);
            try {
              await attached.machine.destroy();
            } finally {
              await attached.machine.close();
            }
          }
          return jsonText({ ok: true, action: "down", id: args.id });
        },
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
        async (args) => {
          const tracked = this.#activePhones.get(args.id);
          const phone = tracked ?? (await phoneAt(phoneConfig, ctx, args.id));
          try {
            const act = await phone.act(args.steps);
            let logcat: { text: string; hits: string[] } | undefined;
            if (args.logcatFailOn?.length) {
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
        },
      );
    }

    if (specsFromConfig(config).length > 0) {
      const reapSchema = z.object({
        dryRun: z.boolean().optional(),
        all: z.boolean().optional(),
      });
      this.#register(
        "agenthaul_reap",
        "List or delete expired (or with `all: true`, all non-persistent) agenthaul-labelled cloud machines.",
        reapSchema,
        async (args) => {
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
          async (args) => {
            const spec =
              args.job === "phone"
                ? config.phone?.machine
                : args.job === "run"
                  ? (config.run?.machine ?? config.check?.machine)
                  : config.check?.machine;
            if (!spec) {
              return jsonText({ ok: false, error: `No ${args.job} machine configured.` }, true);
            }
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

  /** Destroy every ephemeral phone opened in this MCP session (idempotent). */
  async cleanup(): Promise<void> {
    if (this.#cleanupPromise) return this.#cleanupPromise;
    const phones = [...this.#activePhones.values()];
    this.#activePhones.clear();
    if (!phones.length) return;
    this.#cleanupPromise = (async () => {
      log(`Cleaning up ${phones.length} open phone session(s)...`);
      await Promise.allSettled(
        phones.map(async (phone) => {
          try {
            await phone.machine.destroy();
          } catch (error) {
            log(`Failed to destroy phone ${phone.machine.id}: ${errorMessage(error)}`);
          }
        }),
      );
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

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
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
        const requested = parsed.data?.protocolVersion;
        const protocolVersion =
          requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "agenthaul", version: this.#version },
        });
      }
      case "ping":
        return reply({});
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
        try {
          return reply(await tool.handler(validated.data));
        } catch (error) {
          return reply(jsonText(errorMessage(error), true));
        }
      }
      default:
        return fail(-32601, `Method not found: ${method}`);
    }
  }

  /** Run the stdio transport loop until stdin closes or a termination signal arrives. */
  async start(): Promise<void> {
    let buffer = "";
    let chain: Promise<void> = Promise.resolve();
    let shuttingDown = false;

    const writeResponse = (response: JsonRpcResponse): void => {
      if (this.#output.writableEnded || this.#output.destroyed) return;
      this.#output.write(`${JSON.stringify(response)}\n`);
    };

    const enqueueLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      chain = chain.then(async () => {
        try {
          const response = await this.handleLine(trimmed);
          if (response) writeResponse(response);
        } catch (error) {
          log(`MCP internal error: ${errorMessage(error)}`);
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: `Internal error: ${errorMessage(error)}` },
          });
        }
      });
    };

    return new Promise<void>((resolveDone) => {
      const finish = (): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        cleanupListeners();
        void chain
          .catch(() => undefined)
          .then(() => this.cleanup())
          .finally(() => resolveDone());
      };

      const onData = (chunk: Buffer | string): void => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          enqueueLine(line);
          newline = buffer.indexOf("\n");
        }
      };

      const onEnd = (): void => {
        if (buffer.trim()) {
          enqueueLine(buffer);
          buffer = "";
        }
        finish();
      };

      const onSignal = (signal: NodeJS.Signals): void => {
        log(`Received ${signal}; shutting down agenthaul MCP server.`);
        finish();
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
