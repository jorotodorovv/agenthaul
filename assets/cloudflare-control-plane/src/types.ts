export type BudgetUnit = "vcpuHours" | "machineMinutes" | "phoneHours" | "usd";
export type BudgetStatus = "ok" | "warning" | "exceeded" | "unmetered";
export type HostMode = "laptop" | "vm" | "ci" | "other";

export interface ProviderBudget {
  label?: string;
  vcpus?: number;
  usdPerHour?: number;
  limit?: number;
  unit?: BudgetUnit;
  warnAt?: number;
  note?: string;
}

export interface ControlPlanePolicy {
  enforce?: "hard" | "warn";
  maxConcurrent?: number;
  maxPhones?: number;
  retentionDays?: number;
  warnAt?: number;
  budgets?: Record<string, ProviderBudget>;
}

export interface HostRegistration {
  id: string;
  label?: string;
  mode?: HostMode;
  workspaceName?: string;
}

export interface HostHeartbeatInput {
  label?: string;
  mode?: HostMode;
  version?: string;
  workspaceName?: string;
  projects?: string[];
  maxPhones?: number;
  capabilities?: string[];
}

export interface HostStatus {
  id: string;
  label: string;
  mode: HostMode;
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

export interface RunStage {
  at: number;
  name: string;
  durationMs?: number;
  status?: string;
}

export interface IngestRun {
  id: string;
  scope?: string;
  root: string;
  project: string;
  branch?: string;
  sha?: string;
  tool: string;
  pid?: number;
  cancellable?: boolean;
  started: number;
  ended?: number;
  status: string;
  provider?: string;
  machine?: string;
  owned?: boolean;
  files?: number;
  bytes?: number;
  stages?: RunStage[];
  details?: Record<string, unknown>;
}

export interface StoredRun {
  id: string;
  host: string;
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
  stages: RunStage[];
  details?: Record<string, unknown>;
}

export interface IngestStep {
  runId: string;
  seqKey: string;
  at: number;
  name: string;
  durationMs?: number;
  status?: string;
}

export interface IngestLogChunk {
  runId: string;
  chunkId: string;
  stream: string;
  step: string;
  offset: number;
  text: string;
}

export interface UsageUnits {
  machineMinutes: number;
  phoneHours: number;
  vcpuHours?: number;
  estimatedUsd?: number;
}

export interface UsageRecord {
  version: 1;
  sessionId: string;
  provider: string;
  machineId: string;
  purpose: string;
  mode: "ephemeral" | "persistent";
  outcome: "destroyed" | "closed" | "reaped";
  startedAt: string;
  endedAt: string;
  durationMs: number;
  billingMultiplier?: number;
  units: UsageUnits;
}

export interface ActiveSession {
  version: 1;
  sessionId: string;
  provider: string;
  machineId: string;
  purpose: string;
  mode: "ephemeral" | "persistent";
  startedAt: string;
  estimatedMinutes?: number;
  lifetimeMinutes?: number;
  expiresAt?: string;
  billingMultiplier?: number;
  needsReap?: boolean;
  destroyFailedAt?: string;
  destroyError?: string;
}

export interface SnapshotHealthInput {
  provider: string;
  snapshot: string;
  snapshotId: string;
  consecutiveFailures: number;
  rebuildAttempts: number;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastError?: string;
}

export interface ReusablePhoneInput {
  machineId: string;
  provider: string;
  scope: string;
  status: string;
  reuseCount: number;
  maxReuses: number;
  expiresAt?: string;
}

export interface LeaseInput {
  run: string;
  state: string;
  ahead: number | null;
  updated: number;
}

export interface IngestBatch {
  runs?: IngestRun[];
  steps?: IngestStep[];
  logs?: IngestLogChunk[];
  usage?: UsageRecord[];
  activeSessions?: ActiveSession[];
  replaceActiveSessions?: boolean;
  snapshotHealth?: SnapshotHealthInput[];
  reusablePhones?: ReusablePhoneInput[];
  leases?: LeaseInput[];
}

export interface BudgetReserveRequest {
  sessionId: string;
  provider: string;
  purpose: string;
  estimatedMinutes: number;
  billingMultiplier?: number;
}

export interface BudgetReserveResponse {
  admitted: boolean;
  reservationId: string;
  expiresAt: number;
  warning?: string;
  reason?: string;
}

export interface PhoneSlotReserveRequest {
  reservationId: string;
  root: string;
  phoneId?: string;
  ttlMs?: number;
}

export interface PhoneSlotReserveResponse {
  admitted: boolean;
  reservationId: string;
  expiresAt: number;
  activePhones: number;
  maxPhones: number;
  reason?: string;
}

export interface ScheduledHook {
  id: string;
  kind: "wake" | "reap";
  target: string;
  dueAt: number;
  status: "pending" | "dispatched" | "completed" | "failed" | "cancelled";
  attempts: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  payload?: Record<string, unknown>;
}

export interface SearchHit {
  id: string;
  host?: string;
  matchCount: number;
  stream: string;
  step: string;
  snippet: string;
}

export interface DailyAggregate {
  day: string;
  provider: string;
  purpose: string;
  count: number;
  machineMinutes: number;
  phoneHours: number;
  vcpuHours: number | null;
  estimatedUsd: number | null;
  reapedCount: number;
  reapedMinutes: number;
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

export interface PurposeBreakdown {
  sessions: number;
  durationMs: number;
  machineMinutes: number;
  phoneHours: number;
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
  byPurpose: Record<string, PurposeBreakdown>;
  budget?: ProviderBudgetUsage;
  status: BudgetStatus;
  note?: string;
  warning?: string;
}

export interface UsageSummary {
  month: string;
  ledgerPath: string;
  totalSessions: number;
  totalDurationMs: number;
  totalMachineMinutes: number;
  totalPhoneHours: number;
  providers: ProviderUsageSummary[];
  warnings: string[];
  skippedLines: number;
}

export interface ResourcesSummary {
  snapshotHealth: (SnapshotHealthInput & { host?: string })[];
  reusablePhones: (ReusablePhoneInput & { host?: string })[];
  activeLeases: (LeaseInput & { host?: string })[];
}

export interface PhoneView {
  id: string | null;
  root: string;
  host?: string;
  reservationId?: string;
}

export interface ControlPlaneStatusSnapshot {
  runs: StoredRun[];
  phones: PhoneView[];
  maxPhones: number;
  projects: string[];
  retentionDays: number;
  usage: UsageSummary;
  usageBreakdown: Record<string, ProviderTierBreakdown>;
  activeSessions: ActiveSessionView[];
  availableMonths: string[];
  plans: Record<string, ProviderBudget>;
  policyBudgets: string[];
  daily: DailyAggregate[];
  resources: ResourcesSummary;
  hosts: HostStatus[];
  hooks: ScheduledHook[];
  controlPlane: {
    mode: "remote";
    r2LogsEnabled: boolean;
    controllerHookConfigured: boolean;
  };
}
