interface Stage {
  at: number;
  name: string;
  durationMs?: number;
  status?: string;
}

interface CheckStep {
  name: string;
  ok: boolean;
  ms: number;
}

export interface Run {
  id: string;
  host?: string;
  hostLabel?: string;
  root: string;
  project: string;
  branch: string;
  sha: string;
  tool: string;
  pid: number;
  cancellable: boolean;
  started: number;
  ended?: number;
  status: string;
  provider?: string;
  machine?: string;
  owned?: boolean;
  files?: number;
  bytes?: number;
  stages: Stage[];
  details?: {
    code?: number;
    error?: string;
    steps?: CheckStep[];
    url?: string;
    prCommentUrl?: string;
    published?: { url?: string; file?: string }[];
    logsDir?: string;
    artifactsDir?: string;
    outDir?: string;
    [key: string]: unknown;
  };
}

export interface SearchHit {
  id: string;
  matchCount: number;
  stream: string;
  step: string;
  snippet: string;
}

interface DailyRow {
  day: string;
  provider: string;
  purpose: string;
  count: number;
  machineMinutes: number;
  phoneHours: number;
  vcpuHours: number | null;
  estimatedUsd?: number | null;
  reapedCount?: number;
  reapedMinutes?: number;
}

interface Phone {
  id?: string | null;
  root: string;
  pid?: number;
  host?: string;
  reservationId?: string;
}

export type BudgetUnit = "vcpuHours" | "machineMinutes" | "phoneHours" | "usd";

export interface BudgetPlan {
  label?: string;
  vcpus?: number;
  usdPerHour?: number;
  limit?: number;
  unit?: BudgetUnit;
  warnAt?: number;
  note?: string;
}

interface ProviderBudgetUsage {
  label?: string;
  unit: BudgetUnit;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  warnAt: number;
  status: "ok" | "warning" | "exceeded";
  note?: string;
}

interface PurposeBreakdown {
  sessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
}

export interface ProviderUsage {
  provider: string;
  sessions: number;
  reapedSessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
  vcpuHours?: number;
  estimatedUsd?: number;
  byPurpose: Record<string, PurposeBreakdown>;
  budget?: ProviderBudgetUsage;
  status: "ok" | "warning" | "exceeded" | "unmetered";
  note?: string;
  warning?: string;
}

interface UsageSummary {
  month: string;
  ledgerPath?: string;
  totalSessions: number;
  totalDurationMs: number;
  totalMachineMinutes: number;
  totalPhoneHours: number;
  providers: ProviderUsage[];
  warnings: string[];
  skippedLines: number;
}

export interface ProviderTierBreakdown {
  completedSessions: number;
  reapedSessions: number;
  activeSessions: number;
  completedMinutes: number;
  reapedMinutes: number;
  activeMinutes: number;
  completedUnits: number;
  reapedUnits: number;
  activeUnits: number;
  vcpus?: number;
  usdPerHour?: number;
}

export interface ActiveSessionView {
  sessionId: string;
  host?: string;
  provider: string;
  machineId: string;
  purpose: string;
  mode: string;
  startedAt: string;
  expiresAt?: string;
  elapsedMs: number;
  expired: boolean;
  needsReap?: boolean;
}

interface HostStatusView {
  id: string;
  label: string;
  mode: string;
  version?: string;
  workspaceName?: string;
  projects: string[];
  maxPhones: number;
  activeRuns: number;
  activePhones: number;
  lastSeenAt: number;
  online: boolean;
  staleAfterMs: number;
  capabilities?: string[];
}

interface ScheduledHookView {
  id: string;
  kind: "wake" | "reap";
  target: string;
  dueAt: number;
  status: string;
  attempts: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

interface ResourcesSummary {
  snapshotHealth: {
    host?: string;
    provider: string;
    snapshot: string;
    snapshotId: string;
    consecutiveFailures: number;
    rebuildAttempts: number;
    lastSuccessAt?: string;
    lastFailureAt?: string;
    lastError?: string;
  }[];
  reusablePhones: {
    host?: string;
    machineId: string;
    provider: string;
    scope: string;
    status: string;
    reuseCount: number;
    maxReuses: number;
    expiresAt?: string;
  }[];
  activeLeases: {
    host?: string;
    run: string;
    state: string;
    ahead: number | null;
    updated: number;
  }[];
}

export interface UsageResponse {
  month: string;
  usage: UsageSummary;
  usageBreakdown: Record<string, ProviderTierBreakdown>;
  activeSessions: ActiveSessionView[];
  availableMonths: string[];
  plans: Record<string, BudgetPlan>;
  policyBudgets: string[];
}

export interface StatusSnapshot {
  runs: Run[];
  phones: Phone[];
  maxPhones: number;
  projects: string[];
  retentionDays?: number;
  usage: UsageSummary;
  usageBreakdown?: Record<string, ProviderTierBreakdown>;
  activeSessions?: ActiveSessionView[];
  availableMonths?: string[];
  plans: Record<string, BudgetPlan>;
  policyBudgets?: string[];
  daily: DailyRow[];
  resources?: ResourcesSummary;
  hosts?: HostStatusView[];
  hooks?: ScheduledHookView[];
  controlPlane?: {
    mode: "remote";
    r2LogsEnabled?: boolean;
    controllerHookConfigured?: boolean;
  };
}

export type ViewTab = "logs" | "insights" | "usage" | "resources";
export type LayoutMode = "split" | "stacked" | "focus";
export type DensityMode = "comfortable" | "compact";
export type ThemeMode = "dark" | "light";
export type ToolCategory = "all" | "check" | "run" | "phone" | "ios" | "tool" | "ops";
export type TimePreset = "1h" | "24h" | "7d" | "14d" | "30d" | "all" | "custom";
export type SearchScope = "both" | "logs" | "meta";

export interface AnsiSegment {
  text: string;
  cls?: string;
}

export interface ParsedLogLine {
  index: number;
  raw: string;
  tsRaw: string;
  tsMs: number | null;
  stream: string;
  rawStep: string;
  step: string;
  body: string;
  plain: string;
  segments: AnsiSegment[];
  isErrorLike: boolean;
}
