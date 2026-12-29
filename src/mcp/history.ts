import { dashboardHost, loadDashboard } from "./dashboard.js";
import type { Database } from "../core/database.js";
import { observer } from "../core/telemetry.js";
import {
  activeSessionToUsageRecord,
  openLedger,
  resolveLedgerPath,
  currentUtcMonth,
  parseMonth,
  listActiveSessions,
  readUsageLedger,
  scopedUsageConfig,
  summarizeUsage,
  withUsageConfig,
  type ProviderBudget,
  type UsageConfig,
  type UsageRecord,
} from "../core/usage.js";
import type { McpToolResult } from "./server.js";

/** Read the daemon's effective usage policy, merging persisted `budgets` table rows over `AGENTHAUL_POLICY`. */
function daemonUsageConfig(db: Database, daemon: string): UsageConfig {
  let base: UsageConfig = {};
  if (process.env.AGENTHAUL_POLICY) {
    try {
      const parsed: unknown = JSON.parse(process.env.AGENTHAUL_POLICY);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as UsageConfig;
      }
    } catch {
      // Ignore malformed daemon policy payloads.
    }
  }
  const rows = db.all<{ provider: string; policy: string }>(
    "SELECT provider, policy FROM budgets WHERE daemon=?",
    daemon,
  );
  if (rows.length === 0) return base;
  const budgets: Record<string, ProviderBudget> = { ...base.budgets };
  for (const row of rows) {
    try {
      budgets[row.provider] = JSON.parse(row.policy) as ProviderBudget;
    } catch {
      // Ignore malformed persisted budget rows.
    }
  }
  return { ...base, budgets };
}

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
  if (!scope || ["agenthaul_job", "agenthaul_usage"].includes(tool)) return fn();
  const ledger = resolveLedgerPath();
  if (!ledger) throw new Error("Missing daemon database.");
  const db = openLedger(ledger);
  const daemon = process.env.AGENTHAUL_DAEMON_ID ?? "";
  const policy = daemonUsageConfig(db, daemon);
  const outerMaxConcurrent = scopedUsageConfig()?.maxConcurrent;
  const effectivePolicy: UsageConfig =
    policy.maxConcurrent === undefined && outerMaxConcurrent !== undefined
      ? { ...policy, maxConcurrent: outerMaxConcurrent }
      : policy;
  function admit(provider: string) {
    db.transaction(() => {
      const current = daemonUsageConfig(db, daemon);
      if (current.enforce === false) return;
      const row = db.get<{ policy: string }>(
        "SELECT policy FROM budgets WHERE daemon=? AND provider=?",
        daemon,
        provider,
      );
      const budgetPolicy: UsageConfig = row
        ? { ...current, budgets: { ...current.budgets, [provider]: JSON.parse(row.policy) as ProviderBudget } }
        : current;
      const usage = totals(budgetPolicy, records(ledger, provider)).providers.find((p) => p.provider === provider);
      if (usage?.status === "exceeded") throw new Error(`Monthly budget exhausted for ${provider}.`);
    });
  }
  return withUsageConfig(effectivePolicy, async () => {
    if (process.env.AGENTHAUL_DASHBOARD === "1") {
      const dashboard = await loadDashboard();
      return dashboard.track(dashboardHost, db, scope, id, tool, signal, cancellable, admit, fn);
    }
    return observer.run({ signal, admit, lease() {}, machine() {}, sync() {} }, fn);
  });
}
