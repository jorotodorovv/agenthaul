import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler, type NodeIncomingMessageLike } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { log } from "../core/log.js";
import { gateway, worker } from "./gateway.js";
import { trustedConfig } from "./workspace.js";

export interface ServeOptions {
  port: number;
  token: string;
  projects: string[];
  maxPhones: number;
}

/** Streamable HTTP on loopback. Only operator-selected checkout paths ever reach the config loader. */
export async function listen(options: ServeOptions) {
  if (!/^[A-Za-z0-9._~+/-]{32,}={0,2}$/.test(options.token)) {
    throw new Error("Set AGENTHAUL_MCP_TOKEN to a random bearer token of at least 32 characters.");
  }
  const expected = Buffer.from(`Bearer ${options.token}`);
  const routes = new Map<string, ReturnType<typeof toNodeHandler>>();
  const workers: ReturnType<typeof worker>[] = [];
  const roots = new Set<string>();
  for (const entry of options.projects.length ? options.projects : [undefined]) {
    const match = entry?.match(/^([a-zA-Z0-9_-]+)=(.+)$/);
    if (entry !== undefined && !match) throw new Error("Expected --project name=path.");
    const path = match ? `/mcp/${match[1]}` : "/mcp";
    const selected = trustedConfig(match?.[2] ?? process.cwd());
    if (!selected) throw new Error(`No trusted config for ${path}. Review the checkout and run agenthaul mcp trust there.`);
    if (routes.has(path) || roots.has(selected.root)) throw new Error("Every project needs a unique name and checkout.");
    roots.add(selected.root);
    const project = worker(selected, options.maxPhones);
    workers.push(project);
    // Each exchange gets its own protocol state. Only the project worker persists.
    routes.set(path, toNodeHandler(createMcpHandler(() => gateway(project.connect))));
  }

  const hostAllowed = localhostHostValidation();
  const originAllowed = localhostOriginValidation();
  let closing = false;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!hostAllowed(req, res) || !originAllowed(req, res)) return;
    if (closing) return void res.writeHead(503).end();
    const actual = Buffer.from(req.headers.authorization ?? "");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return void res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    }
    const route = routes.get(req.url ?? "");
    if (!route) return void res.writeHead(404).end();
    void route(req as NodeIncomingMessageLike, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.listen(options.port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP address");
  return {
    urls: [...routes.keys()].map(path => `http://127.0.0.1:${address.port}${path}`),
    async close() {
      closing = true;
      server.close();
      server.closeAllConnections();
      await Promise.all(workers.map(project => project.close()));
    },
  };
}

export async function serve(options: ServeOptions): Promise<void> {
  const daemon = await listen(options);
  for (const url of daemon.urls) log(`Agenthaul MCP listening at ${url}`);
  await new Promise<void>(resolve => {
    const stop = () => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      resolve();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
  await daemon.close();
}
