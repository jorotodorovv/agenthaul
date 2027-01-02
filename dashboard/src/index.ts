import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { RunStore } from "./store.js";
import type { Dashboard } from "../../src/shared/dashboard/host.js";
import type { StatusSnapshot, UsageResponse } from "../../src/shared/dashboard/views.js";

export { track } from "./history.js";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const start: Dashboard["start"] = ({
  host, db, scope, ledger, policy, maxPhones, days, records, phones, projects, connect,
}) => {
  const { collapseSessions, currentUtcMonth, DEFAULT_PROVIDER_BUDGETS, listActiveSessions } = host;
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  const store = new RunStore(db, scope, host);
  store.migrate(join(homedir(), ".agenthaul", "runs", scope));
  store.prune(days);
  const prune = setInterval(() => store.prune(days), 3600000);
  prune.unref();

  function mergedPlans() {
    const plans = { ...DEFAULT_PROVIDER_BUDGETS };
    for (const [name, budget] of Object.entries(policy.budgets ?? {})) {
      plans[name] = { ...plans[name], ...budget };
    }
    return plans;
  }

  function usageSnapshot(monthParam: string): UsageResponse {
    const month = monthParam === "all" || MONTH_RE.test(monthParam) ? monthParam : currentUtcMonth();
    const raw = month === currentUtcMonth()
      ? records(ledger, undefined, Date.now() - 32 * 86400000)
      : records(ledger);
    const collapsed = collapseSessions(raw);
    const activeList = listActiveSessions(ledger);
    const report = store.usageReport(month, policy, collapsed, activeList);
    return {
      month,
      usage: report.usage,
      usageBreakdown: report.usageBreakdown,
      activeSessions: report.activeSessions,
      availableMonths: store.availableMonths(),
      plans: mergedPlans(),
      policyBudgets: Object.keys(policy.budgets ?? {}),
    };
  }

  function status(filters: URLSearchParams): StatusSnapshot {
    const data = collapseSessions(records(ledger, undefined, Date.now() - 32 * 86400000));
    const activeList = listActiveSessions(ledger);
    const month = currentUtcMonth();
    const report = store.usageReport(month, policy, data, activeList);
    const plans = mergedPlans();
    return {
      runs: store.list(filters),
      phones: phones(),
      maxPhones,
      projects: projects(),
      retentionDays: days,
      usage: report.usage,
      usageBreakdown: report.usageBreakdown,
      activeSessions: report.activeSessions,
      availableMonths: store.availableMonths(),
      plans,
      policyBudgets: Object.keys(policy.budgets ?? {}),
      daily: store.daily(data, policy, 30),
      resources: store.resourcesSummary(),
    };
  }

  const handle: ReturnType<Dashboard["start"]>["handle"] = async (req, res, url, header) => {
    const path = url.pathname;
    const json = (value: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (path === "/api/status" && req.method === "GET") return json(status(url.searchParams));
    if (path === "/api/usage" && req.method === "GET") {
      const requested = url.searchParams.get("month") ?? currentUtcMonth();
      if (requested !== "all" && !MONTH_RE.test(requested)) return res.writeHead(400).end();
      return json(usageSnapshot(requested));
    }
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
      if (url.searchParams.get("detailed") === "1") return json(store.searchDetailed(query));
      return json(store.search(query));
    }
    const logId = path.match(/^\/api\/logs\/(job-[a-f0-9-]+)$/)?.[1];
    if (logId && req.method === "GET") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");

      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return res.writeHead(400).end();
      Readable.from(store.logs(logId, offset))
        .on("error", () => res.end())
        .pipe(res);
      return;
    }
    if (path === "/api/action" && req.method === "POST") {
      const open = header && connect(header);
      if (!open) return res.writeHead(403).end();
      const action = url.searchParams.get("action");
      const id = url.searchParams.get("id");
      const call =
        action === "inventory" || action === "reap"
          ? { name: "agenthaul_reap", arguments: { dryRun: action === "inventory" } }
          : action === "down" && phones().some((p) => p.root === header && p.id === id)
            ? { name: "agenthaul_phone_session", arguments: { action, id } }
            : action === "cancel" && id && store.owner(id, true) === header
              ? { name: "agenthaul_job", arguments: { action, id } }
              : undefined;
      if (!call) return res.writeHead(400).end();
      const result = await (await open()).callTool(call);
      const block = result.content[0];
      if (block?.type !== "text") return res.writeHead(502).end();
      return json(JSON.parse(block.text));
    }
    return res.writeHead(404).end();
  };
  return { html, handle, close: () => clearInterval(prune) };
};
