import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  ControlPlaneClient,
  HOST_ID_RE,
  resolveHostControlPlane,
  resolveOperatorControlPlane,
} from "./core/control-plane.js";
import { resolveWithHome } from "./core/env.js";
import { isDatabase } from "./core/database.js";
import { openLedger, resolveLedgerPath } from "./core/usage.js";
import { ControlPlaneSyncer } from "./mcp/control-plane-sync.js";

const template = new URL("../assets/cloudflare-control-plane/", import.meta.url);

const SCAFFOLD_FILES = [
  "README.md",
  "wrangler.jsonc",
  "tsconfig.json",
  "package.json",
  "smoke.ts",
  "src/index.ts",
  "src/worker.ts",
  "src/store.ts",
  "src/auth.ts",
  "src/types.ts",
  "src/dashboard-html.ts",
] as const;

function scaffoldControlPlane(destination: string): { dir: string; files: string[] } {
  const dir = resolve(destination);
  // Refuse to overwrite an existing directory and never copy local secrets/state.
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  const files: string[] = [];
  for (const file of SCAFFOLD_FILES) {
    copyFileSync(new URL(file, template), join(dir, file));
    files.push(file);
  }
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n.wrangler/\n.dev.vars*\n.env*\n");
  files.push(".gitignore");
  return { dir, files };
}

export interface DashboardCommandOptions {
  syncUrl?: string;
  syncHost?: string;
  ledger?: string;
  host?: string;
  provider?: string;
  status?: string;
  month?: string;
  all?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}

const USAGE =
  "Usage: agenthaul dashboard init [dir] | sync [--sync-url <url>] [--sync-host <id>] [--ledger <path>] | status [--host <id>] | hosts | usage [--month YYYY-MM|--all] [--host <id>] | hook <list | schedule <wake|reap> <target> <ISO-time> | cancel <id>>";

export async function runDashboardCommand(
  positional: readonly string[],
  options: DashboardCommandOptions = {},
): Promise<unknown> {
  const env = options.env ?? process.env;
  const [action, sub, ...rest] = positional;

  if (action === "init") {
    if (rest.length > 0) throw new Error(USAGE);
    return scaffoldControlPlane(sub ?? "control-plane");
  }

  if (action === "sync") {
    if (sub !== undefined) throw new Error(USAGE);
    const config = resolveHostControlPlane(
      {
        ...(options.syncUrl ? { url: options.syncUrl } : {}),
        ...(options.syncHost ? { host: options.syncHost } : {}),
      },
      env,
    );
    if (!config) {
      throw new Error("Set AGENTHAUL_CONTROL_PLANE_URL (or pass --sync-url) and AGENTHAUL_CONTROL_PLANE_TOKEN.");
    }
    const rawLedger = options.ledger ? resolveWithHome(options.ledger, process.cwd()) : resolveLedgerPath();
    if (!rawLedger) {
      throw new Error("Dashboard sync requires a local ledger. AGENTHAUL_USAGE_LEDGER is disabled.");
    }
    const resolvedLedger = resolve(rawLedger);
    const dbPath = isDatabase(resolvedLedger) ? resolvedLedger : `${resolvedLedger}.db`;
    const db = openLedger(dbPath, isDatabase(resolvedLedger) ? undefined : resolvedLedger);
    const syncer = new ControlPlaneSyncer({
      db,
      config,
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });
    const result = await syncer.syncOnce();
    if (!result.ok) {
      throw new Error(`Dashboard sync failed: ${result.error ?? "unknown error"}`);
    }
    return {
      url: config.url.origin,
      hostId: config.hostId,
      ...result,
    };
  }

  if (action === "status" || action === "hosts" || action === "usage" || action === "hook") {
    const op = resolveOperatorControlPlane(
      options.syncUrl ? { url: options.syncUrl } : undefined,
      env,
    );
    const client = new ControlPlaneClient(op.url, op.token, {
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });

    if (action === "status") {
      if (sub !== undefined) throw new Error(USAGE);
      return client.status({
        ...(options.host ? { host: options.host } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.status ? { status: options.status } : {}),
      });
    }

    if (action === "hosts") {
      if (sub !== undefined) throw new Error(USAGE);
      return client.hosts();
    }

    if (action === "usage") {
      if (sub !== undefined) throw new Error(USAGE);
      return client.usage({
        ...(options.all ? { month: "all" } : options.month ? { month: options.month } : {}),
        ...(options.host ? { host: options.host } : {}),
      });
    }

    // hook subcommands
    if (sub === "list") {
      if (rest.length > 0) throw new Error(USAGE);
      return client.listHooks();
    }
    if (sub === "schedule") {
      const [kind, target, isoTime, extra] = rest;
      if (extra !== undefined || (kind !== "wake" && kind !== "reap") || !target || !isoTime) {
        throw new Error(USAGE);
      }
      if (target !== "all" && !HOST_ID_RE.test(target)) {
        throw new Error(`Invalid target "${target}". Expected a lowercase host/workspace slug or "all" for reap.`);
      }
      if (kind === "wake" && target === "all") {
        throw new Error("Wake hooks must target a specific workspace name.");
      }
      const parsedTime = z.iso.datetime({ offset: true }).safeParse(isoTime);
      if (!parsedTime.success) {
        throw new Error("Specify an ISO timestamp with an explicit time zone (e.g. 2030-01-03T12:00:00Z).");
      }
      return client.scheduleHook({
        kind,
        target,
        dueAt: Date.parse(parsedTime.data),
      });
    }
    if (sub === "cancel") {
      const [id, extra] = rest;
      if (!id || extra !== undefined || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(USAGE);
      return client.cancelHook(id);
    }
    throw new Error(USAGE);
  }

  throw new Error(USAGE);
}
