import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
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
} from "../core/usage.js";
import { alive } from "./slots.js";

// Pass the host's implementations so workers and the recorder share one async context.
import type { Dashboard, DashboardHost } from "../shared/dashboard/host.js";

export const dashboardHost: DashboardHost = {
  observer,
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
