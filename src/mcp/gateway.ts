import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { isToolInProfile, MCP_TOOLSET_ENV, type McpToolsetProfile } from "./output.js";
import { type McpToolResult, packageVersion, registerSkills, runStdio } from "./server.js";
import { registerUiResources } from "./progress-card.js";
import { trustedConfig } from "./workspace.js";

const info = { name: "agenthaul", version: packageVersion() };
type Project = NonNullable<ReturnType<typeof trustedConfig>>;

/** One child per checkout owns its cwd, module cache, job history and open phones. */
export function worker(project: Project, maxPhones?: number, extra: Record<string,string> = {}) {
  const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../cli.ts" : "../cli.js", import.meta.url));
  const args = [cli, "--config", project.file, "mcp"];
  if (maxPhones !== undefined) args.push("--max-phones", String(maxPhones));
  const env = Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined &&
      entry[0] !== "AGENTHAUL_MCP_TOKEN" &&
      entry[0] !== "AGENTHAUL_CONTROL_PLANE_OPERATOR_TOKEN",
  ));
  let client: Client | undefined;
  let ready: Promise<Client> | undefined;
  function start() {
    const current = trustedConfig(project.root);
    if (!current || current.file !== project.file || current.hash !== project.hash) {
      throw new ProtocolError(-32602, "Project trust or config changed.");
    }
    const next = new Client(info);
    client = next;
    next.onclose = () => { ready = undefined; };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      env: { ...env, ...extra, AGENTHAUL_TRUSTED_CONFIG_HASH: project.hash },
      cwd: project.root,
      maxBufferSize: 128 * 1024 * 1024,
    });
    return next.connect(transport).then(() => next);
  }
  return {
    file: project.file,
    hash: project.hash,
    connect: () => ready ??= start(),
    close: () => {
      const current = client;
      client = undefined;
      ready = undefined;
      return current?.close();
    },
  };
}

/** Both transports use the SDK for negotiation, dispatch, cancellation and progress routing. */
export function gateway(
  current: (call: boolean) => Promise<Client | undefined>,
  dynamic = false,
  dispatch?: (name: string, args: Record<string, unknown>) => Promise<Client | McpToolResult | undefined>,
  onError?: (error: unknown) => Promise<never> | never,
  toolset?: McpToolsetProfile,
) {
  const mcp = new McpServer(info, { capabilities: { tools: { listChanged: dynamic } } });
  registerSkills(mcp);
  registerUiResources(mcp);
  const { server } = mcp;
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (onError) return await onError(error);
      throw error;
    }
  };
  server.setRequestHandler("tools/list", () =>
    wrap(async () => {
      const client = await current(false);
      if (!client?.getServerCapabilities()?.tools) return { tools: [] };
      const listed = await client.listTools();
      if (!toolset || toolset === "full") return listed;
      return { ...listed, tools: listed.tools.filter((tool) => isToolInProfile(tool.name, toolset)) };
    }),
  );
  server.setRequestHandler("tools/call", ({ params }, { mcpReq }) =>
    wrap(async () => {
      if (toolset && !isToolInProfile(params.name, toolset)) {
        throw new ProtocolError(-32602, `Unknown tool: ${params.name}`);
      }
      const selected = await dispatch?.(params.name, params.arguments ?? {});
      if (selected && !(selected instanceof Client)) return selected;
      const client = selected ?? await current(true);
      if (!client) throw new ProtocolError(-32602, "No single trusted Agenthaul project.");
      const progressToken = params["_meta"]?.progressToken;
      return client.callTool({ name: params.name, arguments: params.arguments ?? {} }, {
        signal: mcpReq.signal,
        timeout: 2 * 60 * 60 * 1000,
        ...(progressToken !== undefined && {
          onprogress: progress => {
            void mcpReq.notify({ method: "notifications/progress", params: { ...progress, progressToken } }).catch(() => {});
          },
        }),
      });
    }),
  );
  return server;
}

export async function serveWorkspace(options: { toolset?: McpToolsetProfile } = {}) {
  let active: ReturnType<typeof worker> | undefined;
  let changing: Promise<void> | undefined;
  const server = gateway(async call => {
    if (changing && call && active) throw new ProtocolError(-32602, "Workspace is changing.");
    for (let pending = changing; pending; pending = changing) await pending;
    return active?.connect();
  }, true);

  async function select() {
    if (!server.getClientCapabilities()?.roots) return trustedConfig(process.cwd());
    const { roots } = await server.listRoots({}, { timeout: 5000 });
    if (roots.length === 1 && roots[0]) return trustedConfig(fileURLToPath(roots[0].uri));
    return undefined;
  }

  function refresh(notify: boolean) {
    const change = (async () => {
      await changing;
      const selected = await select().catch(() => undefined);
      if (selected?.file === active?.file && selected?.hash === active?.hash) return;
      await active?.close();
      const extra = options.toolset ? { [MCP_TOOLSET_ENV]: options.toolset } : {};
      active = selected && worker(selected, undefined, extra);
      if (notify) await server.sendToolListChanged();
    })().catch(() => { active = undefined; }).finally(() => {
      if (changing === change) changing = undefined;
    });
    changing = change;
  }

  server.oninitialized = () => refresh(false);
  server.setNotificationHandler("notifications/roots/list_changed", () => refresh(true));
  try {
    await runStdio(server);
  } finally {
    await changing;
    await active?.close();
  }
}
