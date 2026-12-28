import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Client } from "@modelcontextprotocol/client";
import type { Database } from "../core/database.js";
import { envFiles, parseEnvFile } from "../core/env.js";
import { git } from "../core/proc.js";
import { scanContent } from "../core/secrets.js";
import { observer } from "../core/telemetry.js";
import {
  collapseSessions,
  currentUtcMonth,
  DEFAULT_PROVIDER_BUDGETS,
  listActiveSessions,
  parseMonth,
  summarizeUsage,
  type UsageConfig,
} from "../core/usage.js";
import type { records, totals } from "./history.js";
import type { McpToolResult } from "./server.js";
import { alive, type phones } from "./slots.js";

// Pass the host's implementations so workers and the recorder share one async context.
const helpers = {
  envFiles,
  parseEnvFile,
  git,
  scanContent,
  collapseSessions,
  currentUtcMonth,
  DEFAULT_PROVIDER_BUDGETS,
  listActiveSessions,
  parseMonth,
  summarizeUsage,
  alive,
};
export type DashboardHost = typeof helpers & { observer: typeof observer };
export const dashboardHost: DashboardHost = { ...helpers, observer };

export interface Dashboard {
  start(context: {
    host: DashboardHost;
    db: Database;
    scope: string;
    ledger: string;
    policy: UsageConfig;
    maxPhones: number;
    days: number;
    records: typeof records;
    totals: typeof totals;
    phones: () => ReturnType<typeof phones>;
    projects: () => string[];
    connect: (root: string) => (() => Promise<Client>) | undefined;
  }): {
    html: string;
    handle(req: IncomingMessage, res: ServerResponse, url: URL, root?: string): Promise<unknown>;
    close(): void;
  };
  track(host: DashboardHost, db: Database, scope: string, id: string, tool: string, signal: AbortSignal,
    cancellable: boolean, admit: (provider: string) => void, fn: () => Promise<McpToolResult>): Promise<McpToolResult>;
}

let loaded: Promise<Dashboard> | undefined;
export function loadDashboard(): Promise<Dashboard> {
  if (loaded) return loaded;
  // Resolve beside the CLI, never from the workspace supplied by a client.
  let url: URL;
  if (import.meta.url.endsWith(".ts")) url = new URL("../../dashboard/src/index.ts", import.meta.url);
  else {
    try {
      url = pathToFileURL(createRequire(import.meta.url).resolve("@agenthaul/dashboard"));
    } catch {
      throw new Error("Install @agenthaul/dashboard alongside agenthaul to use --dashboard.");
    }
  }
  return loaded = import(url.href);
}
