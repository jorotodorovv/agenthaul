import type { Machine, MachinePreflightEstimate, UsageConfig } from "./host.js";
import { z } from "zod";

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
