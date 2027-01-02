import { z } from "zod";
import type { Ctx, MachineSpec } from "./host.js";
import type { Phone } from "./android/device.js";
import type { MobileDevice } from "./platform.js";

const screen = z.strictObject({
  width: z.int().positive(),
  height: z.int().positive(),
  density: z.int().min(72),
});

export interface DeviceProfile {
  apiLevel?: number;
  screen?: z.infer<typeof screen>;
  locale?: string;
  fontScale?: number;
}

type Capture = (device: MobileDevice, ctx: Ctx & {
  flow: string;
  profile: DeviceProfile;
  outDir: string;
  signal: AbortSignal;
}) => Promise<readonly string[]>;

export const matrixSchema = z.strictObject({
  apiLevels: z.array(z.int().positive()).min(1).readonly().exactOptional(),
  screens: z.array(screen).min(1).readonly().exactOptional(),
  locales: z.array(z.string().transform((value, ctx) => {
    try {
      return new Intl.Locale(value).toString();
    } catch {
      ctx.addIssue({ code: "custom", message: "Expected a BCP 47 locale" });
      return z.NEVER;
    }
  })).min(1).readonly().exactOptional(),
  fontScales: z.array(z.number().positive()).min(1).readonly().exactOptional(),
  snapshot: z.string().min(1).exactOptional(),
  flows: z.array(z.string().min(1)).min(1).readonly().exactOptional(),
  full: z.boolean().exactOptional(),
  capture: z.custom<Capture>((v) => typeof v === "function", "Expected a capture function").exactOptional(),
}).refine((m) => m.apiLevels || m.screens || m.locales || m.fontScales, "Set at least one device axis");

export interface PhoneConfig {
  /** Opt-in phone shard matrix. By default run the first flow across all configured profiles. */
  matrix?: z.infer<typeof matrixSchema>;
  machine: MachineSpec;
  /** Exact local variable names allowed for phone type-env and typeEnv actions. Defaults to none. */
  typeEnvAllowlist?: readonly string[];
  /** AVD name in the image. Default `agenthaul_pixel`. */
  avd?: string;
  /** Android SDK on the machine. Default `/home/ubuntu/Android/Sdk`. */
  sdkDir?: string;
  /** Linux user the emulator runs as. Default `ubuntu`. */
  user?: string;
  /** Quick Boot snapshot saved in the image, or `false` to skip Quick Boot and cold boot directly. Default `ready`. */
  quickBoot?: string | false;
  /** Seconds to wait for Quick Boot before falling back to cold boot. Default `60`. */
  quickBootTimeoutSeconds?: number;
  /**
   * Minimum sequential read throughput in MB/s on `ram.bin` required before launching Quick Boot,
   * or `false` to disable pre-launch cold-storage gating. Default `64`.
   */
  quickBootMinThroughputMBps?: number | false;
  /** Seconds to wait for a cold boot before failing. Default `300`. */
  bootTimeoutSeconds?: number;
  /** Expo Go: keep the phone's Expo Go on the app's Expo SDK major version. */
  expoGo?: { sdk: (ctx: Ctx) => string | undefined };
  /** Default `adb logcat -s` filter spec (e.g. `"MyApp:D *:E"`, or `""` for all logs). Default `"ReactNativeJS:V"`. */
  logcatFilter?: string;
  /**
   * Optional settings for opt-in reuse of a healthy running phone across related verifications
   * (`phone verify --reuse-phone` / `--phone <id>`, or MCP `reusePhone` / `phoneId`).
   * Disposable per-run VMs remain the default unless opted in.
   */
  reuse?: {
    /** Hard ceiling in minutes for a pooled reusable phone VM lifetime. Default `45` (capped by `machine.lifetimeMinutes`). */
    maxLifetimeMinutes?: number;
    /** Idle timeout in minutes after which an unused pooled phone is retired and destroyed. Default `15`. */
    idleTimeoutMinutes?: number;
    /** Maximum number of verifications executed on one pooled phone before retiring it. Default `10`. */
    maxReuses?: number;
    /** Extra Android package names cleared (`pm clear`) between reused verifications. */
    clearPackages?: string[];
  };
  /**
   * Optional hook run after the phone boots and Expo Go is ensured (e.g. open an app URL,
   * dismiss onboarding, or sign in). Skipped when `skipPrepare` / `--no-prepare` is set.
   */
  prepare?: (phone: Phone, ctx: Ctx & { args?: Record<string, string> }) => Promise<void> | void;
  maestro?: {
    /** Flows directory, relative to the repo root. Default `.maestro`. */
    dir?: string;
    /** Maestro CLI version to install when the image lacks it. Default `2.13.0`. */
    version?: string;
    /** App id passed as `APP_ID`. Default Expo Go's `host.exp.exponent`. */
    appId?: string;
    /** Extra `-e KEY=VALUE` variables for a run; `flows` are the flow files' contents. */
    env?: (ctx: Ctx & { flows: string }) => Promise<Record<string, string>> | Record<string, string>;
  };
  /** Named, versioned emulator snapshot library settings. */
  snapshots?: {
    /** Maximum versions to keep per snapshot name (oldest are pruned automatically). Default `3`. */
    maxVersions?: number;
    /** Validate newly captured snapshots on a fresh VM before marking them healthy. Default `true`. */
    validate?: boolean;
  };
  image?: {
    /** Snapshot slug to build and boot from. */
    snapshot: string;
    /** What the image was built from (Expo SDK, lockfile hash...). A different label means stale. */
    label: (ctx: Ctx) => string;
    /** Rebuild automatically on `phone up` when the label differs. Default false. */
    autoRebuild?: boolean;
    /** Expo SDK version (`58.0.0`) for the image's Expo Go. */
    expoSdk?: (ctx: Ctx) => string;
    /**
     * Extra step on the image builder after the phone is set up, e.g. warming package caches:
     * `files` are uploaded first (remote absolute path → bytes), then `script` runs as the phone user.
     */
    warm?: (ctx: Ctx) => { script: string; files?: Record<string, Uint8Array> } | undefined;
    /**
     * Whether a rebuild may start from the current image and only re-run `warm` (fast), given its
     * label and the wanted one. Default: never (always build from plain Ubuntu).
     */
    reuse?: (currentLabel: string, wantLabel: string) => boolean;
    /** Validate a newly built snapshot on a fresh VM (Quick Boot + cold boot + Expo Go) before promoting. Default `true`. */
    validate?: boolean;
    /** Guest Android emulator RAM in MiB when building the image (sets `ANDROID_RAM_MB`). Default `2048`. */
    ramMb?: number;
    /** Quarantine and bounded auto-recovery limits for repeatedly failing Quick Boot snapshots. */
    recovery?: {
      /** Consecutive Quick Boot failures on the same snapshot ID before quarantining it. Default `2`. */
      quarantineThreshold?: number;
      /** Maximum automatic recovery rebuild attempts per failing snapshot ID. Default `2`. */
      maxAutoRebuilds?: number;
      /** Initial cooldown in minutes between failed automatic recovery rebuilds (doubles on failure, capped at 60m). Default `15`. */
      rebuildCooldownMinutes?: number;
    };
  };
}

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
