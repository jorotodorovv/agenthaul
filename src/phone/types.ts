import type { Machine, MachinePreflightEstimate, UsageConfig } from "./host.js";
import { z } from "zod";

export type * from "../shared/sdk/device.js";

/** Default maximum number of concurrent cloud phones for sharded runs. */
export const DEFAULT_SHARD_CONCURRENCY = 4;

/** Hard upper bound on concurrent sharded phones to prevent accidental unbounded fan-out. */
export const MAX_SHARD_CONCURRENCY = 32;

export const PhoneActStepSchema = z
  .discriminatedUnion("action", [
    z.object({ action: z.literal("install"), path: z.string().min(1).describe("Local path to an APK file (relative to repo root or absolute).") }),
    z.object({
      action: z.literal("open"),
      url: z.string().min(1).optional().describe("URL (deep link, https://, exp://), package name, or package/activity component."),
      app: z.string().min(1).optional().describe("Android package name to launch or open the URL in."),
      browser: z.boolean().optional(),
    }),
    z.object({
      action: z.literal("tap"),
      label: z.string().min(1),
      nth: z.number().int().positive().optional(),
      retries: z.number().int().positive().optional(),
      delayMs: z.number().int().positive().optional(),
    }),
    z.object({ action: z.literal("type"), text: z.string() }),
    z.object({ action: z.literal("typeEnv"), name: z.string().min(1).describe("Exact variable name listed in phone.typeEnvAllowlist.") }),
    z.object({ action: z.literal("wait"), ms: z.number().int().min(0).max(300_000) }),
    z.object({ action: z.literal("adb"), args: z.array(z.string()).min(1), timeoutMs: z.number().int().positive().optional() }),
    z.object({ action: z.literal("ui") }),
    z.object({ action: z.literal("shot"), path: z.string().min(1).optional(), caption: z.string().optional() }),
  ])
  .refine((step) => step.action !== "open" || Boolean(step.url || step.app), { message: 'open step requires "url" or "app".' });

export interface PhoneUpOptions {
  /** Skip `config.prepare` even if configured. Default false. */
  skipPrepare?: boolean;
  /** Optional key-value arguments passed to `config.prepare(phone, { ...ctx, args })`. */
  args?: Record<string, string>;
  /** Abort startup early and destroy any acquired VM. */
  signal?: AbortSignal;
  /** Called as soon as an ephemeral machine is acquired (including any image-builder VM), so callers can clean it up on shutdown. */
  onMachine?: (machine: Machine) => void;
  /** Optional extra labels attached to the newly acquired ephemeral VM. */
  labels?: Record<string, string>;
  /** Optional hard lifetime override in minutes (capped by config when lower). */
  lifetimeMinutes?: number;
  /** Optional named snapshot to restore (`<name>` or `<name>@<version>`, e.g. `logged-in` or `logged-in@2`). */
  snapshot?: string;
  /** Optional preflight cost estimate to persist alongside actuals in the usage ledger. */
  preflight?: MachinePreflightEstimate;
  /** Optional usage policy carried into fallback cost preflight recalculation. */
  usage?: UsageConfig;
  /** Explicit cost approval (`--yes` / `--approve-cost`). */
  approveCost?: boolean;
}
