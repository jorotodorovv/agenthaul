import type { Ctx } from "./config.js";
import type { DeviceProfile, PhoneConfig } from "./phone.js";
import type { Machine, ShResult } from "./machine.js";
import type { Provider } from "./provider.js";
import type { phoneDefaults } from "./defaults.js";

export type PhoneActStep =
  | { action: "install"; path: string }
  | { action: "open"; url?: string | undefined; app?: string | undefined; browser?: boolean | undefined }
  | { action: "tap"; label: string; nth?: number | undefined; retries?: number | undefined; delayMs?: number | undefined }
  | { action: "type"; text: string }
  | { action: "typeEnv"; name: string }
  | { action: "wait"; ms: number }
  | { action: "adb"; args: string[]; timeoutMs?: number | undefined }
  | { action: "ui" }
  | { action: "shot"; path?: string | undefined; caption?: string | undefined };

export interface PhoneShot {
  path: string;
  bytes: Uint8Array;
  caption?: string;
}

export interface PhoneActStepEvent {
  index: number;
  total: number;
  step: PhoneActStep;
  label: string;
  status: "running" | "done" | "failed";
  durationMs?: number;
  error?: string;
}

export interface PhoneActOptions {
  /** Directory used for relative or unnamed screenshot paths. Defaults to a temp directory when unnamed. */
  outDir?: string;
  /** Called before and after each step executes. */
  onStep?: (event: PhoneActStepEvent) => void;
  /** Called immediately after each `shot` step captures a PNG. */
  onShot?: (shot: PhoneShot, index: number, total: number) => void;
}

export interface PhoneMaestroOptions {
  /** Optional progress callback for Maestro flow/step lines. */
  onProgress?: (message: string) => void;
  /** Optional raw line callback from Maestro stdout/stderr. */
  onLine?: (line: string) => void;
}

export interface PhoneActResult {
  ok: boolean;
  completed: number;
  ui?: string;
  outputs?: string[];
  shots: PhoneShot[];
  error?: string;
}

export interface PhoneBootOptions {
  /** Force cold boot directly without attempting Quick Boot. */
  skipQuickBoot?: boolean;
  /** Fail immediately if Quick Boot fails instead of falling back to cold boot (used by snapshot validation). */
  skipColdFallback?: boolean;
  /** Snapshot ID behind this VM's image, used for automatic quarantine tracking. */
  snapshotId?: string;
  /** Snapshot slug behind this VM's image, used for automatic quarantine tracking. */
  snapshotSlug?: string;
  /** Optional VM creation latency in milliseconds, used as a secondary cold-storage hint when the disk probe is unavailable. */
  vmCreateMs?: number;
}

export interface PhoneHealthResult {
  ok: boolean;
  reason?: string;
}

/** Operations shared by interactive sessions and pooled verification. Boot waits for readiness. */
export interface MobileDevice<M = Machine> {
  readonly machine: M;
  boot(signal?: AbortSignal, options?: PhoneBootOptions): Promise<void>;
  restoreQuickBootSnapshot?(name: string): Promise<void>;
  healthCheck(): Promise<PhoneHealthResult>;
  resetState(): Promise<void>;
  installConfiguredApp(): Promise<void>;
  install?(apkPath: string): Promise<void>;
  open(url: string, appId?: string): Promise<void>;
  ui(): Promise<string>;
  tap(label: string, nth?: number, options?: { retries?: number; delayMs?: number }): Promise<UiNode>;
  type(text: string): Promise<void>;
  shot(file: string): Promise<string>;
  act(steps: readonly PhoneActStep[], options?: PhoneActOptions): Promise<PhoneActResult>;
  maestro(target?: string, artifacts?: string, options?: PhoneMaestroOptions): Promise<{ code: number | null; files: string[] }>;
  readLogs(failOn?: readonly string[], filter?: string): Promise<{ text: string; hits: string[] }>;
}

/** One on-screen element with a label and its tap point. */
export interface UiNode {
  x: number;
  y: number;
  label: string;
}

export interface NormalizedExpoSdk {
  major: string;
  full: string;
}

export interface ExpoGoStatus {
  installed: boolean;
  valid: boolean;
  brokenPkg: boolean;
  packagePath?: string;
  versionName?: string;
  sdkMajor?: string;
}

/** Android operations available to prepare hooks and attached SDK phones. */
export interface Phone extends MobileDevice {
  readonly config: PhoneConfig<Provider, Phone>;
  readonly ctx: Ctx;
  readonly d: ReturnType<typeof phoneDefaults>;
  readonly adb: string;
  adbRun(args: readonly string[], timeoutMs?: number): Promise<Omit<ShResult, "timedOut">>;
  applyProfile(profile: DeviceProfile): Promise<void>;
  dismissAnr(options?: { attempts?: number; delayMs?: number }): Promise<number>;
  stopEmulator(): Promise<void>;
  restoreQuickBootSnapshot(name: string): Promise<void>;
  inspectExpoGo(): Promise<ExpoGoStatus>;
  verifyExpoGoCache(sdkMajor: string): Promise<{
    status: "valid" | "missing" | "stale" | "corrupt";
    detail?: string;
    versionName?: string;
  }>;
  checkExpoGo(want: NormalizedExpoSdk): Promise<{ ok: boolean; status: ExpoGoStatus; expectedVersion?: string }>;
  ensureExpoGo(): Promise<void>;
  install(apkPath: string): Promise<void>;
  resetState(options?: { clearPackages?: readonly string[] }): Promise<void>;
  nodes(): Promise<UiNode[]>;
  typeEnv(name: string): Promise<void>;
  logcat(failOn?: readonly string[], filter?: string): Promise<{ text: string; hits: string[] }>;
}
