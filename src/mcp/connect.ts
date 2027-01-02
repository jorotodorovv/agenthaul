import { readFileSync, realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ProtocolError, type Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { resolveWithHome } from "../core/env.js";
import { errorMessage } from "../core/json.js";
import { log, packageVersion } from "../core/log.js";
import { gateway, worker } from "./gateway.js";
import { runStdio, type McpServerOptions } from "./server.js";
import { settings } from "./service.js";
import { canonicalGitRoot, trustedConfig, trustKey } from "./workspace.js";

const info = { name: "agenthaul", version: packageVersion() };

const ServiceSettingsSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
  global: z.boolean().optional(),
  projects: z.array(z.string()).optional(),
});

const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EPIPE",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

export interface ServiceSettings {
  port: number;
  token: string;
  global: boolean;
  projects: string[];
}

interface ConnectRoute {
  url: string;
  path: string;
  workspace: string;
  mode: "global" | "project" | "default";
  projectName?: string;
}

export type RouteResolution =
  | { kind: "route"; route: ConnectRoute }
  | { kind: "unmatched"; workspace: string; key: string; registeredProjects: string[] };

export interface ConnectOptions {
  /** Fall back to local `agenthaul mcp --global` stdio behavior when the daemon is unavailable or doesn't route this repo. */
  fallbackStdio?: boolean;
  /** Override `~/.agenthaul/service.json` path (primarily for tests). */
  settingsPath?: string;
  /** Override launch working directory when the MCP client does not support `roots/list`. */
  cwd?: string;
  /** Override stdio input stream (primarily for tests). */
  input?: Readable;
  /** Override stdio output stream (primarily for tests). */
  output?: Writable;
  /** Whether to register SIGINT/SIGTERM shutdown handlers. Default true. */
  handleSignals?: boolean;
  /** Custom stderr logger (defaults to `log` from core/log.ts). */
  onLog?: (message: string) => void;
}

interface FormatErrorContext {
  route: ConnectRoute;
  settingsPath: string;
  workspace: string;
  token?: string;
  localTrusted?: boolean;
}

type WorkspaceSelection =
  | { kind: "workspace"; root: string }
  | { kind: "none"; reason: string };

interface ActiveHttpConnection {
  readonly kind: "http";
  readonly workspace: string;
  readonly route: ConnectRoute;
  readonly token: string;
  readonly client: Client;
}

interface ActiveStdioConnection {
  readonly kind: "stdio";
  readonly workspace: string;
  readonly worker: ReturnType<typeof worker>;
  readonly client: Client;
}

type ActiveConnection = ActiveHttpConnection | ActiveStdioConnection;

class BridgeProtocolError extends ProtocolError {}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Remove bearer tokens and Authorization values before writing diagnostics to stderr or JSON-RPC. */
export function sanitizeDiagnostic(message: string, token?: string): string {
  let out = message;
  if (token) out = out.split(token).join("[redacted]");
  return out.replace(/\bBearer\s+[^\s"']+/gi, "Bearer [redacted]");
}

/** Read and validate `~/.agenthaul/service.json`. Returns undefined when the file does not exist. */
export function readServiceSettings(file: string = settings): ServiceSettings | undefined {
  let rawText: string;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read service settings at ${file}: ${errorMessage(error)}`, { cause: error });
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error(
      `Invalid service settings at ${file}. Reinstall with \`agenthaul mcp uninstall && agenthaul mcp install ...\`.`,
    );
  }
  const parsed = ServiceSettingsSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(
      `Invalid service settings at ${file}. Reinstall with \`agenthaul mcp uninstall && agenthaul mcp install ...\`.`,
    );
  }
  return {
    port: parsed.data.port,
    token: parsed.data.token,
    global: parsed.data.global ?? false,
    projects: parsed.data.projects ?? [],
  };
}

/** Resolve the daemon HTTP route (`/mcp` or `/mcp/<name>`) for a Git checkout or linked worktree. */
export function resolveConnectRoute(
  workspaceDir: string,
  service: Pick<ServiceSettings, "port" | "global" | "projects">,
  cwd: string = process.cwd(),
): RouteResolution {
  const canonical = canonicalGitRoot(workspaceDir) ?? safeRealpath(workspaceDir) ?? workspaceDir;
  const key = trustKey(canonical);
  const origin = `http://127.0.0.1:${service.port}`;

  if (service.global) {
    return {
      kind: "route",
      route: { url: `${origin}/mcp`, path: "/mcp", workspace: canonical, mode: "global" },
    };
  }
  if (service.projects.length === 0) {
    return {
      kind: "route",
      route: { url: `${origin}/mcp`, path: "/mcp", workspace: canonical, mode: "default" },
    };
  }

  const parsedEntries: Array<{ name: string; root?: string; key?: string }> = [];
  for (const entry of service.projects) {
    const match = entry.match(/^([a-zA-Z0-9_-]+)=(.+)$/);
    if (!match) continue;
    const name = match[1];
    const rawPath = match[2];
    if (!name || !rawPath) continue;
    const expanded = resolveWithHome(rawPath, cwd);
    const entryRoot = canonicalGitRoot(expanded) ?? safeRealpath(expanded);
    const entryKey = entryRoot ? trustKey(entryRoot) : undefined;
    parsedEntries.push({
      name,
      ...(entryRoot !== undefined ? { root: entryRoot } : {}),
      ...(entryKey !== undefined ? { key: entryKey } : {}),
    });
  }

  const exact = parsedEntries.find((entry) => entry.root === canonical);
  const byRepo = exact ?? parsedEntries.find((entry) => entry.key === key);
  if (byRepo) {
    const path = `/mcp/${byRepo.name}`;
    return {
      kind: "route",
      route: {
        url: `${origin}${path}`,
        path,
        workspace: canonical,
        mode: "project",
        projectName: byRepo.name,
      },
    };
  }

  return {
    kind: "unmatched",
    workspace: canonical,
    key,
    registeredProjects: parsedEntries.map((entry) => entry.name),
  };
}

/** Detect network / connection-refused errors from Node or Bun fetch transports. */
function isConnectionError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === "object") {
      const record = current as { code?: unknown; cause?: unknown; errors?: unknown; message?: unknown };
      if (typeof record.code === "string" && CONNECTION_ERROR_CODES.has(record.code)) return true;
      if (typeof record.message === "string" && /ECONNREFUSED|ConnectionRefused|Unable to connect|fetch failed|ECONNRESET|ETIMEDOUT/i.test(record.message)) {
        return true;
      }
      if (record.cause !== undefined) stack.push(record.cause);
      if (Array.isArray(record.errors)) {
        for (const inner of record.errors) stack.push(inner);
      }
    }
  }
  return false;
}

function httpErrorStatus(error: unknown): number | undefined {
  if (error instanceof SdkHttpError) return error.status;
  if (typeof error === "object" && error !== null) {
    const rec = error as { status?: unknown; data?: { status?: unknown } };
    if (typeof rec.status === "number") return rec.status;
    if (typeof rec.data?.status === "number") return rec.data.status;
  }
  return undefined;
}

/** Translate transport / HTTP errors into clear, actionable messages without leaking tokens. */
export function formatConnectError(
  error: unknown,
  ctx: FormatErrorContext,
): { code: number; message: string } {
  const status = httpErrorStatus(error);
  if (status === 403) {
    const trusted = ctx.localTrusted ?? Boolean(trustedConfig(ctx.workspace));
    if (!trusted) {
      return {
        code: -32602,
        message: sanitizeDiagnostic(
          `Agenthaul MCP daemon at ${ctx.route.url} rejected ${ctx.workspace} (HTTP 403): checkout is untrusted or its agenthaul config changed. Review the config and run \`agenthaul mcp trust\` in ${ctx.workspace}, then restart the daemon if needed (\`agenthaul mcp status\`).`,
          ctx.token,
        ),
      };
    }
    if (ctx.route.mode === "default") {
      return {
        code: -32602,
        message: sanitizeDiagnostic(
          `Agenthaul MCP daemon at ${ctx.route.url} rejected ${ctx.workspace} (HTTP 403): the daemon may be serving a different repository or need a restart after config changes. Review the config and run \`agenthaul mcp trust\` (and restart the daemon), reinstall with \`agenthaul mcp install --global\`, or pass \`--fallback-stdio\`.`,
          ctx.token,
        ),
      };
    }
    return {
      code: -32602,
      message: sanitizeDiagnostic(
        `Agenthaul MCP daemon at ${ctx.route.url} rejected ${ctx.workspace} (HTTP 403): checkout is untrusted or its config hash drifted. Review the config and run \`agenthaul mcp trust\` in ${ctx.workspace}, and restart the daemon if needed.`,
        ctx.token,
      ),
    };
  }
  if (status === 401) {
    return {
      code: -32603,
      message: sanitizeDiagnostic(
        `Agenthaul MCP daemon at ${ctx.route.url} rejected authentication (HTTP 401). The bearer token in ${ctx.settingsPath} does not match the running daemon. Check \`agenthaul mcp status\` or reinstall the service.`,
        ctx.token,
      ),
    };
  }
  if (status === 404) {
    return {
      code: -32603,
      message: sanitizeDiagnostic(
        `Agenthaul MCP route ${ctx.route.url} was not found (HTTP 404). The running daemon's routes may differ from ${ctx.settingsPath}; check \`agenthaul mcp status\` or restart the daemon.`,
        ctx.token,
      ),
    };
  }
  if (status !== undefined) {
    return {
      code: -32603,
      message: sanitizeDiagnostic(
        `Agenthaul MCP daemon at ${ctx.route.url} returned HTTP ${status}. Check \`agenthaul mcp status\` or daemon logs.`,
        ctx.token,
      ),
    };
  }
  if (isConnectionError(error)) {
    return {
      code: -32603,
      message: sanitizeDiagnostic(
        `Cannot reach the local Agenthaul MCP daemon at ${ctx.route.url} (connection refused / unreachable). Check \`agenthaul mcp status\` or start it with \`agenthaul mcp serve\` (or pass \`--fallback-stdio\` for local stdio mode).`,
        ctx.token,
      ),
    };
  }
  const raw = errorMessage(error);
  if (/Config changed|Project trust or config changed/i.test(raw)) {
    return {
      code: -32602,
      message: sanitizeDiagnostic(
        `Agenthaul MCP daemon reported config drift for ${ctx.workspace}. Review the config, run \`agenthaul mcp trust\`, and restart the daemon (\`agenthaul mcp status\`).`,
        ctx.token,
      ),
    };
  }
  return {
    code: error instanceof ProtocolError ? error.code : -32603,
    message: sanitizeDiagnostic(raw, ctx.token),
  };
}

/**
 * Create a stdio-facing MCP `Server` that bridges each workspace checkout to the local
 * Streamable HTTP daemon (with `X-Agenthaul-Workspace`), with optional `--fallback-stdio`.
 */
function createConnectBridge(options: ConnectOptions = {}): { server: Server; close: () => Promise<void> } {
  const settingsPath = options.settingsPath ?? settings;
  const fallbackStdio = Boolean(options.fallbackStdio);
  const launchCwd = options.cwd ?? process.cwd();
  const emitLog = options.onLog ?? log;

  let active: ActiveConnection | undefined;
  let selection: WorkspaceSelection | undefined;
  let changing: Promise<void> | undefined;
  let connecting: { gen: number; promise: Promise<Client | undefined> } | undefined;
  let generation = 0;
  let closed = false;

  async function closeConnection(conn: ActiveConnection | undefined): Promise<void> {
    if (!conn) return;
    try {
      if (conn.kind === "stdio") await conn.worker.close();
      else await conn.client.close();
    } catch {
      // Ignore transport teardown errors during reconnect or shutdown.
    }
  }

  async function closeActive(): Promise<void> {
    const current = active;
    active = undefined;
    await closeConnection(current);
  }

  function fail(code: number, message: string, token?: string): never {
    const safe = sanitizeDiagnostic(message, token);
    emitLog(safe);
    throw new BridgeProtocolError(code, safe);
  }

  async function connectStdioFallback(workspace: string, call: boolean, gen: number): Promise<Client | undefined> {
    const trusted = trustedConfig(workspace);
    if (!trusted) {
      if (!call) {
        emitLog(`Checkout ${workspace} is untrusted or has no agenthaul config. Review the config and run \`agenthaul mcp trust\`.`);
        return undefined;
      }
      fail(
        -32602,
        `Checkout ${workspace} is untrusted or has no agenthaul config. Review the config and run \`agenthaul mcp trust\` in ${workspace}.`,
      );
    }
    const w = worker(trusted);
    let client: Client;
    try {
      client = await w.connect();
    } catch (error) {
      await w.close()?.catch(() => {});
      throw error;
    }
    if (closed || gen !== generation) {
      await w.close()?.catch(() => {});
      return undefined;
    }
    client.onclose = () => {
      if (active?.kind === "stdio" && active.client === client) active = undefined;
    };
    active = { kind: "stdio", workspace, worker: w, client };
    return client;
  }

  async function connectWorkspace(workspace: string, call: boolean): Promise<Client | undefined> {
    if (closed) return undefined;
    if (active && active.workspace === workspace) return active.client;
    if (connecting && connecting.gen === generation) return connecting.promise;

    const gen = generation;
    const attempt = (async (): Promise<Client | undefined> => {
      let service: ServiceSettings | undefined;
      try {
        service = readServiceSettings(settingsPath);
      } catch (error) {
        fail(-32603, errorMessage(error));
      }

      if (!service) {
        if (fallbackStdio) {
          emitLog(`No daemon settings found at ${settingsPath}; falling back to local stdio mode (\`agenthaul mcp --global\`).`);
          return connectStdioFallback(workspace, call, gen);
        }
        fail(
          -32603,
          `Agenthaul MCP service is not configured (${settingsPath} not found). Install the daemon with \`agenthaul mcp install --global\`, check \`agenthaul mcp status\`, start one with \`agenthaul mcp serve\`, or pass \`--fallback-stdio\`.`,
        );
      }

      const resolution = resolveConnectRoute(workspace, service, launchCwd);
      if (resolution.kind === "unmatched") {
        if (fallbackStdio) {
          emitLog(`Repository ${workspace} is not routed by the local daemon; falling back to local stdio mode (\`agenthaul mcp --global\`).`);
          return connectStdioFallback(workspace, call, gen);
        }
        const routesLabel = resolution.registeredProjects.length
          ? ` (configured routes: ${resolution.registeredProjects.join(", ")})`
          : "";
        fail(
          -32602,
          `Repository ${workspace} is not registered in ${settingsPath}${routesLabel}. Reinstall with \`agenthaul mcp install --global\` or \`--project <name>=${workspace}\`, or pass \`--fallback-stdio\`.`,
          service.token,
        );
      }

      const { route } = resolution;
      const client = new Client(info);
      const transport = new StreamableHTTPClientTransport(new URL(route.url), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${service.token}`,
            "X-Agenthaul-Workspace": route.workspace,
          },
        },
      });

      try {
        await client.connect(transport);
      } catch (error) {
        await client.close().catch(() => {});
        if (closed || gen !== generation) return undefined;

        if (isConnectionError(error) && fallbackStdio) {
          emitLog(
            sanitizeDiagnostic(
              `Cannot reach local Agenthaul MCP daemon at ${route.url}; falling back to local stdio mode (\`agenthaul mcp --global\`).`,
              service.token,
            ),
          );
          return connectStdioFallback(workspace, call, gen);
        }

        const status = httpErrorStatus(error);
        if (status === 403) {
          const localTrusted = Boolean(trustedConfig(workspace));
          if (localTrusted && route.mode === "default" && fallbackStdio) {
            emitLog(
              sanitizeDiagnostic(
                `Local Agenthaul MCP daemon at ${route.url} is serving another repository; falling back to local stdio mode (\`agenthaul mcp --global\`).`,
                service.token,
              ),
            );
            return connectStdioFallback(workspace, call, gen);
          }
          const formatted = formatConnectError(error, {
            route,
            settingsPath,
            workspace,
            token: service.token,
            localTrusted,
          });
          fail(formatted.code, formatted.message, service.token);
        }

        const formatted = formatConnectError(error, {
          route,
          settingsPath,
          workspace,
          token: service.token,
        });
        fail(formatted.code, formatted.message, service.token);
      }

      if (closed || gen !== generation) {
        await client.close().catch(() => {});
        return undefined;
      }

      client.onclose = () => {
        if (active?.kind === "http" && active.client === client) active = undefined;
      };
      active = { kind: "http", workspace, route, token: service.token, client };
      return client;
    })().finally(() => {
      if (connecting?.promise === attempt) connecting = undefined;
    });

    connecting = { gen, promise: attempt };
    return attempt;
  }

  function resolveDir(dir: string): WorkspaceSelection {
    const root = canonicalGitRoot(dir);
    if (!root) {
      return {
        kind: "none",
        reason: `Directory ${dir} is not inside a Git repository.`,
      };
    }
    return { kind: "workspace", root };
  }

  async function selectWorkspace(): Promise<WorkspaceSelection> {
    if (!server.getClientCapabilities()?.roots) return resolveDir(launchCwd);
    let roots: Array<{ uri: string }>;
    try {
      const response = await server.listRoots({}, { timeout: 5000 });
      roots = response.roots;
    } catch {
      return resolveDir(launchCwd);
    }
    if (roots.length === 0) {
      return { kind: "none", reason: "No MCP workspace root was provided by the client." };
    }
    if (roots.length > 1) {
      return { kind: "none", reason: "Multiple MCP workspace roots are open; open a single repository root." };
    }
    const only = roots[0];
    if (!only) return { kind: "none", reason: "No MCP workspace root was provided by the client." };
    let rootPath: string;
    try {
      rootPath = fileURLToPath(only.uri);
    } catch {
      return { kind: "none", reason: `Unsupported MCP root URI: ${only.uri}` };
    }
    return resolveDir(rootPath);
  }

  function refresh(notify: boolean): Promise<void> {
    const prev = changing;
    const change = (async () => {
      await prev?.catch(() => {});
      if (closed) return;
      const next = await selectWorkspace();
      const prevWorkspace = selection?.kind === "workspace" ? selection.root : undefined;
      const nextWorkspace = next.kind === "workspace" ? next.root : undefined;
      selection = next;
      if (prevWorkspace !== nextWorkspace) {
        generation++;
        await closeActive();
        if (notify && !closed) {
          await server.sendToolListChanged().catch(() => {});
        }
      }
    })().finally(() => {
      if (changing === change) changing = undefined;
    });
    changing = change;
    return change;
  }

  const server = gateway(
    async (call) => {
      if (changing && call && active) throw new ProtocolError(-32602, "Workspace is changing.");
      if (!selection && !changing) void refresh(false);
      for (let pending = changing; pending; pending = changing) await pending;
      if (!selection || selection.kind !== "workspace") {
        if (call) throw new ProtocolError(-32602, selection?.reason ?? "No single Git workspace root found.");
        return undefined;
      }
      return connectWorkspace(selection.root, call);
    },
    true,
    undefined,
    async (error) => {
      if (error instanceof BridgeProtocolError) throw error;
      const current = active;
      if (current?.kind === "http") {
        const status = httpErrorStatus(error);
        const connErr = isConnectionError(error);
        const drift = /Config changed|Project trust or config changed/i.test(errorMessage(error));
        if (status !== undefined || connErr || drift) {
          await closeActive();
          const formatted = formatConnectError(error, {
            route: current.route,
            settingsPath,
            workspace: current.workspace,
            token: current.token,
          });
          fail(formatted.code, formatted.message, current.token);
        }
      }
      const token = current?.kind === "http" ? current.token : undefined;
      const code = error instanceof ProtocolError ? error.code : -32603;
      fail(code, errorMessage(error), token);
    },
  );

  server.oninitialized = () => {
    void refresh(false);
  };
  server.setNotificationHandler("notifications/roots/list_changed", () => {
    void refresh(true);
  });

  async function close(): Promise<void> {
    closed = true;
    generation++;
    await changing?.catch(() => {});
    await connecting?.promise.catch(() => {});
    await closeActive();
  }

  return { server, close };
}

/** Run the `agenthaul mcp connect` stdio-to-Streamable-HTTP bridge until stdin EOF or SIGINT/SIGTERM. */
export async function connectMcp(options: ConnectOptions = {}): Promise<void> {
  const bridge = createConnectBridge(options);
  const stdioOptions: McpServerOptions = {
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
    ...(options.handleSignals !== undefined ? { handleSignals: options.handleSignals } : {}),
  };
  try {
    await runStdio(bridge.server, stdioOptions);
  } finally {
    await bridge.close();
  }
}
