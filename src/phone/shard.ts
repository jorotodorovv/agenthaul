import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import {
  type AgenthaulConfig,
  type Ctx,
  collapseSessions,
  defaultLedgerPath,
  estimateUnits,
  errorMessage,
  type ExpiredJobUnit,
  isDatabase,
  type JobStore,
  jobSummary,
  log,
  openJobStore,
  type ProviderBudget,
  type Published,
  publishPrReport,
  raceAbort,
  readUsageLedger,
  resolveLedgerPath,
  sleepAbortable,
  throwIfAborted,
  upload,
  withDisposalDrain,
  type Artifact,
  type UsageConfig,
} from "./host.js";
import { matrixSchema, type DeviceProfile, type PhoneConfig } from "./config.js";
import type { DevicePlatform, MobileDevice } from "./platform.js";
import { isPreTestBootFailure } from "./lifecycle/session.js";
import { resolveNamedSnapshot } from "./lifecycle/snapshot-library.js";
import { resolvePhoneInputs, verifyDevice, type PhoneVerifyOptions, type PhoneVerifyResult } from "./pool/verify.js";
import { timeVerification } from "./timing/stages.js";
import type { Phone } from "./android/device.js";
import { DEFAULT_SHARD_CONCURRENCY, MAX_SHARD_CONCURRENCY, type PhoneShot } from "./types.js";

export { DEFAULT_SHARD_CONCURRENCY, MAX_SHARD_CONCURRENCY };

/** Maximum per-leg timeout in milliseconds accepted by Node's `setTimeout` (signed 32-bit int max). */
const MAX_LEG_TIMEOUT_MS = 2_147_483_647;
const MAX_BOOT_RETRIES = 1;

function safeNotify(fn: () => void): void {
  try {
    fn();
  } catch {
    // Progress and lifecycle callback failures must never abort sharded execution or skip teardown.
  }
}

export interface ShardWorkerContext {
  /** 0-based index of this item in the input array. */
  index: number;
  /** 0-based worker slot index (`0 .. concurrency - 1`). */
  shardIndex: number;
  /** Per-leg abort signal (aborts on per-leg timeout, claim loss, OR suite cancellation). */
  signal: AbortSignal;
  /** Optional hook to attach opaque metadata (e.g. machine ID) to the durable claim while running. Returns `false` if claim ownership was lost. */
  setClaimMeta?: (meta: unknown) => boolean;
}

export interface DurableShardOptions {
  /** Durable SQLite job store instance. */
  store: JobStore;
  /** Stable run identifier; restarting with the same `runId` resumes unfinished legs without re-running completed ones. */
  runId: string;
  /** Claim TTL in milliseconds (default: 60_000). Automatically renewed while a leg is executing. */
  claimTtlMs?: number;
  /** Optional opaque owner label recorded on claims. */
  owner?: string;
  /** Optional function returning a stable identity key for each work item (validated on resume). */
  itemKey?: (item: unknown, index: number) => string;
  /** Optional callback invoked for each stale claim returned to `pending` (e.g. to reap leaked machines). */
  onExpiredClaim?: (expired: ExpiredJobUnit) => void | Promise<void>;
}

export interface ShardWorkOptions<R = unknown> {
  /** Maximum number of legs running concurrently (1..MAX_SHARD_CONCURRENCY). */
  concurrency: number;
  /** Optional per-leg timeout in milliseconds (`1..2147483647`). Timed-out legs fail in isolation without cancelling siblings. */
  legTimeoutMs?: number;
  /** Optional suite-wide abort signal. Cancels in-flight legs and skips queued legs. */
  signal?: AbortSignal;
  /** Optional durable SQLite job store configuration for crash-resume. */
  durable?: DurableShardOptions;
  /** Optional callback when a leg starts. */
  onLegStart?: (index: number, shardIndex: number) => void;
  /** Optional callback when a leg finishes (pass, fail, timeout, or cancel). */
  onLegEnd?: (index: number, ok: boolean, value?: R) => void;
  /** Optional callback invoked when a shard worker slot finishes all of its assigned legs. */
  onWorkerDone?: (shardIndex: number) => void;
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

function normalizeLegTimeoutMs(legTimeoutMs: number | undefined): number | undefined {
  if (legTimeoutMs === undefined) return undefined;
  if (!Number.isInteger(legTimeoutMs) || legTimeoutMs < 1 || legTimeoutMs > MAX_LEG_TIMEOUT_MS) {
    throw new Error(`Invalid legTimeoutMs "${legTimeoutMs}" (expected an integer between 1 and ${MAX_LEG_TIMEOUT_MS}).`);
  }
  return legTimeoutMs;
}

interface DurableLegPayload {
  index: number;
  itemKey: string;
}

interface DurableLegResult<R> {
  value?: R;
  durationMs: number;
}

const DEFAULT_SHARD_CLAIM_TTL_MS = 60_000;

function defaultItemKey(item: unknown): string {
  return typeof item === "string" ? item : JSON.stringify(item);
}

function hydrateTerminalOutcome<T, R>(
  item: T,
  index: number,
  unit: { state: string; result?: unknown; error?: string },
): ShardWorkOutcome<T, R> | undefined {
  if (unit.state === "done") {
    const stored = unit.result as DurableLegResult<R> | undefined;
    return {
      item,
      index,
      ok: true,
      ...(stored && "value" in stored ? { value: stored.value } : {}),
      durationMs: stored?.durationMs ?? 0,
    };
  }
  if (unit.state === "failed") {
    return {
      item,
      index,
      ok: false,
      durationMs: 0,
      ...(unit.error !== undefined ? { error: unit.error } : {}),
    };
  }
  return undefined;
}

/**
 * Generic concurrency-capped sharding orchestrator.
 *
 * Runs `worker` once per item in `items` with at most `options.concurrency` active legs at a time:
 * - Failure isolation: a throwing or timed-out leg fails only itself; sibling legs continue.
 * - Cancellation: when `options.signal` aborts, every in-flight leg receives an aborted signal,
 *   queued legs are marked cancelled, and `shardWork` waits for all in-flight legs to finish
 *   their teardown before returning.
 * - Crash-resume: when `options.durable` is provided, legs are persisted in the SQLite JobStore
 *   so restarting with the same `runId` resumes only unfinished legs without re-running completed ones.
 */
export async function shardWork<T, R>(
  items: readonly T[],
  worker: (item: T, ctx: ShardWorkerContext) => Promise<R>,
  options: ShardWorkOptions<R>,
): Promise<ShardWorkOutcome<T, R>[]> {
  const concurrency = normalizeConcurrency(options.concurrency);
  const legTimeoutMs = normalizeLegTimeoutMs(options.legTimeoutMs);
  const results = new Array<ShardWorkOutcome<T, R>>(items.length);
  if (items.length === 0) return results;

  const durable = options.durable;
  const claimTtlMs = durable?.claimTtlMs ?? DEFAULT_SHARD_CLAIM_TTL_MS;

  const expireDurable = async (): Promise<void> => {
    if (!durable) return;
    durable.store.expire({ queue: durable.runId });
    if (!durable.onExpiredClaim) return;
    const cleanups = durable.store.listCleanups(durable.runId);
    for (const cleanup of cleanups) {
      const unit = durable.store.get(cleanup.unitId);
      if (!unit) {
        durable.store.ackCleanup(cleanup.id);
        continue;
      }
      try {
        await durable.onExpiredClaim({
          cleanupId: cleanup.id,
          unit,
          previousClaimToken: cleanup.claimToken,
          ...(cleanup.claimOwner !== undefined ? { previousClaimOwner: cleanup.claimOwner } : {}),
          ...(cleanup.claimMeta !== undefined ? { previousClaimMeta: cleanup.claimMeta } : {}),
        });
        durable.store.ackCleanup(cleanup.id);
      } catch {
        // Keep cleanup obligation persisted for retry and continue delivering remaining obligations.
      }
    }
  };

  if (durable) {
    for (let i = 0; i < items.length; i++) {
      const unitId = `${durable.runId}:${i}`;
      const expectedKey = durable.itemKey ? durable.itemKey(items[i], i) : defaultItemKey(items[i]);
      const unit = durable.store.enqueue<DurableLegPayload>({
        id: unitId,
        queue: durable.runId,
        payload: { index: i, itemKey: expectedKey },
      });
      if (unit.payload.itemKey !== expectedKey) {
        throw new Error(
          `Durable shard run "${durable.runId}" item mismatch at index ${i}: expected "${unit.payload.itemKey}", got "${expectedKey}".`,
        );
      }
      const hydrated = hydrateTerminalOutcome<T, R>(items[i] as T, i, unit);
      if (hydrated) results[i] = hydrated;
    }
    await expireDurable();
  }

  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  const runWorker = async (shardIndex: number): Promise<void> => {
    try {
      for (;;) {
        let index: number;
        let claimUnitId: string | undefined;
        let claimToken: string | undefined;

        if (durable) {
          await expireDurable();
          if (options.signal?.aborted) {
            for (const pending of durable.store.list<DurableLegPayload>(durable.runId, "pending")) {
              const idx = pending.payload.index;
              if (!results[idx]) {
                results[idx] = {
                  item: items[idx] as T,
                  index: idx,
                  ok: false,
                  durationMs: 0,
                  cancelled: true,
                  error: "Cancelled before start.",
                };
                safeNotify(() => options.onLegEnd?.(idx, false));
              }
            }
            return;
          }
          const claimed = durable.store.claim<DurableLegPayload>({
            queue: durable.runId,
            ttlMs: claimTtlMs,
            ...(durable.owner !== undefined ? { owner: durable.owner } : {}),
          });
          if (!claimed) {
            const outstanding = durable.store.list<DurableLegPayload>(durable.runId, "claimed");
            if (outstanding.length === 0) return;
            const waitMs = Math.max(10, Math.min(50, Math.floor(claimTtlMs / 4)));
            try {
              await sleepAbortable(waitMs, options.signal);
            } catch {
              return;
            }
            continue;
          }
          index = claimed.payload.index;
          claimUnitId = claimed.id;
          claimToken = claimed.claimToken;
        } else {
          index = nextIndex++;
          if (index >= items.length) return;
        }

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
          safeNotify(() => options.onLegEnd?.(index, false));
          continue;
        }

        const legController = new AbortController();
        let timedOut = false;
        let ownershipLost = false;

        const onSuiteAbort = () => {
          legController.abort(options.signal?.reason ?? new Error("Sharded run cancelled."));
        };
        if (options.signal) {
          options.signal.addEventListener("abort", onSuiteAbort, { once: true });
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        if (legTimeoutMs !== undefined) {
          timer = setTimeout(() => {
            timedOut = true;
            legController.abort(new Error(`Leg timed out after ${legTimeoutMs}ms.`));
          }, legTimeoutMs);
          timer.unref?.();
        }

        let heartbeat: ReturnType<typeof setInterval> | undefined;
        if (durable && claimUnitId && claimToken) {
          const intervalMs = Math.max(1, Math.min(Math.floor(claimTtlMs / 3), Math.max(1, claimTtlMs - 1)));
          const uId = claimUnitId;
          const tok = claimToken;
          heartbeat = setInterval(() => {
            if (!durable.store.renew(uId, { claimToken: tok, ttlMs: claimTtlMs })) {
              ownershipLost = true;
              clearInterval(heartbeat);
              legController.abort(new Error("Durable claim ownership lost."));
            }
          }, intervalMs);
          heartbeat.unref?.();
        }

        const setClaimMeta =
          durable && claimUnitId && claimToken
            ? (meta: unknown): boolean => {
                const ok = durable.store.renew(claimUnitId, { claimToken, ttlMs: claimTtlMs, meta });
                if (!ok) {
                  ownershipLost = true;
                  legController.abort(new Error("Durable claim ownership lost."));
                }
                return ok;
              }
            : undefined;

        const started = Date.now();
        try {
          safeNotify(() => options.onLegStart?.(index, shardIndex));
          const value = await worker(item, {
            index,
            shardIndex,
            signal: legController.signal,
            ...(setClaimMeta ? { setClaimMeta } : {}),
          });
          const durationMs = Math.max(0, Date.now() - started);
          if (ownershipLost) {
            const latest = durable && claimUnitId ? durable.store.get(claimUnitId) : undefined;
            const reconciled = latest ? hydrateTerminalOutcome<T, R>(item, index, latest) : undefined;
            if (reconciled) results[index] = reconciled;
          } else if (legController.signal.aborted) {
            const cancelled = Boolean(options.signal?.aborted) && !timedOut;
            const message = timedOut
              ? `Timed out after ${legTimeoutMs}ms.`
              : cancelled
                ? "Cancelled."
                : errorMessage(legController.signal.reason ?? new Error("Aborted."));
            if (durable && claimUnitId && claimToken && !cancelled) {
              durable.store.fail(claimUnitId, { claimToken, error: message });
            }
            results[index] = {
              item,
              index,
              ok: false,
              value,
              durationMs,
              ...(timedOut ? { timedOut: true } : {}),
              ...(cancelled ? { cancelled: true } : {}),
              error: message,
            };
            safeNotify(() => options.onLegEnd?.(index, false, value));
          } else {
            if (durable && claimUnitId && claimToken) {
              const committed = durable.store.complete<DurableLegResult<R>>(claimUnitId, {
                claimToken,
                result: { value, durationMs },
              });
              if (!committed) {
                const latest = durable.store.get(claimUnitId);
                const reconciled = latest ? hydrateTerminalOutcome<T, R>(item, index, latest) : undefined;
                if (reconciled) results[index] = reconciled;
                continue;
              }
            }
            results[index] = { item, index, ok: true, value, durationMs };
            safeNotify(() => options.onLegEnd?.(index, true, value));
          }
        } catch (err) {
          const durationMs = Math.max(0, Date.now() - started);
          if (ownershipLost) {
            const latest = durable && claimUnitId ? durable.store.get(claimUnitId) : undefined;
            const reconciled = latest ? hydrateTerminalOutcome<T, R>(item, index, latest) : undefined;
            if (reconciled) results[index] = reconciled;
          } else {
            const cancelled = Boolean(options.signal?.aborted) && !timedOut;
            const message = timedOut
              ? `Timed out after ${legTimeoutMs}ms.`
              : cancelled
                ? "Cancelled."
                : errorMessage(err);
            if (durable && claimUnitId && claimToken && !cancelled) {
              durable.store.fail(claimUnitId, { claimToken, error: message });
            }
            results[index] = {
              item,
              index,
              ok: false,
              durationMs,
              ...(timedOut ? { timedOut: true } : {}),
              ...(cancelled ? { cancelled: true } : {}),
              error: message,
            };
            safeNotify(() => options.onLegEnd?.(index, false));
          }
        } finally {
          if (heartbeat !== undefined) clearInterval(heartbeat);
          if (timer !== undefined) clearTimeout(timer);
          if (options.signal) {
            options.signal.removeEventListener("abort", onSuiteAbort);
          }
        }
      }
    } finally {
      safeNotify(() => options.onWorkerDone?.(shardIndex));
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_, shardIndex) => runWorker(shardIndex)));

  if (durable) {
    for (const unit of durable.store.list<DurableLegPayload>(durable.runId)) {
      const idx = unit.payload.index;
      if (!results[idx]) {
        const hydrated = hydrateTerminalOutcome<T, R>(items[idx] as T, idx, unit);
        if (hydrated) results[idx] = hydrated;
      }
    }
  }

  return results;
}

/**
 * Discover Maestro flow files to shard.
 * - When `flows` is provided, resolves each explicit flow file relative to `root`.
 * - Otherwise inspects `target` (defaulting to `.maestro`): a single YAML file returns `[file]`,
 *   while a directory returns its sorted top-level `*.yaml` / `*.yml` files (matching `packFlows`).
 */
export function discoverMaestroFlows(root: string, target?: string, flows?: readonly string[]): string[] {
  if (flows !== undefined) {
    if (flows.length === 0) {
      throw new Error("No Maestro flows specified (flows list is empty).");
    }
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
    .filter((name) => /\.ya?ml$/i.test(name) && !/^config\.ya?ml$/i.test(name))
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
  /** Original flow and device settings for a matrix cell. The id also includes its profile. */
  flow?: string;
  profile?: DeviceProfile;
  snapshot?: string;
  /** Flow path or shard item identifier. */
  id: string;
  /** Correlates this leg with the local phone timing log. */
  runId?: string;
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
  /** Set when publishing evidence failed after verification completed (preserving verification results). */
  publishError?: string;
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

export interface PhoneShardOptions<D extends MobileDevice = Phone> extends Pick<PhoneVerifyOptions<D>,
  "pr" | "sink" | "prefix" | "out" | "failOn" | "logcatFilter" | "skipPrepare" | "args" | "sinks" | "onProgress" | "onMachine" | "signal"
> {
  /** Expand phone.matrix into one isolated leg per selected flow and device profile. */
  matrix?: boolean;
  /** Internal MCP quota reservation after expansion. Returns the number of slots acquired. */
  reserveSlots?: (requested: number) => number;
  /** Single flow, directory, or configured capture ID. Defaults to `phone.maestro.dir` or `.maestro` for file discovery. */
  flow?: string;
  /** Explicit list of flow files or configured capture IDs. Overrides discovery and smoke selection. */
  flows?: readonly string[];
  /** Maximum concurrent cloud phones. Default `4` (capped at `32`). */
  concurrency?: number;
  /** Named snapshot, pinned once before fan-out (once per API for a matrix). */
  snapshot?: string;
  /** Optional per-leg timeout in milliseconds. Timed-out legs fail in isolation. */
  legTimeoutMs?: number;
  /** Merged Markdown report title. */
  title?: string;
  /** Usage config used for cost estimation when `config` is a `PhoneConfig`. */
  usage?: UsageConfig;
  /** Explicit approval when estimated per-leg cost exceeds `usage.confirmAboveUsd` (`--yes` / `--approve-cost`). */
  approveCost?: boolean;
  /** Internal hook called when a shard worker slot finishes all of its assigned legs (e.g. to release MCP slots early). */
  onShardDone?: (shardIndex: number) => void;
  /** Optional durable run ID for SQLite crash-resume. Re-running with the same `runId` skips completed legs. */
  runId?: string;
  /** Optional durable SQLite job store instance (defaults to the ledger DB when `runId` is set). */
  jobStore?: JobStore;
  /** Optional claim TTL in milliseconds for durable runs (default: 60_000). */
  claimTtlMs?: number;
  /** Optional callback invoked when a stale durable claim expires (e.g. to reap leaked machines). */
  onExpiredClaim?: (expired: ExpiredJobUnit) => void | Promise<void>;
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

interface ShardItem {
  flow: string;
  profile?: DeviceProfile;
  snapshot?: string;
  avd?: string;
  quickBoot?: string | false;
}

function profileLabel({ apiLevel, screen, locale, fontScale }: DeviceProfile): string {
  return [
    apiLevel && `API ${apiLevel}`,
    screen && `${screen.width}×${screen.height} @${screen.density}`,
    locale,
    fontScale && `font ×${fontScale}`,
  ].filter(Boolean).join(" · ");
}

function planShards(config: PhoneConfig, ctx: Ctx, options: Pick<PhoneShardOptions, "matrix" | "flow" | "flows" | "snapshot">) {
  if (options.matrix && !config.matrix) throw new Error("Missing phone.matrix config.");
  const matrix = options.matrix ? matrixSchema.parse(config.matrix) : undefined;
  const selected = options.flows ?? (options.flow === undefined ? matrix?.flows : undefined);
  let flows: readonly string[];
  if (matrix?.capture) {
    flows = selected ?? (options.flow ? [options.flow] : []);
    if (!flows.length || flows.some((id) => !matrix.flows?.includes(id))) {
      throw new Error("Select capture IDs from phone.matrix.flows.");
    }
  } else {
    flows = discoverMaestroFlows(ctx.root, options.flow ?? config.maestro?.dir, selected);
  }
  if (matrix && !matrix.full && !options.flows) flows = flows.slice(0, 1);

  const ref = options.snapshot ?? matrix?.snapshot;
  if (!ref && (matrix?.apiLevels?.length ?? 0) > 1) {
    throw new Error("Multiple API levels require a named snapshot with versions for each API.");
  }
  const profiles: Omit<ShardItem, "flow">[] = [];
  for (const apiLevel of matrix?.apiLevels ?? [undefined]) {
    const baseline = ref !== undefined
      ? resolveNamedSnapshot(config, ctx, ref, apiLevel === undefined ? {} : { apiLevel })
      : undefined;
    const pinned = baseline ? { snapshot: `${baseline.name}@${baseline.version}` } : {};
    if (!matrix) {
      profiles.push(pinned);
      continue;
    }
    for (const screen of matrix.screens ?? [undefined]) {
      for (const locale of matrix.locales ?? [undefined]) {
        for (const fontScale of matrix.fontScales ?? [undefined]) {
          const profile: DeviceProfile = {
            ...(apiLevel !== undefined && { apiLevel }),
            ...(screen && { screen }),
            ...(locale && { locale }),
            ...(fontScale !== undefined && { fontScale }),
          };
          profiles.push({
            profile, ...pinned,
            ...(baseline && { avd: baseline.avd, quickBoot: baseline.quickBoot ?? false }),
          });
        }
      }
    }
  }
  const items = flows.flatMap((flow) => profiles.map((settings): ShardItem => ({ flow, ...settings })));
  if (matrix && new Set(items.map((item) => JSON.stringify(item))).size !== items.length) {
    throw new Error("Duplicate flow or device profile in phone matrix.");
  }
  return { items, capture: matrix?.capture };
}

function sanitizeLegDir(flow: string, index: number): string {
  const stem = basename(flow).replace(/\.ya?ml$/i, "");
  const clean = stem.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${String(index + 1).padStart(2, "0")}-${clean || "flow"}`;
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

function matrixGallery(legs: ShardLegResult[], outDir: string): string[] {
  const columns = new Set<string>();
  const rows = new Map<string, Map<string, string>>();
  for (const { profile, id, flow, shots, published, maestro, outDir: dir } of legs) {
    if (!profile) continue;
    const column = profileLabel(profile);
    columns.add(column);
    for (const shot of shots) {
      // Maestro prefixes artifacts with a different run timestamp on each VM.
      const path = relative(dir, shot.path).split(sep).join("/");
      const screen = maestro ? path.replace(/^\d{4}-\d{2}-\d{2}_\d{6}\//, "") : path;
      const row = `${flow ?? id} / ${screen}`;
      const cells = rows.get(row) ?? new Map<string, string>();
      const url = published?.find((p) => p.file === shot.path)?.url
        ?? relative(outDir, shot.path).split(sep).map(encodeURIComponent).join("/");
      cells.set(column, `![${column}](<${url.replaceAll("|", "%7C").replaceAll(">", "%3E")}>)`);
      rows.set(row, cells);
    }
  }
  if (!rows.size) return [];
  const tableRow = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    tableRow(["Screen", ...columns]),
    tableRow(Array<string>(columns.size + 1).fill("---")),
    ...Array.from(rows, ([name, cells]) => tableRow([escapeCell(name), ...Array.from(columns, (c) => cells.get(c) ?? "—")])),
    "",
  ];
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

  lines.push(...matrixGallery(result.legs, result.outDir));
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
    const baseline = leg.snapshot && !result.snapshot ? `<br>\`${leg.snapshot}\`` : "";
    lines.push(
      `| \`${escapeCell(leg.id)}\`${baseline} | ${status} | ${formatMs(leg.durationMs)} | ${phone} | ${evidence} | ${notes} |`,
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

  const { phoneConfig, sink } = resolvePhoneInputs(config, ctx, options);
  const usage = options.usage ?? ("machine" in config ? undefined : config.usage);
  const requested = normalizeConcurrency(options.concurrency);
  const legTimeoutMs = normalizeLegTimeoutMs(options.legTimeoutMs);
  const { items, capture } = planShards(phoneConfig, ctx, options);
  const slots = Math.min(requested, items.length);
  const concurrency = options.reserveSlots ? Math.min(slots, normalizeConcurrency(options.reserveSlots(slots))) : slots;
  const unit = options.matrix ? "leg" : "flow";
  const identities = items.map(({ flow, profile, snapshot }) => profile
    ? { id: `${flow} [${profileLabel(profile)}]`, flow, profile, ...(snapshot && { snapshot }) }
    : { id: flow });
  const pinnedSnapshot = items.every((item) => item.snapshot === items[0]?.snapshot) ? items[0]?.snapshot : undefined;
  const outDir = options.out ? resolve(options.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-shard-"));
  mkdirSync(outDir, { recursive: true });

  const providerName = phoneConfig.machine.provider.name;
  const providerBudget: ProviderBudget | undefined = usage?.budgets?.[providerName];

  safeNotify(() => options.onProgress?.(`Sharding ${items.length} ${unit}(s) across up to ${concurrency} phone(s)...`));
  const suiteStarted = Date.now();

  const acquiredMachineIds = new Map<number, string>();
  const legRunIds = new Map<number, string>();
  const legVerifyDurations = new Map<number, number>();
  const seenSessions = new Set<string>();
  const acquiredSessions: Array<{ legIndex: number; provider: string; machineId: string; startedAtIso: string }> = [];

  const legDirs = items.map(({ flow }, index) => join(outDir, sanitizeLegDir(flow, index)));
  const outcomes = await shardWork(
    items,
    async (item, workerCtx) => {
      const { flow, profile, snapshot } = item;
      const dir = legDirs[workerCtx.index] as string;
      // Maestro enumerates every PNG in its output directory, including old runs.
      const legOutDir = profile && existsSync(dir) ? mkdtempSync(`${dir}-`) : dir;
      legDirs[workerCtx.index] = legOutDir;
      mkdirSync(legOutDir, { recursive: true });

      const legOptions: PhoneVerifyOptions<D> = {
        flow,
        out: legOutDir,
        ...(snapshot !== undefined ? { snapshot } : {}),
        ...(capture && profile && {
          capture: (device: D) => capture(device, { ...ctx, flow, profile, outDir: legOutDir, signal: workerCtx.signal }),
        }),
        ...(options.failOn !== undefined ? { failOn: options.failOn } : {}),
        ...(options.logcatFilter !== undefined ? { logcatFilter: options.logcatFilter } : {}),
        ...(!profile && options.skipPrepare !== undefined ? { skipPrepare: options.skipPrepare } : {}),
        ...(options.args !== undefined ? { args: options.args } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(options.approveCost !== undefined ? { approveCost: options.approveCost } : {}),
        signal: workerCtx.signal,
        onMachine: (machine) => {
          acquiredMachineIds.set(workerCtx.index, machine.id);
          workerCtx.setClaimMeta?.({ provider: machine.provider?.name ?? providerName, machineId: machine.id });
          if (machine.provider?.name && machine.startedAt instanceof Date) {
            const startedAtIso = machine.startedAt.toISOString();
            const key = `${machine.provider.name}\0${machine.id}\0${startedAtIso}`;
            if (!seenSessions.has(key)) {
              seenSessions.add(key);
              acquiredSessions.push({
                legIndex: workerCtx.index,
                provider: machine.provider.name,
                machineId: machine.id,
                startedAtIso,
              });
            }
          }
          safeNotify(() => options.onMachine?.(machine));
        },
        ...(options.onProgress
          ? { onProgress: (msg: string) => safeNotify(() => options.onProgress?.(`[${identities[workerCtx.index]?.id}] ${msg}`)) }
          : {}),
      };

      // Profile setup is mandatory even when the caller skips the consumer's prepare hook.
      const legConfig: PhoneConfig = profile ? {
        ...phoneConfig,
        ...(item.avd && { avd: item.avd, quickBoot: item.quickBoot ?? false }),
        async prepare(phone, prepareCtx) {
          await phone.applyProfile(profile);
          throwIfAborted(workerCtx.signal);
          if (!options.skipPrepare) await phoneConfig.prepare?.(phone, prepareCtx);
        },
      } : phoneConfig;
      const started = Date.now();
      let res: PhoneVerifyResult;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            res = await withDisposalDrain(() =>
              options.runLeg
                ? options.runLeg(flow, legConfig, ctx, legOptions)
                : timeVerification(legOptions.onProgress, async (runId) => {
                    legRunIds.set(workerCtx.index, runId);
                    return {
                      ...(await verifyDevice(platform, legConfig, ctx, legOptions)),
                      runId,
                    };
                  }),
            );
            break;
          } catch (err) {
            if (attempt < MAX_BOOT_RETRIES && !workerCtx.signal.aborted && isPreTestBootFailure(err)) {
              const legLabel = identities[workerCtx.index]?.id ?? flow;
              const summary = errorMessage(err).split("\n")[0] ?? "boot failure";
              log(`[phone shard] ${legLabel}: pre-test VM boot failed (${summary}); retrying once on a fresh VM.`);
              safeNotify(() => options.onProgress?.(`[${legLabel}] Pre-test VM boot failed; retrying once on a fresh VM...`));
              continue;
            }
            throw err;
          }
        }
      } finally {
        legVerifyDurations.set(workerCtx.index, Math.max(0, Date.now() - started));
      }
      const durationMs = legVerifyDurations.get(workerCtx.index) ?? Math.max(0, Date.now() - started);
      const machineId = acquiredMachineIds.get(workerCtx.index) ?? res.machineId;
      const runId = res.runId ?? legRunIds.get(workerCtx.index);
      const leg: ShardLegResult = {
        ...identities[workerCtx.index] ?? { id: flow },
        ...(runId !== undefined ? { runId } : {}),
        ok: res.ok,
        durationMs,
        provider: providerName,
        ...(machineId !== undefined ? { machineId } : {}),
        outDir: res.outDir,
        ...(res.maestro !== undefined ? { maestro: res.maestro } : {}),
        ...(res.logcat !== undefined ? { logcat: res.logcat } : {}),
        shots: res.shots,
        ...(res.published !== undefined ? { published: res.published } : {}),
        ...(res.error !== undefined ? { error: res.error } : {}),
      };

      if (sink && res.shots.length > 0 && !leg.published && !workerCtx.signal.aborted) {
        try {
          const artifacts: Artifact[] = res.shots.map((s) => ({
            file: s.path,
            ...(s.caption !== undefined ? { description: s.caption } : {}),
          }));
          const basePrefix = options.prefix ?? (options.pr !== undefined ? `pr-${options.pr}` : "uploads");
          const legPrefix = `${basePrefix}/${sanitizeLegDir(flow, workerCtx.index)}`;
          leg.published = await raceAbort(
            upload(
              sink,
              artifacts,
              legPrefix,
              options.pr !== undefined ? { pr: options.pr } : undefined,
            ),
            workerCtx.signal,
          );
        } catch (publishErr) {
          if (workerCtx.signal.aborted) {
            return leg;
          }
          const publishMsg = `Failed to publish evidence: ${errorMessage(publishErr)}`;
          leg.publishError = publishMsg;
          leg.ok = false;
          leg.error = leg.error ? `${leg.error} ${publishMsg}` : publishMsg;
        }
      }
      return leg;
    },
    {
      concurrency,
      ...(legTimeoutMs !== undefined ? { legTimeoutMs } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(options.runId !== undefined
        ? {
            durable: {
              store:
                options.jobStore ??
                openJobStore(
                  (() => {
                    const candidate = resolveLedgerPath(usage?.ledgerPath);
                    return candidate && isDatabase(candidate) ? candidate : defaultLedgerPath();
                  })(),
                ),
              runId: options.runId,
              // Preserve existing flow-only keys. A matrix resume must match the complete grid size too.
              itemKey: (item, index) => options.matrix ? JSON.stringify([items.length, item]) : identities[index]?.id ?? "",
              ...(options.claimTtlMs !== undefined ? { claimTtlMs: options.claimTtlMs } : {}),
              ...(options.onExpiredClaim !== undefined ? { onExpiredClaim: options.onExpiredClaim } : {}),
            },
          }
        : {}),
      onLegStart: (index, shardIndex) => {
        safeNotify(() => options.onProgress?.(`Starting ${unit} ${index + 1}/${items.length} on shard #${shardIndex + 1}: ${identities[index]?.id}`));
      },
      onLegEnd: (index, workerOk, leg) => {
        const ok = workerOk && (leg?.ok ?? false);
        safeNotify(() => options.onProgress?.(`Finished ${unit} ${index + 1}/${items.length} (${ok ? "pass" : "fail"}): ${identities[index]?.id}`));
      },
      ...(options.onShardDone !== undefined ? { onWorkerDone: options.onShardDone } : {}),
    },
  );

  const wallClockMs = Math.max(0, Date.now() - suiteStarted);

  const reviveShots = (shots: PhoneShot[]): PhoneShot[] =>
    shots.map((s) => {
      if (s.bytes instanceof Uint8Array) return s;
      const raw = s.bytes as unknown;
      const bytes = Array.isArray(raw)
        ? Uint8Array.from(raw as number[])
        : raw && typeof raw === "object"
          ? Uint8Array.from(Object.values(raw as Record<string, number>))
          : new Uint8Array();
      return { ...s, bytes };
    });

  const legs: ShardLegResult[] = outcomes.map((outcome, index) => {
    if (outcome.ok && outcome.value) {
      return { ...outcome.value, shots: reviveShots(outcome.value.shots) };
    }
    if (outcome.value) {
      const error = outcome.error ?? outcome.value.error;
      return {
        ...outcome.value,
        shots: reviveShots(outcome.value.shots),
        ok: false,
        ...(error !== undefined ? { error } : {}),
        ...(outcome.timedOut ? { timedOut: true } : {}),
        ...(outcome.cancelled ? { cancelled: true } : {}),
      };
    }
    const machineId = acquiredMachineIds.get(index);
    const runId = legRunIds.get(index);
    const verifyDurationMs = legVerifyDurations.get(index) ?? outcome.durationMs;
    return {
      ...identities[index] ?? { id: outcome.item.flow },
      ...(runId !== undefined ? { runId } : {}),
      ok: false,
      durationMs: verifyDurationMs,
      provider: providerName,
      ...(machineId !== undefined ? { machineId } : {}),
      outDir: legDirs[index] as string,
      shots: [],
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.timedOut ? { timedOut: true } : {}),
      ...(outcome.cancelled ? { cancelled: true } : {}),
    };
  });

  // Aggregate billed usage from this run's correlated usage ledger sessions (keeping flow-attempt
  // duration separate from billed usage so failed pre-VM acquisitions bill 0 and upload waits never skew cost).
  let totalBilledMinutes = 0;
  let totalPhoneHours = 0;
  let vcpuHoursSum = 0;
  let hasVcpuHours = false;
  let estimatedUsdSum = 0;
  let hasEstimatedUsd = false;

  const accumulateUnits = (provider: string, purpose: string, durationMs: number) => {
    if (durationMs <= 0) return;
    const budget = usage?.budgets?.[provider] ?? (provider === providerName ? providerBudget : undefined);
    const units = estimateUnits(provider, purpose, durationMs, budget);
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
  };

  if (acquiredSessions.length > 0) {
    const ledgerPath = resolveLedgerPath(usage?.ledgerPath);
    const ledgerRecords = ledgerPath ? collapseSessions(readUsageLedger(ledgerPath).records) : [];
    const consumedRecordIds = new Set<string>();
    const fallbackLegIndices = new Set<number>();

    for (const session of acquiredSessions) {
      const match = ledgerRecords.find(
        (r) =>
          !consumedRecordIds.has(r.sessionId) &&
          r.provider === session.provider &&
          r.machineId === session.machineId &&
          r.startedAt === session.startedAtIso,
      );
      if (match) {
        consumedRecordIds.add(match.sessionId);
        accumulateUnits(match.provider, match.purpose, match.durationMs);
      } else {
        fallbackLegIndices.add(session.legIndex);
      }
    }

    for (const legIndex of fallbackLegIndices) {
      const fallbackMs = legVerifyDurations.get(legIndex) ?? 0;
      accumulateUnits(providerName, "phone", fallbackMs);
    }

    // Also bill restored legs from a prior durable run that have a machineId but no new session in this process.
    const billedLegIndices = new Set(acquiredSessions.map((s) => s.legIndex));
    for (let i = 0; i < legs.length; i++) {
      if (billedLegIndices.has(i)) continue;
      const leg = legs[i];
      if (!leg?.machineId) continue;
      accumulateUnits(providerName, "phone", leg.durationMs);
    }
  } else {
    // Injected custom runners may report a stub machineId without real Machine ledger sessions.
    // Only legs that actually acquired a machine contribute billed time (using verification duration, excluding upload).
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      if (!leg?.machineId) continue;
      accumulateUnits(providerName, "phone", legVerifyDurations.get(i) ?? leg.durationMs);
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
    concurrency,
    ...(pinnedSnapshot !== undefined ? { snapshot: pinnedSnapshot } : {}),
    wallClockMs,
    outDir,
    legs,
    cost,
    ...(allPublished.length > 0 ? { published: allPublished } : {}),
  };

  const title = options.title ?? (options.matrix ? "Phone Matrix Report" : "Phone Shard Report");
  const reportMarkdown = formatShardReport(baseResult, title);
  if (options.matrix) {
    const reportPath = join(outDir, "matrix.md");
    writeFileSync(reportPath, reportMarkdown);
    log(`Matrix report: ${reportPath}`);
  }

  let prCommentUrl: string | undefined;
  let prArtifactUrl: string | undefined;
  if (sink && options.pr !== undefined && !signal?.aborted) {
    try {
      const report = await raceAbort(
        publishPrReport(sink, {
          pr: options.pr,
          body: reportMarkdown,
          title,
        }),
        signal,
      );
      if (report.kind === "artifact") {
        prArtifactUrl = report.url;
        log(`Published PR artifact: ${prArtifactUrl}`);
      } else {
        prCommentUrl = report.url;
        log(`Commented: ${prCommentUrl}`);
      }
    } catch (publishErr) {
      if (!signal?.aborted) throw publishErr;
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
