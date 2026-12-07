export { defineConfig, loadConfig, makeCtx } from "./config.js";
export type { AgenthaulConfig, CheckConfig, PhoneConfig, RunConfig, Ctx } from "./config.js";

export { acquire, attach, Machine } from "./core/machine.js";
export type { MachineSpec, EphemeralSpec, PersistentSpec, ShOptions, ShResult, JobOptions, JobResult } from "./core/machine.js";
export { ProviderError, isNotFound } from "./core/provider.js";
export type { Provider, ProviderErrorCode, CreateInput, MachineInfo, MachineState, ExecResult, ImageStore } from "./core/provider.js";
export { takeLease } from "./core/lease.js";
export { probe, type Capabilities } from "./core/probe.js";
export { listFiles, tarball, DEFAULT_SECRET_PATTERNS, type SyncOptions } from "./core/sync.js";
export { uploadTree } from "./core/workspace.js";
export { localEnv, fromEnv } from "./core/env.js";
export { quote } from "./core/shell.js";

export { runCheck, type CheckResult } from "./presets/check.js";
export { runRemote, type RunOptions } from "./presets/run.js";
export { Phone, phoneUp, phoneAt } from "./presets/phone/index.js";
export { ensureImage, currentSnapshot } from "./presets/phone/image.js";
export { parseUiDump, type UiNode } from "./presets/phone/ui.js";

export { localSink, githubBranchSink, s3Sink, type Sink, type S3Options } from "./sinks/index.js";
export { upload, markdownTable, commentOnPr, jobSummary, parseArtifactArg, type Artifact, type Published } from "./reporters/index.js";
export { GitHub } from "./core/github.js";

// Providers live in their own entry points: agenthaul/ssh, agenthaul/instabox, agenthaul/freestyle.
