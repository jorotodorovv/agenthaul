import type { Ctx, Machine } from "./host.js";
import type { PhoneConfig } from "./config.js";
import type { PoolCriteria } from "./pool/types.js";
import type { PhoneActOptions, PhoneActResult, PhoneActStep, PhoneBootOptions, PhoneHealthResult, PhoneMaestroOptions, PhoneUpOptions } from "./types.js";

/** Operations shared by interactive sessions and pooled verification. Boot waits for readiness. */
export interface MobileDevice {
  readonly machine: Machine;
  boot(signal?: AbortSignal, options?: PhoneBootOptions): Promise<void>;
  restoreQuickBootSnapshot?(name: string): Promise<void>;
  healthCheck(): Promise<PhoneHealthResult>;
  resetState(): Promise<void>;
  installConfiguredApp(): Promise<void>;
  install?(apkPath: string): Promise<void>;
  open(url: string, appId?: string): Promise<void>;
  ui(): Promise<string>;
  tap(label: string, nth?: number, options?: { retries?: number; delayMs?: number }): Promise<{ x: number; y: number; label: string }>;
  type(text: string): Promise<void>;
  shot(file: string): Promise<string>;
  act(steps: readonly PhoneActStep[], options?: PhoneActOptions): Promise<PhoneActResult>;
  maestro(target?: string, artifacts?: string, options?: PhoneMaestroOptions): Promise<{ code: number | null; files: string[] }>;
  readLogs(failOn?: readonly string[], filter?: string): Promise<{ text: string; hits: string[] }>;
}

/** Platform-specific image, compatibility and preparation hooks for the shared VM lifecycle. */
export interface DevicePlatform<D extends MobileDevice> {
  create(machine: Machine, config: PhoneConfig, ctx: Ctx): D;
  ensureImage(config: PhoneConfig, ctx: Ctx, options: Pick<PhoneUpOptions, "signal" | "onMachine"> & {
    onlyIfStale: boolean;
    auto: boolean;
  }): Promise<{ id: string; label: string } | undefined>;
  poolCriteria(config: PhoneConfig, ctx: Ctx, scope: string, snapshotSlugOverride?: string): PoolCriteria;
  prepare(config: PhoneConfig, device: D, ctx: Ctx & { args?: Record<string, string> }): Promise<void> | void;
}
