import type { DevicePlatform } from "../platform.js";
import { ensureImage } from "../lifecycle/image.js";
import type { Ctx } from "../host.js";
import type { PhoneConfig } from "../config.js";
import type { PoolCriteria } from "../pool/types.js";
import { normalizeExpoSdk } from "./expo.js";
import { phoneDefaults } from "../defaults.js";
import { projectIsolationKey } from "../pool/ledger.js";
import { Phone } from "./device.js";

export const android: DevicePlatform<Phone> = {
  create: (machine, config, ctx) => new Phone(machine, config, ctx),
  ensureImage,
  poolCriteria,
  prepare: (config, phone, ctx) => config.prepare?.(phone, ctx),
};

/** Build the compatibility fingerprint for pooling reusable phones, matching `phoneUp`'s source precedence. */
export function poolCriteria(config: PhoneConfig, ctx: Ctx, scope = "default", snapshotSlugOverride?: string): PoolCriteria {
  const { avd } = phoneDefaults(config);
  const expo = normalizeExpoSdk(config.expoGo?.sdk(ctx));
  const explicitFrom = "from" in config.machine ? config.machine.from : undefined;
  return {
    projectKey: projectIsolationKey(ctx.root),
    scope: scope.trim() || "default",
    provider: config.machine.provider.name,
    avd,
    snapshotSlug: snapshotSlugOverride ?? explicitFrom ?? config.image?.snapshot ?? "",
    expoSdk: expo?.major ?? "",
  };
}
