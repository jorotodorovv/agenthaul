import { dashboardHost, loadDashboard } from "./dashboard.js";
import { observer } from "../core/telemetry.js";
import {
  estimateUnits,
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
    const startedMs = Date.parse(active.startedAt);
    const expiresMs = active.expiresAt ? Date.parse(active.expiresAt) : Number.NaN;
    const cappedMs = Number.isFinite(expiresMs) ? Math.min(nowMs, expiresMs) : nowMs;
    const endedMs = Number.isFinite(startedMs) ? Math.max(startedMs, cappedMs) : cappedMs;
    if (since !== undefined && endedMs < since) continue;
    const durationMs = Number.isFinite(startedMs) ? Math.max(0, endedMs - startedMs) : 0;
    data.push({
      ...active,
      durationMs,
      endedAt: new Date(endedMs).toISOString(),
      outcome: "closed",
      units: estimateUnits(active.provider, active.purpose, durationMs),
    });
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
  if (!scope || ["agenthaul_job", "agenthaul_usage"].includes(tool)) return fn();
  const ledger = resolveLedgerPath();
  if (!ledger) throw new Error("Missing daemon database.");
  const db = openLedger(ledger);
  const daemon = process.env.AGENTHAUL_DAEMON_ID ?? "";
  function admit(provider: string) {
    db.transaction(() => {
      const row = db.get<{ policy: string }>(
        "SELECT policy FROM budgets WHERE daemon=? AND provider=?",
        daemon,
        provider,
      );
      const policy: UsageConfig = row ? { budgets: { [provider]: JSON.parse(row.policy) } } : {};
      const usage = totals(policy, records(ledger, provider)).providers.find((p) => p.provider === provider);
      if (usage?.status === "exceeded") throw new Error(`Monthly budget exhausted for ${provider}.`);
    });
  }
  if (process.env.AGENTHAUL_DASHBOARD === "1") {
    const dashboard = await loadDashboard();
    return dashboard.track(dashboardHost, db, scope, id, tool, signal, cancellable, admit, fn);
  }
  return observer.run({ signal, admit, lease() {}, machine() {}, sync() {} }, fn);
}
