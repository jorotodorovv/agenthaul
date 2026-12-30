import { dashboardHost, loadDashboard } from "./dashboard.js";
import { observer } from "../core/telemetry.js";
import {
  activeSessionToUsageRecord,
  openLedger,
  resolveLedgerPath,
  currentUtcMonth,
  parseMonth,
  listActiveSessions,
  readUsageLedger,
  summarizeUsage,
  type UsageConfig,
  type UsageRecord,
} from "../core/usage.js";
import type { McpToolResult } from "./server.js";

export function records(ledger?: string, provider?: string, since?: number) {
  const data: UsageRecord[] =
    provider && ledger
      ? openLedger(ledger)
          .all<{ record: string }>(
            "SELECT record FROM usage WHERE provider=? AND ended>=?",
            provider,
            parseMonth(currentUtcMonth()).startMs / 1000,
          )
          .map((r) => JSON.parse(r.record))
      : ledger && since
        ? openLedger(ledger)
            .all<{ record: string }>("SELECT record FROM usage WHERE ended>=?", since / 1000)
            .map((r) => JSON.parse(r.record))
        : readUsageLedger(ledger).records;
  const nowMs = Date.now();
  for (const active of listActiveSessions(ledger)) {
    if (provider && active.provider !== provider) continue;
    const record = activeSessionToUsageRecord(active, nowMs);
    if (since !== undefined && Date.parse(record.endedAt) < since) continue;
    data.push(record);
  }
  return data;
}

export function totals(config: UsageConfig, data: UsageRecord[] = records()) {
  return summarizeUsage({ config, records: data });
}

export async function track(
  id: string,
  tool: string,
  signal: AbortSignal,
  cancellable: boolean,
  fn: () => Promise<McpToolResult>,
) {
  const scope = process.env.AGENTHAUL_RUN_SCOPE;
  if (!scope || ["agenthaul_checkout", "agenthaul_job", "agenthaul_usage"].includes(tool)) return fn();
  const ledger = resolveLedgerPath();
  if (!ledger) throw new Error("Missing daemon database.");
  const db = openLedger(ledger);
  // Keep the dashboard observer contract. Admission now happens at acquisition
  // under the same reservation policy used by CLI and stdio tools.
  function admit() {}
  if (process.env.AGENTHAUL_DASHBOARD === "1") {
    const dashboard = await loadDashboard();
    return dashboard.track(dashboardHost, db, scope, id, tool, signal, cancellable, admit, fn);
  }
  return observer.run({ signal, admit, lease() {}, machine() {}, sync() {} }, fn);
}
