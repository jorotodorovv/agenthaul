import type { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ActiveSession, ProviderBudget, SummarizeUsageOptions, UsageConfig, UsageRecord, UsageSummary } from "../usage.js";

type Value = string | number | null;

/** Operations the dashboard needs from the runtime's open ledger. */
export interface Database {
  exec(sql: string): void;
  run(sql: string, ...args: Value[]): void;
  get<T>(sql: string, ...args: Value[]): T | undefined;
  all<T>(sql: string, ...args: Value[]): T[];
  transaction<T>(fn: () => T): T;
  importOnce(source: string, load: () => number): void;
}

export interface RunObserver {
  lease(state: "queued" | "acquired" | "released", ahead?: number): void;
  admit(provider: string): void;
  machine(provider: string, id: string, owned: boolean): void;
  sync(files: number, bytes: number): void;
  line?: (stream: string, message: string, step?: string) => void;
  signal: AbortSignal;
}

export interface DashboardHost {
  observer: AsyncLocalStorage<RunObserver>;
  envFiles(root: string): string[];
  parseEnvFile(text: string): Record<string, string>;
  git(cwd: string, args: readonly string[], options?: { allowFail?: boolean }): string;
  scanContent(path: string, text: string): readonly unknown[];
  collapseSessions(records: readonly UsageRecord[]): UsageRecord[];
  currentUtcMonth(): string;
  DEFAULT_PROVIDER_BUDGETS: Readonly<Record<string, ProviderBudget>>;
  listActiveSessions(ledgerPath?: string): ActiveSession[];
  parseMonth(month: string): { startMs: number; endMs: number };
  summarizeUsage(options: SummarizeUsageOptions): UsageSummary;
  alive(pid: number): boolean;
}

export interface Dashboard {
  start(context: {
    host: DashboardHost;
    db: Database;
    scope: string;
    ledger: string;
    policy: UsageConfig;
    maxPhones: number;
    days: number;
    records(ledger?: string, provider?: string, since?: number): UsageRecord[];
    totals(config: UsageConfig, data?: UsageRecord[]): UsageSummary;
    phones(): { pid: number; root: string; id: string | null }[];
    projects: () => string[];
    connect: (root: string) => (() => Promise<Client>) | undefined;
  }): {
    html: string;
    handle(req: IncomingMessage, res: ServerResponse, url: URL, root?: string): Promise<unknown>;
    close(): void;
  };
  track(host: DashboardHost, db: Database, scope: string, id: string, tool: string, signal: AbortSignal,
    cancellable: boolean, admit: (provider: string) => void, fn: () => Promise<CallToolResult>): Promise<CallToolResult>;
}
