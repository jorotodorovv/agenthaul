import { loadConfigFile, type AgenthaulConfig } from "../config.js";
import {
  CONTROL_PLANE_HOST_ENV,
  CONTROL_PLANE_TOKEN_ENV,
  CONTROL_PLANE_URL_ENV,
  resolveHostControlPlane,
} from "../core/control-plane.js";
import { isDatabase } from "../core/database.js";
import { isPersistent, type MachineSpec, type PersistentSpec } from "../core/machine.js";
import { reapSpecs, specsFromConfig, startPeriodicReap, type ReapResult } from "../core/reaper.js";
import { discoverKnownProviders, isReapDiscoveryEnabled } from "../providers/discover.js";
import { ControlPlaneSyncer } from "./control-plane-sync.js";
import { dashboardHost, loadDashboard } from "./dashboard.js";
import { isAbsolute, resolve } from "node:path";
import { records, totals } from "./history.js";
import { listPooledPhones, projectIsolationKey, removePooledPhone } from "../phone/index.js";
import { phones, startPool } from "./slots.js";
import {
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
import { PROGRESS_STATE_TOOL_NAME } from "./progress-card.js";
import type { McpToolResult } from "./tools.js";
import { trustedConfig } from "./workspace.js";

const DEFAULT_REAP_INTERVAL_MS = 10 * 60_000;

function resolveReapIntervalMs(explicit?: number): number {
  if (explicit !== undefined) return explicit;
  const raw = process.env.AGENTHAUL_REAP_INTERVAL_MS?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_REAP_INTERVAL_MS;
}

export interface ServeOptions {
  global?: boolean;
  dashboard?: boolean;
  retentionDays?: number;
  policy?: UsageConfig;
  reapIntervalMs?: number;
  syncUrl?: string;
  syncHost?: string;
  syncIntervalMs?: number;
  port: number;
  token: string;
  projects: string[];
  maxPhones: number;
}

const PHONE_TOOLS = new Set([
  "agenthaul_phone_act",
  "agenthaul_phone_maestro",
  "agenthaul_phone_session",
  "agenthaul_phone_verify",
  "agenthaul_phone_snapshot",
]);

type Project = NonNullable<ReturnType<typeof trustedConfig>>;
export function validateToken(token: string) {
  if (!/^[A-Za-z0-9._~+/-]{32,}={0,2}$/.test(token)) {
    throw new Error("Set AGENTHAUL_MCP_TOKEN to a random bearer token of at least 32 characters.");
  }
}

export function daemonLedger() {
  const path = resolveLedgerPath();
  if (!path) throw new Error("HTTP MCP requires usage recording. AGENTHAUL_USAGE_LEDGER is disabled.");
  return resolve(path);
}

export async function listen(options: ServeOptions) {
  validateToken(options.token);

  const source = daemonLedger();
  const controlPlane = resolveHostControlPlane({
    ...(options.syncUrl !== undefined ? { url: options.syncUrl } : {}),
    ...(options.syncHost !== undefined ? { host: options.syncHost } : {}),
  });
  const addon = options.dashboard ? await loadDashboard() : undefined;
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
  const days = options.retentionDays ?? 30;
  if (![days, options.maxPhones].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid daemon limits.");
  const policy = options.policy ?? {};
  const ledger = isDatabase(source) ? source : source + ".db";
  const db = openLedger(ledger, isDatabase(source) ? undefined : source);
  const slots = startPool(db, scope);
  async function connect(project: Project): Promise<Awaited<ReturnType<ReturnType<typeof worker>["connect"]>>> {
    const existing = workers.get(project.root);
    if (existing && (existing.file !== project.file || existing.hash !== project.hash)) {
      workers.delete(project.root);
      configCache.delete(existing.file);
      await existing.close();
    }
    let child = workers.get(project.root);
    if (child && (child.file !== project.file || child.hash !== project.hash)) {
      return connect(project);
    }
    if (!child) {
      child = worker(project, options.maxPhones, {
        AGENTHAUL_DASHBOARD: addon ? "1" : "0",
        AGENTHAUL_RUN_SCOPE: scope,
        AGENTHAUL_PROJECT: project.key,
        AGENTHAUL_INVENTORY_ROOT: project.root,
        AGENTHAUL_DAEMON_ID: slots,
        AGENTHAUL_USAGE_LEDGER: ledger,
        AGENTHAUL_POLICY: JSON.stringify(policy),
        ...(controlPlane
          ? {
              [CONTROL_PLANE_URL_ENV]: controlPlane.url.origin,
              [CONTROL_PLANE_HOST_ENV]: controlPlane.hostId,
              [CONTROL_PLANE_TOKEN_ENV]: controlPlane.token,
            }
          : {}),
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
            if (name === PROGRESS_STATE_TOOL_NAME) {
              const targetId =
                typeof args.jobId === "string"
                  ? args.jobId
                  : typeof args.runId === "string"
                    ? args.runId
                    : undefined;
              if (!targetId) return;
              const ownerRoot = db.get<{ root: string }>(
                "SELECT root FROM job_owners WHERE daemon=? AND id=?",
                slots,
                targetId,
              )?.root;
              if (ownerRoot) {
                const owner = workers.has(ownerRoot) ? trustedConfig(ownerRoot) : undefined;
                if (owner?.key === project.key) return connect(owner);
                if (trustedConfig(ownerRoot)?.key !== project.key) {
                  return {
                    content: [{ type: "text", text: JSON.stringify({ ok: false, error: "No matching run found." }) }],
                  };
                }
              }
              const defaultClient = await connect(project);
              const defaultResult = (await defaultClient.callTool({ name, arguments: args })) as McpToolResult;
              const parseOk = (res: McpToolResult | undefined): boolean => {
                if (!res || res.isError) return false;
                const block = res.content[0];
                if (block?.type !== "text") return false;
                try {
                  return (JSON.parse(block.text) as { ok?: boolean }).ok === true;
                } catch {
                  return false;
                }
              };
              if (parseOk(defaultResult)) return defaultResult;

              const peers = [...workers.keys()]
                .map((root) => trustedConfig(root))
                .filter((peer): peer is Project => Boolean(peer && peer.key === project.key && peer.root !== project.root));
              if (!peers.length) return defaultResult;

              const peerResults = await Promise.all(
                peers.map(async (peer) => {
                  try {
                    const client = await connect(peer);
                    return (await client.callTool({ name, arguments: args })) as McpToolResult;
                  } catch {
                    return undefined;
                  }
                }),
              );
              return peerResults.find(parseOk) ?? defaultResult;
            }
            const job = name === "agenthaul_job";
            if (!job && !PHONE_TOOLS.has(name))
              return;
            if (args.action === "list" && name === "agenthaul_phone_session") {
              const owned = phones(db, slots).filter((p) => trustedConfig(p.root)?.key === project.key);
              const ids = owned.flatMap((p) => (p.id ? [p.id] : []));
              const pooled = listPooledPhones({ projectKey: projectIsolationKey(project.root) }, { ledgerPath: ledger }).map((p) => ({
                id: p.machineId,
                scope: p.scope,
                status: p.status,
                reuseCount: p.reuseCount,
                maxReuses: p.maxReuses,
                expiresAt: p.expiresAt,
              }));
              return {
                content: [{ type: "text", text: JSON.stringify({ ok: true, ids, booting: owned.length - ids.length, pooled }) }],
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
            const targetId =
              typeof args.id === "string"
                ? args.id
                : !job && typeof args.phoneId === "string"
                  ? args.phoneId
                  : undefined;
            if (!targetId) return;
            const root = job
              ? db.get<{ root: string }>("SELECT root FROM job_owners WHERE daemon=? AND id=?", slots, targetId)?.root
              : phones(db, slots).find((p) => p.id === targetId)?.root;
            const target = root && workers.has(root) ? trustedConfig(root) : undefined;
            if (target?.key === project.key) return connect(target);
            if (!job && root && trustedConfig(root)?.key !== project.key) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error:
                        name === "agenthaul_phone_verify"
                          ? `Phone ${targetId} belongs to a different project and cannot be reused here.`
                          : `Phone ${targetId} belongs to a different project and cannot be accessed here.`,
                    }),
                  },
                ],
              };
            }
            return;
          },
        ),
      ),
    );
  }

  const dashboard = addon?.start({
    host: dashboardHost, db, scope, ledger, policy, maxPhones: options.maxPhones, days, records, totals,
    phones: () => phones(db, slots),
    projects: () => [...new Set([...roots, ...workers.keys()])],
    connect(header) {
      const target = (roots.has(header) || workers.has(header)) && trustedConfig(header);
      if (!target || (!options.global && ![...routes.values()].some((p) => p?.key === target.key))) return;
      return () => connect(target);
    },
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const header = req.headers["x-agenthaul-workspace"];
    if (header !== undefined && (typeof header !== "string" || !isAbsolute(header))) return res.writeHead(400).end();
    if (dashboard && path.startsWith("/api/")) return dashboard.handle(req, res, url, header);
    if (!routes.has(path) || url.search) return res.writeHead(404).end();
    const base = routes.get(path);
    const root = header ?? base?.root;
    const project = root && trustedConfig(root);
    if (!project || project.root !== root || (base && project.key !== base.key)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Workspace checkout is not trusted or its agenthaul config changed. Review the config and run `agenthaul mcp trust`.",
        }),
      );
      return;
    }
    return exchange(project)(req as NodeIncomingMessageLike, res);
  }

  const hostAllowed = localhostHostValidation();
  const originAllowed = localhostOriginValidation();
  let closing = false;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!hostAllowed(req, res) || !originAllowed(req, res)) return;
    if (closing) return void res.writeHead(503).end();
    if (dashboard && req.url === "/" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      return void res.end(dashboard.html);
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
  const configCache = new Map<string, AgenthaulConfig>();
  async function sweepDaemon(): Promise<ReapResult> {
    if (closing) {
      return { machines: [], deleted: [], staleSessions: [], prunedSessions: [], unsupported: [], errors: [], dryRun: false };
    }
    const specs: MachineSpec[] = [];
    const protect: PersistentSpec[] = [];
    const projectRoots = [...new Set([...roots, ...workers.keys()])];
    for (const root of projectRoots) {
      const project = trustedConfig(root);
      if (!project) continue;
      let loaded = configCache.get(project.file);
      if (!loaded) {
        try {
          loaded = await loadConfigFile(project.file, project.root, { silent: true });
          configCache.set(project.file, loaded);
        } catch {
          continue;
        }
      }
      const projectSpecs = specsFromConfig(loaded);
      specs.push(...projectSpecs);
      for (const s of projectSpecs) {
        if (isPersistent(s)) protect.push(s);
      }
      if (loaded.workspace) protect.push(loaded.workspace.machine);
    }
    const existingNames = new Set(specs.map((spec) => spec.provider.name));
    const extraProviders = isReapDiscoveryEnabled()
      ? await discoverKnownProviders({ existingNames, ledgerPath: ledger })
      : [];
    if (specs.length === 0 && extraProviders.length === 0) {
      return { machines: [], deleted: [], staleSessions: [], prunedSessions: [], unsupported: [], errors: [], dryRun: false };
    }
    const result = await reapSpecs(specs, {
      dryRun: false,
      all: false,
      ...(protect.length ? { protect } : {}),
      ...(extraProviders.length ? { extraProviders } : {}),
      ledgerPath: ledger,
    });
    for (const m of result.deleted) removePooledPhone(m.id, { ledgerPath: ledger });
    for (const s of result.prunedSessions) removePooledPhone(s.machineId, { ledgerPath: ledger });
    return result;
  }

  try {
    server.listen(options.port, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    dashboard?.close();
    db.run("DELETE FROM daemons WHERE id=?", slots);
    throw error;
  }
  const reaper = startPeriodicReap(sweepDaemon, resolveReapIntervalMs(options.reapIntervalMs));
  const syncer = controlPlane
    ? new ControlPlaneSyncer({
        db,
        config: controlPlane,
        scope,
        projects: () => [...new Set([...roots, ...workers.keys()])],
        maxPhones: options.maxPhones,
        ...(options.syncIntervalMs !== undefined ? { intervalMs: options.syncIntervalMs } : {}),
        onReapHook: async () => {
          await sweepDaemon();
        },
      })
    : undefined;
  syncer?.start();
  const address = server.address();
  if (!address || typeof address === "string") {
    reaper.stop();
    await syncer?.close();
    throw new Error("Missing HTTP address");
  }
  return {
    urls: [...routes.keys()].map((path) => `http://127.0.0.1:${address.port}${path}`),
    async close() {
      reaper.stop();
      closing = true;
      await syncer?.close();
      dashboard?.close();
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
