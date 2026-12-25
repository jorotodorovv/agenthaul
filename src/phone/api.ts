import type { AgenthaulConfig, Ctx } from "./host.js";
import type { PhoneConfig } from "./config.js";
import type { PhoneUpOptions } from "./types.js";
import type { Phone } from "./android/device.js";
import { android } from "./android/platform.js";
import { attachDevice, startDevice } from "./lifecycle/session.js";
import { verifyDevice, type PhoneVerifyOptions, type PhoneVerifyResult } from "./pool/verify.js";
import { shardDeviceFlows, type PhoneShardOptions, type PhoneShardResult } from "./shard.js";
import { timeVerification } from "./timing/stages.js";

/** `phone up`: boot a phone, run optional `prepare` hook, and print nothing but its id to stdout. */
export async function phoneUp(config: PhoneConfig, ctx: Ctx, options: PhoneUpOptions = {}): Promise<Phone> {
  return startDevice(android, config, ctx, options);
}

/** Attach to a phone booted earlier. */
export async function phoneAt(config: PhoneConfig, ctx: Ctx, id: string): Promise<Phone> {
  return attachDevice(android, config, ctx, id);
}

/**
 * Atomic phone verification flow:
 * `phoneUp` (or opt-in healthy phone reuse + state reset) -> `prepare` -> `act` / `maestro` ->
 * `logcat` (`failOn`) -> `publish` (when `pr` or `sink` is set and screenshots exist) ->
 * cleanup in `finally` (destroying disposable VMs, or resetting & releasing healthy pooled phones).
 */
export async function phoneVerify(
  config: PhoneConfig | AgenthaulConfig,
  ctx: Ctx,
  options: PhoneVerifyOptions = {},
): Promise<PhoneVerifyResult> {
  return timeVerification(options.onProgress, async (runId) => ({
    ...await verifyDevice(android, config, ctx, options),
    runId,
  }));
}

/**
 * Parallel flow sharding: run a suite of Maestro flows across up to `concurrency` leased cloud phones
 * (one flow per phone), with failure isolation, guaranteed teardown, cost visibility, and a merged report.
 */
export async function phoneShard(
  config: PhoneConfig | AgenthaulConfig,
  ctx: Ctx,
  options: PhoneShardOptions = {},
): Promise<PhoneShardResult> {
  return shardDeviceFlows(android, config, ctx, options);
}
