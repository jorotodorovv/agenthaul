import { z } from "zod";
import type { Phone } from "./android/device.js";
import type { Provider } from "../shared/sdk/provider.js";
import { matrixSchema, type PhoneConfig as PhoneOptions } from "../shared/sdk/phone.js";

export { matrixSchema, type DeviceProfile } from "../shared/sdk/phone.js";

export type PhoneConfig = PhoneOptions<Provider, Phone>;

export function phoneConfigSchema<M extends z.ZodType, H extends z.ZodType>(machine: M, hook: H) {
  return z.strictObject({
    machine,
    matrix: matrixSchema.optional(),
    typeEnvAllowlist: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected an environment variable name")).optional(),
    avd: z.string().optional(),
    sdkDir: z.string().optional(),
    user: z.string().optional(),
    quickBoot: z.union([z.string().min(1), z.literal(false)]).optional(),
    quickBootTimeoutSeconds: z.number().int().positive().optional(),
    quickBootMinThroughputMBps: z.union([z.number().positive(), z.literal(false)]).optional(),
    bootTimeoutSeconds: z.number().int().positive().optional(),
    expoGo: z.strictObject({ sdk: hook }).optional(),
    logcatFilter: z.string().optional(),
    reuse: z
      .strictObject({
        maxLifetimeMinutes: z.number().positive().optional(),
        idleTimeoutMinutes: z.number().positive().optional(),
        maxReuses: z.number().int().positive().optional(),
        clearPackages: z.array(z.string().min(1)).optional(),
      })
      .optional(),
    prepare: hook.optional(),
    maestro: z
      .strictObject({
        dir: z.string().optional(),
        version: z.string().optional(),
        appId: z.string().optional(),
        env: hook.optional(),
      })
      .optional(),
    snapshots: z
      .strictObject({
        maxVersions: z.number().int().positive().optional(),
        validate: z.boolean().optional(),
      })
      .optional(),
    image: z
      .strictObject({
        snapshot: z.string().min(1),
        label: hook,
        autoRebuild: z.boolean().optional(),
        expoSdk: hook.optional(),
        warm: hook.optional(),
        reuse: hook.optional(),
        validate: z.boolean().optional(),
        ramMb: z.number().int().min(1024).optional(),
        recovery: z
          .strictObject({
            quarantineThreshold: z.number().int().positive().optional(),
            maxAutoRebuilds: z.number().int().positive().optional(),
            rebuildCooldownMinutes: z.number().positive().optional(),
          })
          .optional(),
      })
      .optional(),
  });
}
