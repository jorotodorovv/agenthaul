import type { Ctx, Machine } from "./host.js";
import type { PhoneConfig } from "./config.js";
import type { PoolCriteria } from "./pool/types.js";
import type { PhoneUpOptions } from "./types.js";
import type { MobileDevice as PublicDevice } from "../shared/sdk/device.js";

export type MobileDevice = PublicDevice<Machine>;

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
