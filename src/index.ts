export { defineConfig, defineTool, loadConfig, makeCtx, runCustomTool, validateConfig } from "./config.js";
export type { AgenthaulConfig, CheckConfig, CustomToolConfig, EvidenceCapture, EvidenceConfig, IosConfig, PhoneConfig, PublishConfig, RunConfig, Ctx } from "./config.js";
export {
  PROVIDER_CAPABILITIES,
  RUNNER_CAPABILITIES,
  formatCapabilityMatrix,
  getProviderCapabilities,
  validateConfigCapabilities,
  validateGpuOption,
} from "./capabilities.js";
export type { CapabilityDiagnostic, RunnerCapabilities } from "./capabilities.js";
export {
  runDoctor,
  formatDoctorReport,
  maskSecret,
  redactSecrets,
} from "./doctor.js";
export type {
  DoctorCheck,
  DoctorOptions,
  DoctorReport,
  DoctorStatus,
  ReachabilityProbeResult,
  ReachabilityTarget,
} from "./doctor.js";
export {
  runInit,
  INIT_PROVIDERS,
  resolveProviderOption,
  parseSshHostSpec,
  detectRepoDefaults,
  generateConfigSource,
  extendConfigSource,
  detectExistingImportMode,
  writeEnvVars,
  checkAndProtectGitignore,
} from "./init/index.js";
export type {
  ConfigFormat,
  ConfigImportMode,
  ConfigSection,
  CredentialSpec,
  GeneratedConfig,
  GitignoreResult,
  InitFirstRunResult,
  InitOptions,
  InitPresetId,
  InitProviderId,
  InitRerunMode,
  InitResult,
  InitSelection,
  PresetSpec,
  PromptIO,
  ProviderCatalogEntry,
  RepoDefaults,
  SshHostSelection,
} from "./init/index.js";

export { workspace, type WorkspaceConfig, type WorkspaceOptions } from "./presets/workspace.js";
export {
  acquire,
  attach,
  destroyEphemeral,
  ephemeralLabels,
  createIdSuffix,
  matchesCreateId,
  reconcileOrphanCreate,
  AGENTHAUL_LABEL,
  CREATED_AT_LABEL,
  EXPIRES_AT_LABEL,
  LIFETIME_MINUTES_LABEL,
  CREATE_ID_LABEL,
  CREATE_SUFFIX_LABEL,
  DEFAULT_EPHEMERAL_LIFETIME_MINUTES,
  DEFAULT_PROBE_LIFETIME_MINUTES,
  Machine,
} from "./core/machine.js";
export type {
  DestroyEphemeralResult,
  MachineSpec,
  EphemeralSpec,
  PersistentSpec,
  MachineSessionOptions,
  AcquireOptions,
  AttachOptions,
  ShOptions,
  ShResult,
  JobOptions,
  JobResult,
} from "./core/machine.js";
export { ProviderError, isNotFound } from "./core/provider.js";
export type {
  CapabilitySupport,
  Provider,
  PauseSemantics,
  ProviderCapabilities,
  ProviderErrorCode,
  CreateInput,
  ListedMachine,
  MachineInfo,
  MachineState,
  ExecResult,
  ImageStore,
} from "./core/provider.js";
export { RunnerError, isTerminalStatus, waitForRun, withTempBranch, extractArtifact } from "./core/runner.js";
export type {
  BatchRunner,
  RunnerErrorCode,
  RunnerStatus,
  TriggerInput,
  RunStatus,
  RunnerArtifact,
  WorkflowTemplate,
  WaitOptions,
  RefSyncOptions,
} from "./core/runner.js";
export {
  DEFAULT_FALLBACK_ERROR_CODES,
  normalizeMachineSpecs,
  matchesCapabilities,
  routeSpecs,
  isFallbackError,
  acquireWithFallback,
} from "./core/routing.js";
export type {
  MachineSpecInput,
  CapabilityRequirements,
  RouteOptions,
  FallbackEvent,
  FallbackAcquireOptions,
} from "./core/routing.js";
export { takeLease, queueDepth, queueDepthScript } from "./core/lease.js";
export { JobStore, openJobStore } from "./core/job-store.js";
export type {
  JobUnitState,
  JobUnit,
  EnqueueInput,
  ClaimOptions,
  RenewOptions,
  CompleteOptions,
  FailOptions,
  ExpireOptions,
  ExpiredJobUnit,
  JobCleanupRecord,
  TicketPosition,
} from "./core/job-store.js";
export { LeaseQueue } from "./core/lease-queue.js";
export type { LeaseQueueOptions, AcquireLeaseOptions, QueuedLease } from "./core/lease-queue.js";
export { checkProbeRequirements, probe, type Capabilities, type ProbeRequirementFailure, type ProbeRequirementResult } from "./core/probe.js";
export { reap, reapSpecs, specsFromConfig, resolveExpiry, formatReapTable, formatDuration, startPeriodicReap } from "./core/reaper.js";
export type { ReapOptions, ReapMachine, ReapError, ReapResult, PeriodicReapHandle } from "./core/reaper.js";
export {
  USAGE_LEDGER_ENV,
  DEFAULT_WARN_AT,
  DEFAULT_PROVIDER_BUDGETS,
  UsageUnitsSchema,
  UsageSessionModeSchema,
  UsageSessionOutcomeSchema,
  UsageRecordSchema,
  ActiveSessionSchema,
  defaultLedgerPath,
  resolveLedgerPath,
  withUsageLedger,
  withUsagePolicy,
  reserveUsage,
  estimateUnits,
  registerActiveSession,
  listActiveSessions,
  listReapableSessions,
  markActiveSessionNeedsReap,
  consumeActiveSession,
  recordUsageSession,
  readUsageLedger,
  collapseSessions,
  currentUtcMonth,
  parseMonth,
  formatBudgetAmount,
  summarizeUsage,
  formatUsageTable,
  formatUsageReport,
} from "./core/usage.js";
export type {
  BudgetUnit,
  ProviderBudget,
  UsageConfig,
  UsageReservation,
  UsageUnits,
  UsageSessionMode,
  UsageSessionOutcome,
  UsageRecord,
  ActiveSession,
  BudgetStatus,
  PurposeBreakdown,
  ProviderBudgetUsage,
  ProviderUsageSummary,
  UsageSummary,
  RegisterActiveSessionInput,
  RecordUsageInput,
  SummarizeUsageOptions,
} from "./core/usage.js";
export { listFiles, tarball, DEFAULT_SECRET_PATTERNS, DEFAULT_ALLOWED, isExcludedSecretPath, type SyncOptions } from "./core/sync.js";
export {
  scanContent,
  scanFiles,
  assertNoSecrets,
  assertNoSecretsInFiles,
  assertNoSecretsInText,
  formatSecretFindings,
  isSecretScanEnabled,
  resolveSecretScanOptions,
  shannonEntropy,
  SecretScanError,
} from "./core/secrets.js";
export type { SecretFinding, SecretScanOptions, SecretScanConfig } from "./core/secrets.js";
export { uploadTree } from "./core/workspace.js";
export { localEnv, fromEnv, expandHome, resolveJobEnv, type EnvConfig, type EnvSource } from "./core/env.js";
export { quote } from "./core/shell.js";
export { normalizeCacheUrl, resolveCacheConfig, resolveCacheEnv, probeCache, scaffoldCloudflareCache } from "./core/cache.js";
export type {
  TurboCacheConfig,
  ResolveCacheEnvOptions,
  ProbeCacheOptions,
  CacheProbeRoundtrip,
  CacheProbeResult,
  ScaffoldCloudflareCacheOptions,
  ScaffoldResult,
} from "./core/cache.js";
export {
  deployCloudflareCache,
  inferWorkerNameFromUrl,
  loadBundledWorkerScript,
  parseTeamsList,
  writeTokenToEnvLocal,
} from "./core/cache-deploy.js";
export type {
  CacheDeployMethod,
  CacheDeployTokenAction,
  DeployCloudflareCacheOptions,
  DeployCloudflareCacheResult,
  WranglerRunner,
} from "./core/cache-deploy.js";

export { runCheck, type CheckResult, type CheckStepResult } from "./presets/check.js";
export { runRemote, type RunOptions } from "./presets/run.js";
export { iosRun, iosCheck, iosExec, iosInit, pickRunner, type IosRunOptions, type IosExecOptions, type IosBatchResult } from "./presets/ios.js";
export {
  Phone, PhoneActStepSchema, phoneUp, phoneAt, phoneVerify, phoneShard,
  DEFAULT_SHARD_CONCURRENCY, MAX_SHARD_CONCURRENCY, discoverMaestroFlows, formatShardReport, normalizeConcurrency, shardWork,
  ensureImage, currentSnapshot, resolveImageExpoSdk, normalizeExpoSdk, parseExpoGoStatus,
  getSnapshotHealth, isSnapshotQuarantined, clearSnapshotHealth,
  DEFAULT_SNAPSHOT_RETENTION, createNamedSnapshot, listNamedSnapshots, resolveNamedSnapshot,
  restoreNamedSnapshot, deleteNamedSnapshot, quarantineNamedSnapshot, parseSnapshotRef, formatSnapshotSize,
  listPooledPhones, clearPooledPhones, projectIsolationKey, parseUiDump,
} from "./phone/index.js";
export type {
  PhoneActStep, PhoneActOptions, PhoneActResult, PhoneBootOptions, PhoneHealthResult, PhoneShot, PhoneUpOptions,
  PhoneVerifyOptions, PhoneVerifyResult,
  DeviceProfile, DurableShardOptions, PhoneShardOptions, PhoneShardResult, ShardCostSummary, ShardLegResult, ShardWorkOptions, ShardWorkOutcome, ShardWorkerContext,
  SnapshotInfo, ExpoGoStatus, NormalizedExpoSdk, SnapshotHealthKey,
  SnapshotHealthRecord, SnapshotRecoveryOptions, PooledPhone, PoolCriteria, UiNode,
  NamedSnapshotRef, NamedSnapshotRecord, NamedSnapshotHealthStatus, SnapshotLibraryOptions,
  CreateNamedSnapshotOptions, CreateNamedSnapshotResult, ListNamedSnapshotsOptions,
  RestoreNamedSnapshotOptions, RestoreNamedSnapshotResult, DeleteNamedSnapshotOptions, DeleteNamedSnapshotResult,
} from "./phone/index.js";

export { McpServer, createMcpServer } from "./mcp/server.js";
export type {
  McpServerOptions,
  McpToolDefinition,
  McpToolResult,
  McpContentBlock,
  JsonRpcResponse,
  JsonRpcNotification,
  JsonRpcError,
} from "./mcp/server.js";
export { buildMcpEntry, initMcpConfig } from "./mcp/init.js";
export type { McpInitOptions, McpInitResult, McpServerEntry } from "./mcp/init.js";

export {
  localSink,
  githubBranchSink,
  githubPrArtifactSink,
  sanitizePrArtifactName,
  s3Sink,
  type Sink,
  type SinkPutContext,
  type PrArtifactType,
  type PrReport,
  type PrReportResult,
  type GitHubPrArtifactOptions,
  type S3Options,
} from "./sinks/index.js";
export {
  collectPublishArtifacts,
  upload,
  markdownTable,
  commentOnPr,
  publishPrArtifact,
  publishPrReport,
  jobSummary,
  parseArtifactArg,
  type Artifact,
  type CollectPublishArtifactsOptions,
  type Published,
  type PublishFileInput,
  type UploadOptions,
  type CommentOnPrOptions,
  type PublishPrArtifactOptions,
} from "./reporters/index.js";
export {
  EVIDENCE_MANIFEST_SCHEMA_VERSION,
  EvidenceArtifactSchema,
  EvidenceCostEstimateSchema,
  EvidenceManifestCaptureSchema,
  EvidenceManifestSchema,
  EvidenceViewportInputSchema,
  EvidenceViewportSchema,
  PublishedEvidencePairSchema,
  collectEvidenceFiles,
  createEvidenceManifest,
  formatEvidenceManifestMarkdown,
  pairByFilename,
  pairedMarkdownTable,
  parseEvidenceManifest,
  runEvidence,
  serializeEvidenceManifest,
  writeEvidenceManifest,
  type CreateEvidenceManifestInput,
  type EvidenceArtifact,
  type EvidenceCommandInput,
  type EvidenceCommandRunner,
  type EvidenceCostEstimate,
  type EvidenceManifest,
  type EvidenceManifestCapture,
  type EvidenceManifestCaptureInput,
  type EvidenceManifestMarkdownOptions,
  type EvidencePair,
  type EvidenceResult,
  type EvidenceViewport,
  type MultiCaptureManifestInput,
  type PublishedEvidenceCapture,
  type PublishedEvidencePair,
  type RunEvidenceOptions,
  type SingleCaptureManifestInput,
} from "./evidence/index.js";
export { GitHub } from "./core/github.js";

// Providers live in their own entry points: agenthaul/ssh, agenthaul/instabox, agenthaul/freestyle, agenthaul/codespaces, agenthaul/modal.
