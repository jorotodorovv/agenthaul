import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import {
  type AgenthaulConfig,
  type Ctx,
  estimateUnits,
  errorMessage,
  jobSummary,
  localSink,
  log,
  type Machine,
  type ProviderBudget,
  type Published,
  publishPrReport,
  type Sink,
  throwIfAborted,
  upload,
  type Artifact,
  type UsageConfig,
} from "./host.js";
import type { PhoneConfig } from "./config.js";
import type { DevicePlatform, MobileDevice } from "./platform.js";
import { resolveNamedSnapshot } from "./lifecycle/snapshot-library.js";
import { verifyDevice, type PhoneVerifyOptions, type PhoneVerifyResult } from "./pool/verify.js";
import type { Phone } from "./android/device.js";
import type { PhoneShot } from "./types.js";

/** Default maximum number of concurrent cloud phones for sharded runs. */
export const DEFAULT_SHARD_CONCURRENCY = 4;

/** Hard upper bound on concurrent sharded phones to prevent accidental unbounded fan-out. */
export const MAX_SHARD_CONCURRENCY = 32;

export interface ShardWorkerContext {
  /** 0-based index of this item in the input array. */
  index: number;
  /** 0-based worker slot index (`0 .. concurrency - 1`). */
  shardIndex: number;
  /** Per-leg abort signal (aborts on per-leg timeout OR suite cancellation). */
  signal: AbortSignal;
}

export interface ShardWorkOptions {
  /** Maximum number of legs running concurrently (1..MAX_SHARD_CONCURRENCY). */
  concurrency: number;
  /** Optional per-leg timeout in milliseconds. Timed-out legs fail in isolation without cancelling siblings. */
  legTimeoutMs?: number;
  /** Optional suite-wide abort signal. Cancels in-flight legs and skips queued legs. */
  signal?: AbortSignal;
  /** Optional callback when a leg starts. */
  onLegStart?: (index: number, shardIndex: number) => void;
  /** Optional callback when a leg finishes (pass, fail, timeout, or cancel). */
  onLegEnd?: (index: number, ok: boolean) => void;
}

export interface ShardWorkOutcome<T, R> {
  item: T;
  index: number;
  ok: boolean;
  value?: R;
  error?: string;
  durationMs: number;
  timedOut?: boolean;
  cancelled?: boolean;
}

/**
 * Validate and normalize a concurrency cap. Throws on invalid values so fan-out is always bounded.
 */
export function normalizeConcurrency(concurrency: number | undefined): number {
  const value = concurrency ?? DEFAULT_SHARD_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid concurrency "${value}" (expected a positive integer between 1 and ${MAX_SHARD_CONCURRENCY}).`);
  }
  if (value > MAX_SHARD_CONCURRENCY) {
    throw new Error(`Concurrency ${value} exceeds maximum allowed cap (${MAX_SHARD_CONCURRENCY}).`);
  }
  return value;
}

/**
 * Generic concurrency-capped sharding orchestrator.
 *
 * Runs `worker` once per item in `items` with at most `options.concurrency` active legs at a time:
 * - Failure isolation: a throwing or timed-out leg fails only itself; sibling legs continue.
 * - Cancellation: when `options.signal` aborts, every in-flight leg receives an aborted signal,
 *   queued legs are marked cancelled, and `shardWork` waits for all in-flight legs to finish
 *   their teardown before returning.
 */
export async function shardWork<T, R>(
  items: readonly T[],
  worker: (item: T, ctx: ShardWorkerContext) => Promise<R>,
  options: ShardWorkOptions,
): Promise<ShardWorkOutcome<T, R>[]> {
  const concurrency = normalizeConcurrency(options.concurrency);
  const results = new Array<ShardWorkOutcome<T, R>>(items.length);
  if (items.length === 0) return results;

  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  const runWorker = async (shardIndex: number): Promise<void> => {
    for (;;) {
      const index = nextIndex++;
      if (index >= items.length) return;
      const item = items[index] as T;

      if (options.signal?.aborted) {
        results[index] = {
          item,
          index,
          ok: false,
          durationMs: 0,
          cancelled: true,
          error: "Cancelled before start.",
        };
        options.onLegEnd?.(index, false);
        continue;
      }

      const legController = new AbortController();
      let timedOut = false;

      const onSuiteAbort = () => {
        legController.abort(options.signal?.reason ?? new Error("Sharded run cancelled."));
      };
      if (options.signal) {
        options.signal.addEventListener("abort", onSuiteAbort, { once: true });
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (options.legTimeoutMs !== undefined && options.legTimeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          legController.abort(new Error(`Leg timed out after ${options.legTimeoutMs}ms.`));
        }, options.legTimeoutMs);
        timer.unref?.();
      }

      const started = Date.now();
      options.onLegStart?.(index, shardIndex);
      try {
        const value = await worker(item, { index, shardIndex, signal: legController.signal });
        const durationMs = Math.max(0, Date.now() - started);
        results[index] = { item, index, ok: true, value, durationMs };
        options.onLegEnd?.(index, true);
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - started);
        const cancelled = Boolean(options.signal?.aborted) && !timedOut;
        const message = timedOut
          ? `Timed out after ${options.legTimeoutMs}ms.`
          : cancelled
            ? "Cancelled."
            : errorMessage(err);
        results[index] = {
          item,
          index,
          ok: false,
          durationMs,
          ...(timedOut ? { timedOut: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          error: message,
        };
        options.onLegEnd?.(index, false);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onSuiteAbort);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_, shardIndex) => runWorker(shardIndex)));
  return results;
}

/**
 * Discover Maestro flow files to shard.
 * - When `flows` is provided, resolves each explicit flow file relative to `root`.
 * - Otherwise inspects `target` (defaulting to `.maestro`): a single YAML file returns `[file]`,
 *   while a directory returns its sorted top-level `*.yaml` / `*.yml` files (matching `packFlows`).
 */
export function discoverMaestroFlows(root: string, target?: string, flows?: readonly string[]): string[] {
  if (flows?.length) {
    return flows.map((flow) => {
      const abs = resolve(root, flow);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        throw new Error(`Maestro flow file not found: ${flow}`);
      }
      return relative(root, abs) || flow;
    });
  }

  const targetPath = target ?? ".maestro";
  const abs = resolve(root, targetPath);
  if (!existsSync(abs)) {
    throw new Error(`Maestro flow path not found: ${targetPath}`);
  }
  const stat = statSync(abs);
  if (stat.isFile()) {
    return [relative(root, abs) || targetPath];
  }
  if (!stat.isDirectory()) {
    throw new Error(`Maestro flow path is neither a file nor a directory: ${targetPath}`);
  }

  const discovered = readdirSync(abs)
    .filter((name) => /\.ya?ml$/i.test(name))
    .map((name) => join(abs, name))
    .filter((full) => statSync(full).isFile())
    .sort()
    .map((full) => relative(root, full));

  if (discovered.length === 0) {
    throw new Error(`No Maestro flow YAML files found in ${targetPath}.`);
  }
  return discovered;
}

export interface ShardLegResult {
  /** Flow path or shard item identifier. */
  id: string;
  ok: boolean;
  durationMs: number;
  provider: string;
  /** Cloud phone / box machine ID this leg ran on, when acquired. */
  machineId?: string;
  outDir: string;
  maestro?: { code: number | null; files: string[] };
  logcat?: { text: string; hits: string[] };
  shots: PhoneShot[];
  published?: Published[];
  error?: string;
  timedOut?: boolean;
  cancelled?: boolean;
}

export interface ShardCostSummary {
  provider: string;
  /** Total billed machine-minutes summed across all legs. */
  totalBilledMinutes: number;
  /** Total phone-hours summed across all legs. */
  totalPhoneHours: number;
  /** Estimated vCPU-hours when the provider budget defines `vcpus`. */
  vcpuHours?: number;
  /** Estimated USD cost when the provider budget defines `usdPerHour`. */
  estimatedUsd?: number;
  /** Total wall-clock duration of the sharded run in milliseconds. */
  wallClockMs: number;
}

export interface PhoneShardResult {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  cancelled: number;
  concurrency: number;
  snapshot?: string;
  wallClockMs: number;
  outDir: string;
  legs: ShardLegResult[];
  cost: ShardCostSummary;
  reportMarkdown: string;
  published?: Published[];
  prCommentUrl?: string;
  prArtifactUrl?: string;
}

export interface PhoneShardOptions<D extends MobileDevice = Phone> {
  /** Maestro flow directory or single flow file (relative to repo root). Default `phone.maestro.dir` or `.maestro`. */
  flow?: string;
  /** Explicit list of Maestro flow files to shard (overrides directory discovery). */
  flows?: readonly string[];
  /** Maximum concurrent cloud phones. Default `4` (capped at `32`). */
  concurrency?: number;
  /**
   * Optional named snapshot to restore on every leg (`<name>` or `<name>@<version>`, e.g. `logged-in` or `logged-in@2`).
   * Resolved and pinned to a single version before launching legs so every leg starts from identical device state.
   */
  snapshot?: string;
  /** Optional per-leg timeout in milliseconds. Timed-out legs fail in isolation. */
  legTimeoutMs?: number;
  /** Pull request number to comment the merged report on. */
  pr?: number;
  /** Sink name from `sinks` (defaults to `"default"` when `pr` is set). */
  sink?: string;
  /** Markdown report title. Default `"Phone Shard Report"`. */
  title?: string;
  /** Upload prefix when publishing. Default `pr-<n>` when `pr` is set, else `"uploads"`. */
  prefix?: string;
  /** Substrings in React Native logcat that fail a leg. */
  failOn?: readonly string[];
  /** Local output directory for per-leg screenshots and artifacts. Default: a temporary directory. */
  out?: string;
  /** Skip `phone.prepare` hook even when configured. Default false. */
  skipPrepare?: boolean;
  /** Optional key-value arguments forwarded to `phone.prepare(phone, { ...ctx, args })`. */
  args?: Record<string, string>;
  /** Sinks map used when `config` is a `PhoneConfig` instead of an `AgenthaulConfig`. */
  sinks?: Record<string, Sink>;
  /** Usage config used for cost estimation when `config` is a `PhoneConfig`. */
  usage?: UsageConfig;
  /** Optional progress callback. */
  onProgress?: (message: string) => void;
  /** Abort the entire sharded run and tear down all leased phones. */
  signal?: AbortSignal;
  /** Called as soon as any leg acquires an ephemeral machine. */
  onMachine?: (machine: Machine) => void;
  /**
   * Optional custom per-leg runner (defaults to `verifyDevice` for Maestro flows).
   * Enables non-Maestro drivers and deterministic unit testing.
   */
  runLeg?: (
    flow: string,
    legConfig: PhoneConfig,
    ctx: Ctx,
    legOptions: PhoneVerifyOptions<D>,
  ) => Promise<PhoneVerifyResult>;
}

function sanitizeLegDir(flow: string, index: number): string {
  const stem = basename(flow).replace(/\.ya?ml$/i, "");
  const clean = stem.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${String(index + 1).padStart(2, "0")}-${clean || "flow"}`;
}

function resolveShardInputs(
  config: PhoneConfig | AgenthaulConfig,
  optionsSinks?: Record<string, Sink>,
  optionsUsage?: UsageConfig,
): { phoneConfig: PhoneConfig; sinks: Record<string, Sink> | undefined; usage: UsageConfig | undefined } {
  if ("machine" in config) {
    return { phoneConfig: config, sinks: optionsSinks, usage: optionsUsage };
  }
  if (!config.phone) {
    throw new Error("Missing phone config (phone: {...} in agenthaul.config.ts).");
  }
  return {
    phoneConfig: config.phone,
    sinks: optionsSinks ?? config.sinks,
    usage: optionsUsage ?? config.usage,
  };
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/**
 * Format a merged Markdown report for a sharded phone run:
 * summary stats, cost visibility, and per-flow pass/fail, duration, phone/box ID, and evidence links.
 */
export function formatShardReport(
  result: Omit<PhoneShardResult, "reportMarkdown">,
  title = "Phone Shard Report",
): string {
  const lines: string[] = [];
  const statusIcon = result.ok ? "PASS" : "FAIL";
  lines.push(`### ${title} (${statusIcon})`);
  lines.push("");

  const summaryParts = [
    `**${result.passed}/${result.total}** passed`,
    result.failed > 0 ? `**${result.failed}** failed` : undefined,
    result.cancelled > 0 ? `**${result.cancelled}** cancelled` : undefined,
    `wall-clock **${formatMs(result.wallClockMs)}**`,
    `billed **${result.cost.totalBilledMinutes.toFixed(2)}m** (${result.cost.provider})`,
    result.cost.estimatedUsd !== undefined ? `est. **$${result.cost.estimatedUsd.toFixed(4)}**` : undefined,
    result.cost.vcpuHours !== undefined ? `**${result.cost.vcpuHours.toFixed(3)} vCPU-h**` : undefined,
    result.snapshot ? `snapshot \`${result.snapshot}\`` : undefined,
    `concurrency **${result.concurrency}**`,
  ].filter(Boolean);
  lines.push(summaryParts.join(" · "));
  lines.push("");

  lines.push("| Flow | Status | Duration | Phone | Evidence | Notes |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const leg of result.legs) {
    const status = leg.ok ? "PASS" : leg.timedOut ? "TIMEOUT" : leg.cancelled ? "CANCELLED" : "FAIL";
    const phone = leg.machineId ? `\`${escapeCell(leg.machineId)}\`` : "-";
    let evidence = "-";
    if (leg.published?.length) {
      evidence = leg.published
        .map((p, i) => `[${escapeCell(p.description ?? `shot-${i + 1}`)}](${p.url})`)
        .join(", ");
    } else if (leg.shots.length > 0) {
      evidence = `${leg.shots.length} screenshot(s)`;
    }
    const notes = leg.error ? escapeCell(leg.error) : "-";
    lines.push(
      `| \`${escapeCell(leg.id)}\` | ${status} | ${formatMs(leg.durationMs)} | ${phone} | ${evidence} | ${notes} |`,
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Shard a suite of Maestro flows across up to `concurrency` parallel cloud phones,
 * one flow per phone, with failure isolation, guaranteed teardown, cost visibility,
 * and a merged report.
 */
export async function shardDeviceFlows<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  config: PhoneConfig | AgenthaulConfig,
  ctx: Ctx,
  options: PhoneShardOptions<D> = {},
): Promise<PhoneShardResult> {
  const { signal } = options;
  throwIfAborted(signal);

  const { phoneConfig, sinks, usage } = resolveShardInputs(config, options.sinks, options.usage);
  const concurrency = normalizeConcurrency(options.concurrency);
  const flows = discoverMaestroFlows(ctx.root, options.flow ?? phoneConfig.maestro?.dir, options.flows);

  const wantPublish = options.pr !== undefined || options.sink !== undefined;
  let sink: Sink | undefined;
  if (wantPublish) {
    const sinkName = options.sink ?? "default";
    sink = sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
    if (!sink) throw new Error(`No sink named ${sinkName} in the config.`);
  }

  const outDir = options.out ? resolve(options.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-shard-"));
  mkdirSync(outDir, { recursive: true });

  // Resolve and pin a named snapshot once up front on the real verify path so every leg
  // restores the exact same version (and missing/quarantined snapshots fail fast before booting VMs).
  let pinnedSnapshot = options.snapshot;
  if (options.snapshot && !options.runLeg) {
    const resolved = resolveNamedSnapshot(phoneConfig, ctx, options.snapshot);
    pinnedSnapshot = `${resolved.name}@${resolved.version}`;
  }

  const providerName = phoneConfig.machine.provider.name;
  const providerBudget: ProviderBudget | undefined = usage?.budgets?.[providerName];
  const runLegFn = options.runLeg ?? ((_flow, legCfg, legCtx, legOpts) => verifyDevice(platform, legCfg, legCtx, legOpts));

  options.onProgress?.(`Sharding ${flows.length} flow(s) across up to ${Math.min(concurrency, flows.length)} phone(s)...`);
  const suiteStarted = Date.now();

  const acquiredMachineIds = new Map<number, string>();

  const outcomes = await shardWork(
    flows,
    async (flow, workerCtx) => {
      const legOutDir = join(outDir, sanitizeLegDir(flow, workerCtx.index));
      mkdirSync(legOutDir, { recursive: true });

      const legOptions: PhoneVerifyOptions<D> = {
        flow,
        out: legOutDir,
        ...(pinnedSnapshot !== undefined ? { snapshot: pinnedSnapshot } : {}),
        ...(options.failOn !== undefined ? { failOn: options.failOn } : {}),
        ...(options.skipPrepare !== undefined ? { skipPrepare: options.skipPrepare } : {}),
        ...(options.args !== undefined ? { args: options.args } : {}),
        signal: workerCtx.signal,
        onMachine: (machine) => {
          acquiredMachineIds.set(workerCtx.index, machine.id);
          options.onMachine?.(machine);
        },
        ...(options.onProgress
          ? { onProgress: (msg: string) => options.onProgress?.(`[${flow}] ${msg}`) }
          : {}),
      };

      const started = Date.now();
      const res = await runLegFn(flow, phoneConfig, ctx, legOptions);
      const durationMs = Math.max(0, Date.now() - started);
      const machineId = acquiredMachineIds.get(workerCtx.index) ?? res.machineId;
      let published: Published[] | undefined = res.published;
      if (sink && res.shots.length > 0 && !published) {
        const artifacts: Artifact[] = res.shots.map((s) => ({
          file: s.path,
          ...(s.caption !== undefined ? { description: s.caption } : {}),
        }));
        const basePrefix = options.prefix ?? (options.pr !== undefined ? `pr-${options.pr}` : "uploads");
        const legPrefix = `${basePrefix}/${sanitizeLegDir(flow, workerCtx.index)}`;
        published = await upload(
          sink,
          artifacts,
          legPrefix,
          options.pr !== undefined ? { pr: options.pr } : undefined,
        );
      }
      const leg: ShardLegResult = {
        id: flow,
        ok: res.ok,
        durationMs,
        provider: providerName,
        ...(machineId !== undefined ? { machineId } : {}),
        outDir: res.outDir,
        ...(res.maestro !== undefined ? { maestro: res.maestro } : {}),
        ...(res.logcat !== undefined ? { logcat: res.logcat } : {}),
        shots: res.shots,
        ...(published !== undefined ? { published } : {}),
        ...(res.error !== undefined ? { error: res.error } : {}),
      };
      return leg;
    },
    {
      concurrency,
      ...(options.legTimeoutMs !== undefined ? { legTimeoutMs: options.legTimeoutMs } : {}),
      ...(signal !== undefined ? { signal } : {}),
      onLegStart: (index, shardIndex) => {
        options.onProgress?.(`Starting flow ${index + 1}/${flows.length} on shard #${shardIndex + 1}: ${flows[index]}`);
      },
      onLegEnd: (index, ok) => {
        options.onProgress?.(`Finished flow ${index + 1}/${flows.length} (${ok ? "pass" : "fail"}): ${flows[index]}`);
      },
    },
  );

  const wallClockMs = Math.max(0, Date.now() - suiteStarted);

  const legs: ShardLegResult[] = outcomes.map((outcome, index) => {
    if (outcome.ok && outcome.value) {
      return outcome.value;
    }
    const machineId = acquiredMachineIds.get(index);
    return {
      id: outcome.item,
      ok: false,
      durationMs: outcome.durationMs,
      provider: providerName,
      ...(machineId !== undefined ? { machineId } : {}),
      outDir: join(outDir, sanitizeLegDir(outcome.item, index)),
      shots: [],
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.timedOut ? { timedOut: true } : {}),
      ...(outcome.cancelled ? { cancelled: true } : {}),
    };
  });

  // Aggregate cost across all legs using the existing usage ledger estimator.
  let totalBilledMinutes = 0;
  let totalPhoneHours = 0;
  let vcpuHoursSum = 0;
  let hasVcpuHours = false;
  let estimatedUsdSum = 0;
  let hasEstimatedUsd = false;

  for (const leg of legs) {
    if (leg.durationMs <= 0) continue;
    const units = estimateUnits(providerName, "phone", leg.durationMs, providerBudget);
    totalBilledMinutes += units.machineMinutes;
    totalPhoneHours += units.phoneHours;
    if (units.vcpuHours !== undefined) {
      vcpuHoursSum += units.vcpuHours;
      hasVcpuHours = true;
    }
    if (units.estimatedUsd !== undefined) {
      estimatedUsdSum += units.estimatedUsd;
      hasEstimatedUsd = true;
    }
  }

  const cost: ShardCostSummary = {
    provider: providerName,
    totalBilledMinutes: roundTo(totalBilledMinutes, 4),
    totalPhoneHours: roundTo(totalPhoneHours, 6),
    ...(hasVcpuHours ? { vcpuHours: roundTo(vcpuHoursSum, 6) } : {}),
    ...(hasEstimatedUsd ? { estimatedUsd: roundTo(estimatedUsdSum, 6) } : {}),
    wallClockMs,
  };

  const passed = legs.filter((l) => l.ok).length;
  const cancelledCount = legs.filter((l) => l.cancelled).length;
  const failed = legs.length - passed - cancelledCount;
  const allPublished = legs.flatMap((l) => l.published ?? []);

  const baseResult: Omit<PhoneShardResult, "reportMarkdown"> = {
    ok: passed === legs.length && legs.length > 0,
    total: legs.length,
    passed,
    failed,
    cancelled: cancelledCount,
    concurrency: Math.min(concurrency, flows.length),
    ...(pinnedSnapshot !== undefined ? { snapshot: pinnedSnapshot } : {}),
    wallClockMs,
    outDir,
    legs,
    cost,
    ...(allPublished.length > 0 ? { published: allPublished } : {}),
  };

  const title = options.title ?? "Phone Shard Report";
  const reportMarkdown = formatShardReport(baseResult, title);

  let prCommentUrl: string | undefined;
  let prArtifactUrl: string | undefined;
  if (sink && options.pr !== undefined && !signal?.aborted) {
    const report = await publishPrReport(sink, {
      pr: options.pr,
      body: reportMarkdown,
      title,
    });
    if (report.kind === "artifact") {
      prArtifactUrl = report.url;
      log(`Published PR artifact: ${prArtifactUrl}`);
    } else {
      prCommentUrl = report.url;
      log(`Commented: ${prCommentUrl}`);
    }
  }
  if (jobSummary(reportMarkdown)) log("Added to the GitHub job summary.");

  return {
    ...baseResult,
    reportMarkdown,
    ...(prCommentUrl !== undefined ? { prCommentUrl } : {}),
    ...(prArtifactUrl !== undefined ? { prArtifactUrl } : {}),
  };
}
