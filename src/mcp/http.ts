import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { isDatabase } from "../core/database.js";
import { RunStore } from "./store.js";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { records, totals } from "./history.js";
import { phones, startPool } from "./slots.js";
import {
  collapseSessions,
  DEFAULT_PROVIDER_BUDGETS,
  defaultLedgerPath,
  openLedger,
  resolveLedgerPath,
  type UsageConfig,
} from "../core/usage.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
  type NodeIncomingMessageLike,
} from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { log } from "../core/log.js";
import { gateway, worker } from "./gateway.js";
import { trustedConfig } from "./workspace.js";

export interface ServeOptions {
  global?: boolean;
  retentionDays?: number;
  policy?: UsageConfig;
  port: number;
  token: string;
  projects: string[];
  maxPhones: number;
}

type Project = NonNullable<ReturnType<typeof trustedConfig>>;
export function validateToken(token: string) {
  if (!/^[A-Za-z0-9._~+/-]{32,}={0,2}$/.test(token)) {
    throw new Error("Set AGENTHAUL_MCP_TOKEN to a random bearer token of at least 32 characters.");
  }
}

export async function listen(options: ServeOptions) {
  validateToken(options.token);

  const dashboard = readFileSync(new URL("../../assets/dashboard.html", import.meta.url), "utf8");
  const expected = Buffer.from(`Bearer ${options.token}`);
  const routes = new Map<string, Project | undefined>();
  const workers = new Map<string, ReturnType<typeof worker>>();
  const roots = new Set<string>();
  if (options.global) {
    if (options.projects.length) throw new Error("Choose either --global or --project.");
    routes.set("/mcp", undefined);
  } else {
    for (const entry of options.projects.length ? options.projects : [undefined]) {
      const match = entry?.match(/^([a-zA-Z0-9_-]+)=(.+)$/);
      if (entry !== undefined && !match) throw new Error("Expected --project name=path.");
      const path = match ? `/mcp/${match[1]}` : "/mcp";
      const selected = trustedConfig(match?.[2] ?? process.cwd());
      if (!selected)
        throw new Error(`No trusted config for ${path}. Review the checkout and run agenthaul mcp trust there.`);
      if (routes.has(path) || roots.has(selected.root)) throw new Error("Every project needs a unique name and checkout.");
      roots.add(selected.root);
      routes.set(path, selected);
    }
  }
  const scope = createHash("sha256")
    .update(JSON.stringify([...routes.values()].map((p) => p?.key).sort()))
    .digest("hex");
  const dir = join(homedir(), ".agenthaul", "runs", scope);
  const days = options.retentionDays ?? 30;
  if (![days, options.maxPhones].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid daemon limits.");
  const policy = options.policy ?? {};
  const source = resolve(resolveLedgerPath() ?? defaultLedgerPath());
  const ledger = isDatabase(source) ? source : source + ".db";
  const db = openLedger(ledger, isDatabase(source) ? undefined : source);
  const store = new RunStore(db, scope);
  store.migrate(dir);
  store.prune(days);
  const slots = startPool(db, scope, policy.budgets ?? {});
  function connect(project: Project) {
    let child = workers.get(project.root);
    if (child && child.file !== project.file) throw new Error("Config changed. Restart the server.");
    if (!child) {
      child = worker(project, options.maxPhones, {
        AGENTHAUL_RUN_SCOPE: scope,
        AGENTHAUL_PROJECT: project.key,
        AGENTHAUL_DAEMON_ID: slots,
        AGENTHAUL_USAGE_LEDGER: ledger,
        AGENTHAUL_POLICY: JSON.stringify(policy),
      });
      workers.set(project.root, child);
    }
    return child.connect();
  }

  function exchange(project: Project) {
    return toNodeHandler(
      createMcpHandler(() =>
        gateway(
          () => connect(project),
          false,
          async (name, args) => {
            const job = name === "agenthaul_job";
            if (!job && !["agenthaul_phone_act", "agenthaul_phone_maestro", "agenthaul_phone_session"].includes(name))
              return;
            if (args.action === "list" && name === "agenthaul_phone_session") {
              const owned = phones(db, slots).filter((p) => trustedConfig(p.root)?.key === project.key);
              const ids = owned.flatMap((p) => (p.id ? [p.id] : []));
              return {
                content: [{ type: "text", text: JSON.stringify({ ok: true, ids, booting: owned.length - ids.length }) }],
              };
            }
            if (args.action === "list" && job) {
              await connect(project);
              const peers = [...workers.keys()].map((root) => trustedConfig(root)).filter((p) => p?.key === project.key);
              const results = await Promise.all(
                peers.map(async (peer) => {
                  if (!peer) return {};
                  const client = await connect(peer);
                  const result = await client.callTool({ name, arguments: args });
                  const block = result.content[0];
                  return !result.isError && block?.type === "text" ? JSON.parse(block.text) : {};
                }),
              );
              const summary = { jobs: results.flatMap((r) => r.jobs ?? []) };
              return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...summary }) }] };
            }
            if (typeof args.id !== "string") return;
            const root = job ? store.owner(args.id) : phones(db, slots).find((p) => p.id === args.id)?.root;
            const target = root && workers.has(root) ? trustedConfig(root) : undefined;
            if (target?.key === project.key) return connect(target);
            return;
          },
        ),
      ),
    );
  }

  function status(filters: URLSearchParams) {
    const data = collapseSessions(records(ledger, undefined, Date.now() - 31 * 86400000));
    const plans = { ...DEFAULT_PROVIDER_BUDGETS };
    for (const [name, budget] of Object.entries(policy.budgets ?? {})) {
      plans[name] = { ...plans[name], ...budget };
    }
    return {
      runs: store.list(filters),
      phones: phones(db, slots),
      maxPhones: options.maxPhones,
      projects: [...new Set([...roots, ...workers.keys()])],
      usage: totals(policy, data),
      plans,
      daily: store.daily(data),
      sessions: data.map(({ provider, startedAt, units }) => ({ provider, startedAt, units })),
    };
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const json = (value: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (path === "/api/status" && req.method === "GET") return json(status(url.searchParams));
    if (path === "/api/events" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
      let previous = "";
      const emit = () => {
        if (res.writableNeedDrain) return;
        try {
          const snapshot = JSON.stringify(status(url.searchParams));
          if (snapshot !== previous) res.write(`data: ${snapshot}\n\n`);
          else res.write(": keepalive\n\n");
          previous = snapshot;
        } catch {
          res.end();
        }
      };
      const timer = setInterval(emit, 2000);
      res.on("close", () => clearInterval(timer));
      emit();
      return;
    }
    if (path === "/api/search" && req.method === "GET") {
      const query = url.searchParams.get("q")?.trim().toLowerCase();
      if (!query || query.length > 512) return res.writeHead(400).end();
      return json(store.search(query));
    }
    const logId = path.match(/^\/api\/logs\/(job-[a-f0-9-]+)$/)?.[1];
    if (logId && req.method === "GET") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");

      const start = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(start) || start < 0) return res.writeHead(400).end();
      Readable.from(store.logs(logId, start))
        .on("error", () => res.end())
        .pipe(res);
      return;
    }
    const header = req.headers["x-agenthaul-workspace"];
    if (header !== undefined && (typeof header !== "string" || !isAbsolute(header))) return res.writeHead(400).end();
    if (path === "/api/action" && req.method === "POST") {
      const target = header && (roots.has(header) || workers.has(header)) && trustedConfig(header);
      if (!target || (!options.global && ![...routes.values()].some((p) => p?.key === target.key)))
        return res.writeHead(403).end();
      const action = url.searchParams.get("action");
      const id = url.searchParams.get("id");
      const call =
        action === "inventory" || action === "reap"
          ? { name: "agenthaul_reap", arguments: { dryRun: action === "inventory" } }
          : action === "down" && phones(db, slots).some((p) => p.root === header && p.id === id)
            ? { name: "agenthaul_phone_session", arguments: { action, id } }
            : action === "cancel" && id && store.owner(id, true) === header
              ? { name: "agenthaul_job", arguments: { action, id } }
              : undefined;
      if (!call) return res.writeHead(400).end();
      const result = await (await connect(target)).callTool(call);
      const block = result.content[0];
      if (block?.type !== "text") return res.writeHead(502).end();
      return json(JSON.parse(block.text));
    }
    if (!routes.has(path) || url.search) return res.writeHead(404).end();
    const base = routes.get(path);
    const root = header ?? base?.root;
    const project = root && trustedConfig(root);
    if (!project || project.root !== root || (base && project.key !== base.key)) return res.writeHead(403).end();
    return exchange(project)(req as NodeIncomingMessageLike, res);
  }

  const hostAllowed = localhostHostValidation();
  const originAllowed = localhostOriginValidation();
  let closing = false;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!hostAllowed(req, res) || !originAllowed(req, res)) return;
    if (closing) return void res.writeHead(503).end();
    if (req.url === "/" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      return void res.end(dashboard);
    }
    const actual = Buffer.from(req.headers.authorization ?? "");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return void res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    }
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  try {
    server.listen(options.port, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    db.run("DELETE FROM daemons WHERE id=?", slots);
    throw error;
  }
  const prune = setInterval(() => store.prune(days), 3600000);
  prune.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP address");
  return {
    urls: [...routes.keys()].map((path) => `http://127.0.0.1:${address.port}${path}`),
    async close() {
      closing = true;
      clearInterval(prune);
      server.close();
      server.closeAllConnections();
      await Promise.all([...workers.values()].map((project) => project.close()));
      db.run("DELETE FROM daemons WHERE id=?", slots);
    },
  };
}

export async function serve(options: ServeOptions): Promise<void> {
  const daemon = await listen(options);
  for (const url of daemon.urls) log(`Agenthaul MCP listening at ${url}`);
  await new Promise<void>((done) => {
    const stop = () => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      done();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
  await daemon.close();
}
