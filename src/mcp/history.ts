import { existsSync, readFileSync } from "node:fs";
import { appendLog, insertRun, type Run } from "./store.js";
import { envFiles, parseEnvFile } from "../core/env.js";
import { git } from "../core/proc.js";
import { scanContent } from "../core/secrets.js";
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
  const now = new Date();
  for (const active of listActiveSessions(ledger)) {
    if (provider && active.provider !== provider) continue;
    if (active.expiresAt && Date.parse(active.expiresAt) <= now.getTime()) continue;
    const durationMs = Math.max(0, now.getTime() - Date.parse(active.startedAt));
    data.push({
      ...active,
      durationMs,
      endedAt: now.toISOString(),
      outcome: "closed",
      units: estimateUnits(active.provider, active.purpose, durationMs),
    });
  }
  return data;
}

export function totals(config: UsageConfig, data: UsageRecord[] = records()) {
  return summarizeUsage({ config, records: data });
}

function redactor(root: string) {
  const secrets = Object.entries(process.env)
    .filter(([name]) => /secret|password|token|key|credential|auth/i.test(name))
    .map(([, value]) => value);
  for (const file of envFiles(root)) {
    if (existsSync(file)) secrets.push(...Object.values(parseEnvFile(readFileSync(file, "utf8"))));
  }
  const values = [...new Set(secrets.filter((s): s is string => !!s))].sort((a, b) => b.length - a.length);
  return (line: string) => {
    for (const value of values) line = line.replaceAll(value, "[redacted]");
    line = line.replace(/Bearer\s+\S+|https?:\/\/[^\s/]+@|[?][^\s"]+/gi, "[redacted]");
    return scanContent("output", line).length ? "[redacted]" : line;
  };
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
  const root = process.cwd();
  const ledger = resolveLedgerPath();
  if (!ledger) throw new Error("Missing daemon database.");
  const db = openLedger(ledger);
  const daemon = process.env.AGENTHAUL_DAEMON_ID ?? "";
  const clean = redactor(root);
  let offset = 0;
  const run: Run = {
    id,
    tool,
    root,
    cancellable,
    project: process.env.AGENTHAUL_PROJECT ?? root,
    pid: process.pid,
    branch: git(root, ["branch", "--show-current"], { allowFail: true }).trim(),
    sha: git(root, ["rev-parse", "--verify", "HEAD"], { allowFail: true }).trim(),
    started: Date.now(),
    status: "running",
    stages: [],
  };
  db.transaction(() => insertRun(db, scope, run));
  const update = () => {
    try {
      db.run(
        "UPDATE runs SET metadata=?,provider=?,status=?,ended=? WHERE id=?",
        JSON.stringify(run),
        run.provider ?? null,
        run.status,
        run.ended ?? null,
        id,
      );
    } catch {
      /* A logging failure must never prevent remote cleanup. */
    }
  };
  // Batch chatty streams, but flush stages immediately so detached jobs stay visible.
  let failed = false;
  const pending: { stream: string; label: string; text: string }[] = [];
  let timer: NodeJS.Timeout | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    try {
      db.transaction(() => {
        for (const row of pending) offset = appendLog(db, id, row.stream, row.label, offset, row.text);
      });
    } catch {
      failed = true;
    }
    pending.length = 0;
  }
  function line(stream: string, message: string, step = "") {
    if (failed || run.ended) return;
    try {
      const text = clean(message);
      if (stream === "stage") {
        db.run("INSERT INTO steps(run,at,name) VALUES(?,?,?)", id, Date.now(), text.slice(0, 200));
      }
      const label = clean(step);
      pending.push({ stream, label, text: `${new Date().toISOString()} [${stream}] ${label} ${text}\n` });
      if (stream === "stage" || pending.length >= 128) flush();
      else timer ??= setTimeout(flush, 100);
    } catch {
      failed = true;
    }
  }
  try {
    const result = await observer.run(
      {
        signal,
        line,
        lease(state, ahead) {
          try {
            db.run("INSERT OR REPLACE INTO leases VALUES(?,?,?,?)", id, state, ahead ?? null, Date.now());
          } catch {
            /* best effort */
          }
        },
        admit(provider) {
          run.provider = provider;
          db.transaction(() => {
            const row = db.get<{ policy: string }>(
              "SELECT policy FROM budgets WHERE daemon=? AND provider=?",
              daemon,
              provider,
            );
            const policy: UsageConfig = row ? { budgets: { [provider]: JSON.parse(row.policy) } } : {};
            const usage = totals(policy, records(ledger, provider)).providers.find((p) => p.provider === provider);
            if (usage?.status === "exceeded") throw new Error(`Monthly budget exhausted for ${provider}.`);
            db.run("UPDATE runs SET provider=?,metadata=? WHERE id=?", provider, JSON.stringify(run), id);
          });
        },
        machine(provider, machine, owned) {
          Object.assign(run, { provider, machine, owned });
          try {
            db.run("INSERT OR REPLACE INTO machines VALUES(?,?,?,?)", id, provider, machine, Number(owned));
          } catch {
            /* Cleanup must still run. */
          }
          update();
        },
        sync(files, bytes) {
          Object.assign(run, { files, bytes });
          update();
        },
      },
      fn,
    );
    run.status = result.isError ? "failed" : "done";
    const block = result.content[0];
    if (block?.type === "text" && !tool.startsWith("agenthaul_tool_")) {
      try {
        const data = JSON.parse(block.text);
        if (data.phone?.snapshot && data.phone.image) {
          db.run(
            "INSERT OR REPLACE INTO snapshots VALUES(?,?,?,?)",
            root,
            clean(data.phone.image),
            clean(data.phone.snapshot.label),
            Date.now(),
          );
        }
        for (const step of data.steps ?? []) {
          if (typeof step.name === "string" && typeof step.ms === "number")
            db.run(
              "INSERT INTO steps VALUES(?,?,?,?,?)",
              id,
              Date.now(),
              clean(step.name),
              step.ms,
              step.ok ? "done" : "failed",
            );
        }
        const details = Object.fromEntries(
          Object.entries(data).filter(([key]) =>
            [
              "code",
              "steps",
              "logsDir",
              "artifactsDir",
              "outDir",
              "error",
              "logcat",
              "maestro",
              "published",
              "url",
              "screenshots",
              "prCommentUrl",
            ].includes(key),
          ),
        );
        run.details = JSON.parse(JSON.stringify(details, (_, v) => (typeof v === "string" ? clean(v) : v)));
        if (data.logcat?.text) line("logcat", data.logcat.text);
        if (data.error) line("error", String(data.error));
      } catch {
        if (result.isError) line("error", block.text);
      }
    }
    return result;
  } catch (error) {
    run.status = "failed";
    line("error", String(error));
    throw error;
  } finally {
    if (signal.aborted) run.status = "cancelled";
    flush();
    run.ended = Date.now();
    update();
  }
}
