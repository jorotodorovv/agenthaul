import { z } from "zod";

export type BudgetUnit = "vcpuHours" | "machineMinutes" | "phoneHours" | "usd";

export interface ProviderBudget {
  /** Human-readable tier name (e.g. `"Free tier"`). */
  label?: string;
  /** Assumed vCPUs per machine used to estimate vCPU-hours / core-hours. */
  vcpus?: number;
  /** Assumed hourly compute rate in USD used for credit-based free tiers (e.g. Modal). */
  usdPerHour?: number;
  /** Monthly allowance cap, measured in `unit`. Omit for unmetered / slot-based providers. */
  limit?: number;
  /** Resource unit that `limit` is measured in. */
  unit?: BudgetUnit;
  /** Fraction (0..1] of `limit` at which `agenthaul usage` warns. Default `0.8`. */
  warnAt?: number;
  /** Optional human-readable note about the provider's free tier. */
  note?: string;
}

export interface UsageConfig {
  /** Reject work over budget (default), or only warn. */
  enforce?: "hard" | "warn";
  /** Combined check and run capacity per ledger, including persistent machines. Default 8. */
  maxConcurrent?: number;
  /** Override the local ledger path (relative paths resolve from repo root). Default `~/.agenthaul/agenthaul.db`. */
  ledgerPath?: string;
  /** Default warning threshold fraction (0..1] across providers. Default `0.8`. */
  warnAt?: number;
  /** Require explicit approval (`--yes` / `--approve-cost` or `approveCost: true`) before leasing when estimated session cost exceeds this USD amount. */
  confirmAboveUsd?: number;
  /** Fallback estimated duration in minutes per purpose (e.g. `{ check: 5, run: 10, phone: 8 }`) when no historical ledger data exists. */
  defaultEstimatedMinutes?: Record<string, number>;
  /** Per-provider free-tier budget overrides or budgets for custom providers. */
  budgets?: Record<string, ProviderBudget>;
}

export const UsageUnitsSchema = z.object({
  machineMinutes: z.number().nonnegative(),
  phoneHours: z.number().nonnegative(),
  vcpuHours: z.number().nonnegative().optional(),
  estimatedUsd: z.number().nonnegative().optional(),
});

export type UsageUnits = z.infer<typeof UsageUnitsSchema>;

export const UsageSessionModeSchema = z.enum(["ephemeral", "persistent"]);
export type UsageSessionMode = z.infer<typeof UsageSessionModeSchema>;

export const UsageSessionOutcomeSchema = z.enum(["destroyed", "closed", "reaped"]);
export type UsageSessionOutcome = z.infer<typeof UsageSessionOutcomeSchema>;

export const UsageRecordSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  machineId: z.string().min(1),
  purpose: z.string().min(1),
  mode: UsageSessionModeSchema,
  outcome: UsageSessionOutcomeSchema,
  startedAt: z.string().min(1),
  endedAt: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  billingMultiplier: z.number().positive().optional(),
  estimatedMinutes: z.number().positive().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  unmatchedReapScopes: z.array(z.string().min(1)).optional(),
  units: UsageUnitsSchema,
});

export type UsageRecord = z.infer<typeof UsageRecordSchema>;

export const ActiveSessionSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  provider: z.string().min(1),
  machineId: z.string().min(1),
  purpose: z.string().min(1),
  mode: UsageSessionModeSchema,
  startedAt: z.string().min(1),
  estimatedMinutes: z.number().positive().optional(),
  preflightMinutes: z.number().positive().optional(),
  preflightCostUsd: z.number().nonnegative().optional(),
  preflightUsdPerHour: z.number().nonnegative().optional(),
  lifetimeMinutes: z.number().positive().optional(),
  expiresAt: z.string().min(1).optional(),
  billingMultiplier: z.number().positive().optional(),
  needsReap: z.boolean().optional(),
  identityCorrelated: z.boolean().optional(),
  destroyFailedAt: z.string().min(1).optional(),
  destroyError: z.string().min(1).optional(),
});

export type ActiveSession = z.infer<typeof ActiveSessionSchema>;

export type BudgetStatus = "ok" | "warning" | "exceeded" | "unmetered";

export interface PurposeBreakdown {
  sessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
}

export interface ProviderBudgetUsage {
  label?: string;
  unit: BudgetUnit;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  warnAt: number;
  status: Exclude<BudgetStatus, "unmetered">;
  note?: string;
}

export interface EstimateVsActualSummary {
  /** Number of sessions in this slice that recorded a preflight estimate. */
  sessions: number;
  /** Sum of preflight-estimated minutes across those sessions. */
  estimatedMinutes: number;
  /** Sum of actual billed machine-minutes across those same sessions. */
  actualMinutes: number;
  /** Difference in minutes (`actualMinutes - estimatedMinutes`). */
  deltaMinutes: number;
  /** Sum of preflight-estimated USD across sessions with a preflight USD estimate. */
  estimatedCostUsd?: number;
  /** Sum of actual USD across those same sessions. */
  actualCostUsd?: number;
  /** Difference in USD (`actualCostUsd - estimatedCostUsd`). */
  deltaCostUsd?: number;
}

export interface ProviderUsageSummary {
  provider: string;
  sessions: number;
  reapedSessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
  vcpuHours?: number;
  estimatedUsd?: number;
  preflight?: EstimateVsActualSummary;
  byPurpose: Record<string, PurposeBreakdown>;
  budget?: ProviderBudgetUsage;
  status: BudgetStatus;
  note?: string;
  warning?: string;
}

export interface UsageSummary {
  /** UTC month (`YYYY-MM`) or `"all"` when summarizing across all months. */
  month: string;
  ledgerPath: string;
  totalSessions: number;
  totalDurationMs: number;
  totalMachineMinutes: number;
  totalPhoneHours: number;
  preflight?: EstimateVsActualSummary;
  providers: ProviderUsageSummary[];
  warnings: string[];
  skippedLines: number;
}

export interface SummarizeUsageOptions {
  ledgerPath?: string;
  /** UTC month (`YYYY-MM`). Ignored when `all` is true. Defaults to current UTC month. */
  month?: string;
  /** Summarize all recorded sessions across all months instead of a single month. */
  all?: boolean;
  /** Filter summary to a single provider name. */
  provider?: string;
  /** Optional usage config (budget overrides and warning threshold). */
  config?: UsageConfig;
  /** Reference clock for defaulting the current month. */
  now?: Date;
  /** Optional pre-loaded records (bypasses reading from disk; useful for unit tests). */
  records?: readonly UsageRecord[];
  /** Include in-flight active session markers when reading from disk. Default `true` when `records` is omitted. */
  includeActive?: boolean;
}
