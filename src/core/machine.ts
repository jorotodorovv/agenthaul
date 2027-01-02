import { observer } from "../core/telemetry.js";
import { createHash, randomUUID } from "node:crypto";
import { raceAbort, sleepAbortable, throwIfAborted, trackDisposal } from "./abort.js";
import { isNotFound, ProviderError, type Provider } from "./provider.js";
import { errorMessage } from "./json.js";
import { exportsFor, quote } from "./shell.js";
import { log } from "./log.js";
import { cleanupScript, killScript, LineSplitter, parsePoll, pollScript, startScript, type JobLeaseFence } from "./jobs.js";
import {
  consumeActiveSession,
  markActiveSessionNeedsReap,
  preflightCost,
  recordUsageSession,
  registerActiveSession,
  reserveUsage,
  type CostPreflightEstimate,
  type UsageConfig,
  type UsageReservation,
  type UsageSessionMode,
} from "./usage.js";
import { acquireWithFallback, type FallbackAcquireOptions, type MachineSpecInput } from "./routing.js";

/** Default hard lifetime applied to ephemeral machines when no explicit `lifetimeMinutes` is given. */
export const DEFAULT_EPHEMERAL_LIFETIME_MINUTES = 60;

/** Default hard lifetime applied to ephemeral probe machines when no explicit `lifetimeMinutes` is given. */
export const DEFAULT_PROBE_LIFETIME_MINUTES = 15;

/** Where a job's machine comes from. */
export type MachineSpec = EphemeralSpec | PersistentSpec;

/** A fresh machine per run, deleted when the run ends (or when its lifetime runs out). */
export interface EphemeralSpec {
  provider: Provider;
  /** Snapshot, template or image to boot from (provider-specific id or slug). */
  from?: string;
  /** Hard lifetime, enforced by the provider, so a crashed run still cleans up. */
  lifetimeMinutes?: number;
  labels?: Record<string, string>;
}

/** One long-lived machine whose disk keeps caches warm; parallel runs queue for it. */
export interface PersistentSpec {
  provider: Provider;
  persistent: {
    /** The provider's machine id. */
    id?: string;
    /** The machine's name (Instabox name, Freestyle slug, or an SSH host from the pool). */
    name?: string;
  };
  /** Queue parallel runs so only one uses the machine at a time. Default true. */
  queue?: boolean;
  /**
   * Maximum FIFO queue depth (active holder + waiting tickets) tolerated before spilling over
   * to the next fallback spec. Only applies when fallback specs are configured.
   */
  maxQueueDepth?: number;
}

export const isPersistent = (spec: MachineSpec): spec is PersistentSpec => "persistent" in spec;

export interface ShOptions {
  env?: Record<string, string>;
  /** Directory to run in. Default: the remote user's home. */
  cwd?: string;
  timeoutMs?: number;
}

export interface ShResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  output: string;
  timedOut: boolean;
}

export interface JobOptions extends ShOptions {
  /** Called for every line of stdout and stderr as it arrives. */
  onLine?: (line: string) => void;
  /** A readable prefix for the job's id on the machine. */
  name?: string;
  /** Abort polling and kill the remote job process group early. */
  signal?: AbortSignal;
  /** Optional machine queue lease that fences the remote job so expiry/reassignment stops it. */
  lease?: JobLeaseFence;
  /** Called if cancellation happened while remote start was still in flight and could not be confirmed stopped. */
  onUncleanAbort?: () => void;
}

export interface JobResult {
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** Longest a job's output is kept in memory for its result (it is still streamed to onLine). */
const KEEP_BYTES = 32 * 1024 * 1024;

const prefix = (options: ShOptions) =>
  `${options.cwd ? `cd ${quote(options.cwd)} || exit 1; ` : ""}${options.env ? exportsFor(options.env) : ""}\n`;

/** Optional preflight cost estimate carried from pre-lease checks into the usage ledger. */
export interface MachinePreflightEstimate {
  provider?: string;
  estimatedMinutes: number;
  estimatedCostUsd?: number;
  usdPerHour?: number;
}

function isCostPreflightEstimate(value: MachinePreflightEstimate | undefined): value is CostPreflightEstimate {
  return value !== undefined && "purpose" in value && "source" in value && "units" in value;
}

/** Optional session metadata passed to `Machine` for local usage ledger tracking. */
export interface MachineSessionOptions {
  reservation?: UsageReservation;
  sessionId?: string;
  purpose?: string;
  mode?: UsageSessionMode;
  startedAt?: Date;
  /** Preflight estimate to record alongside actuals in the usage ledger. */
  preflight?: MachinePreflightEstimate;
  /** Full effective cost preflight estimate for the acquired provider (including fallback recalculation). */
  preflightEstimate?: CostPreflightEstimate;
  /** True when obtained via `attach()` rather than `acquire()`. */
  attached?: boolean;
  /** True when `acquire()` woke this persistent machine from a paused/stopped state. */
  woke?: boolean;
  /** The resolved `MachineSpec` that produced this machine, when created via `acquire()`. */
  spec?: MachineSpec;
  /** Defer publishing `observer.machine(...)` until the caller commits to this candidate. */
  deferObserve?: boolean;
  /** Optional usage ledger file override. */
  ledgerPath?: string;
  /** Optional clock for deterministic tests. */
  now?: () => Date;
}

export interface AcquireOptions {
  /** Expected runtime for admission. Defaults to the ephemeral lifetime or one persistent minute. */
  estimatedMinutes?: number;
  /** Optional preflight estimate to persist alongside actuals (re-evaluated if fallback switches providers). */
  preflight?: MachinePreflightEstimate;
  /** Explicit usage policy carried into fallback cost preflight recalculation. */
  usage?: UsageConfig;
  /** Explicit cost approval (`--yes` / `--approve-cost`), enforced if fallback switches to a pricier provider. */
  approveCost?: boolean;
  /** Defer publishing `observer.machine(...)` until the caller commits to this candidate. */
  deferObserve?: boolean;
  /** Optional usage ledger file override. */
  ledgerPath?: string;
  /** Optional clock for deterministic tests. */
  now?: () => Date;
  /** Optional abort signal; aborting during create triggers orphan reconciliation and late disposal. */
  signal?: AbortSignal;
}

export interface AttachOptions extends AcquireOptions {
  /** Fallback purpose if the machine's original active session marker is absent locally. */
  purpose?: string;
}

/** A machine from any provider, with bash-first helpers that work the same everywhere. */
export class Machine {
  #home: string | undefined;
  readonly #sessionId: string;
  readonly #reservation: UsageReservation | undefined;
  readonly #purpose: string;
  readonly #mode: UsageSessionMode;
  readonly #startedAt: Date;
  readonly #attached: boolean;
  readonly #preflight: MachinePreflightEstimate | undefined;
  readonly #ledgerPath: string | undefined;
  readonly #now: () => Date;
  readonly woke: boolean;
  /** The resolved `MachineSpec` that produced this machine, when created via `acquire()`. */
  readonly spec: MachineSpec | undefined;
  /** Effective cost preflight estimate for the acquired provider, when preflight ran before acquisition. */
  readonly preflight: CostPreflightEstimate | undefined;
  #ended = false;

  /** Session/create identifier used to correlate active-session and usage ledger records. */
  get sessionId(): string {
    return this.#sessionId;
  }

  constructor(
    readonly provider: Provider,
    readonly id: string,
    /** True when this run created the machine and should delete it at the end. */
    readonly owned: boolean,
    session: MachineSessionOptions = {},
  ) {
    if (!session.deferObserve) observer.getStore()?.machine(provider.name, id, owned);
    this.#now = session.now ?? (() => new Date());
    this.#reservation = session.reservation;
    this.#sessionId = session.sessionId ?? randomUUID();
    this.#purpose = session.purpose ?? "session";
    this.#mode = session.mode ?? (owned ? "ephemeral" : "persistent");
    this.#startedAt = session.startedAt ?? this.#now();
    this.#attached = session.attached === true;
    this.#preflight = session.preflight;
    this.#ledgerPath = session.ledgerPath;
    this.woke = session.woke === true;
    this.spec = session.spec;
    this.preflight = session.preflightEstimate;
  }

  /** Timestamp when this machine acquisition started. */
  get startedAt(): Date {
    return this.#startedAt;
  }

  /**
   * Run a bash script and collect its output. Scripts that may run longer than the provider's
   * per-command cap run as a detached job, transparently.
   */
  async sh(script: string, options: ShOptions = {}): Promise<ShResult> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const full = prefix(options) + script;
    const r =
      timeoutMs <= this.provider.maxExecMs
        ? await this.provider.exec(this.id, full, { timeoutMs })
        : await this.job(full, { timeoutMs, name: "sh" });
    const ok = r.code === 0 && !r.timedOut;
    return { ok, code: r.code, stdout: r.stdout, stderr: r.stderr, output: r.stdout + r.stderr, timedOut: r.timedOut };
  }

  /** Like sh, but throws with the output when the script fails; returns stdout. */
  async must(script: string, options: ShOptions = {}): Promise<string> {
    const r = await this.sh(script, options);
    if (!r.ok) {
      const why = r.timedOut ? "timed out" : `exited ${r.code}`;
      throw new Error(`Remote command ${why}: ${script.slice(0, 120)}\n${r.output.trim().slice(-2000)}`);
    }
    return r.stdout;
  }

  /**
   * A long script as a detached job (see jobs.ts): survives per-command caps and dropped
   * connections, streams its lines to onLine, and is killed with its whole process group when
   * it runs past timeoutMs.
   */
  async job(script: string, options: JobOptions = {}): Promise<JobResult> {
    const id = `${(options.name ?? "job").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40)}-${randomUUID().slice(0, 8)}`;
    const deadline = Date.now() + (options.timeoutMs ?? 30 * 60_000);
    const quick = Math.min(this.provider.maxExecMs, 60_000);
    const onLine = options.onLine ?? (() => undefined);
    const run = observer.getStore();
    const signals = [run?.signal, options.signal].filter((s): s is AbortSignal => s !== undefined);
    const jobSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    throwIfAborted(jobSignal);
    const lines = (stream: string) => new LineSplitter(line => {
      run?.line?.(stream, line, options.name);
      onLine(line);
    });
    const out = lines("stdout");
    const err = lines("stderr");
    const kept = { out: [] as string[], err: [] as string[], bytes: 0 };
    const keep = (stream: "out" | "err", text: string) => {
      if (kept.bytes >= KEEP_BYTES || !text) return;
      kept[stream].push(text);
      kept.bytes += text.length;
    };
    const result = (code: number | null, timedOut: boolean): JobResult => {
      keep("out", out.end());
      keep("err", err.end());
      return { code, timedOut, stdout: kept.out.join(""), stderr: kept.err.join("") };
    };

    const startPromise = this.provider.exec(this.id, startScript(id, prefix(options) + script, options.lease), { timeoutMs: quick });
    let started;
    try {
      started = await raceAbort(startPromise, jobSignal);
    } catch (error) {
      if (jobSignal?.aborted) {
        let settled = false;
        const stopStarted = async (res: { code: number | null }) => {
          settled = true;
          if (res.code === 0) {
            await this.provider.exec(this.id, killScript(id), { timeoutMs: quick }).catch(() => undefined);
          }
          await this.provider.exec(this.id, cleanupScript(id), { timeoutMs: quick }).catch(() => undefined);
        };
        try {
          await raceAbort(startPromise.then(stopStarted, () => { settled = true; }), AbortSignal.timeout(Math.min(quick, 5_000)));
        } catch {
          if (!settled) {
            options.onUncleanAbort?.();
            void startPromise.then(stopStarted, () => undefined);
          }
        }
      }
      throw error;
    }
    if (started.code !== 0) throw new Error(`Could not start a job on ${this.id}: ${(started.stderr || started.stdout).trim().slice(-500)}`);

    let killPromise: Promise<unknown> | undefined;
    const ensureKilled = () => {
      killPromise ??= this.provider.exec(this.id, killScript(id), { timeoutMs: quick }).catch(() => undefined);
      return killPromise;
    };
    const abort = () => {
      void ensureKilled();
    };
    if (jobSignal?.aborted) abort();
    else jobSignal?.addEventListener("abort", abort, { once: true });
    let offsets = { out: 0, err: 0 };
    let failures = 0;
    // Long polls while the job runs; the window stays well inside the provider's exec cap.
    const window = Math.max(1_000, Math.min(20_000, this.provider.maxExecMs / 2));
    try {
      for (;;) {
        if (jobSignal?.aborted) {
          await ensureKilled();
          throwIfAborted(jobSignal);
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          await ensureKilled();
          await this.#drain(id, offsets, out, err, keep);
          return result(null, true);
        }
        let poll;
        try {
          const r = await raceAbort(
            this.provider.exec(this.id, pollScript(id, offsets.out, offsets.err, Math.min(window, left) / 1000), {
              timeoutMs: Math.min(Math.min(window, left) + 30_000, this.provider.maxExecMs),
            }),
            jobSignal,
          );
          poll = parsePoll(r.stdout);
          failures = 0;
        } catch (error) {
          if (jobSignal?.aborted) {
            await ensureKilled();
            throw error;
          }
          // A flaky connection or a busy control plane: the job keeps running, so poll again.
          if (++failures > 5) throw error;
          log(`Lost touch with job ${id} on ${this.id} (${(error as Error).message.split("\n")[0]}); retrying.`);
          await sleepAbortable(2_000 * failures, jobSignal);
          continue;
        }
        if (poll.kind === "missing") throw new Error(`Job ${id} disappeared from ${this.id} (was the machine reset?).`);
        keep("out", out.push(poll.out));
        keep("err", err.push(poll.err));
        offsets = { out: offsets.out + poll.out.length, err: offsets.err + poll.err.length };
        const drained = offsets.out >= poll.outSize && offsets.err >= poll.errSize;
        if (poll.exit !== undefined && drained) return result(poll.exit, false);
        if (!poll.alive && drained) return result(null, false);
      }
    } finally {
      jobSignal?.removeEventListener("abort", abort);
      if (jobSignal?.aborted || killPromise) {
        await ensureKilled();
      }
      await this.provider.exec(this.id, cleanupScript(id), { timeoutMs: quick }).catch(() => undefined);
    }
  }

  /** Collect what a killed job printed before it died, without waiting for more. */
  async #drain(
    id: string,
    offsets: { out: number; err: number },
    out: LineSplitter,
    err: LineSplitter,
    keep: (stream: "out" | "err", text: string) => void,
  ): Promise<void> {
    try {
      const r = await this.provider.exec(this.id, pollScript(id, offsets.out, offsets.err, 0), { timeoutMs: Math.min(30_000, this.provider.maxExecMs) });
      const poll = parsePoll(r.stdout);
      if (poll.kind === "state") {
        keep("out", out.push(poll.out));
        keep("err", err.push(poll.err));
      }
    } catch {
      // Best effort only.
    }
  }

  async write(path: string, data: Uint8Array | string): Promise<void> {
    await this.provider.write(this.id, path, typeof data === "string" ? new TextEncoder().encode(data) : data);
  }

  async read(path: string): Promise<Uint8Array> {
    return this.provider.read(this.id, path);
  }

  /** The remote user's home directory. */
  async home(): Promise<string> {
    this.#home ??= (await this.must('printf %s "$HOME"')).trim();
    return this.#home;
  }

  /** Let go of the machine without deleting it (it keeps running). */
  async close(): Promise<void> {
    if (this.#ended) return;
    // Attached sessions (e.g. `phone ui` / `phone shot`) leave the VM running under its original acquire() session.
    if (this.#attached) return;
    // Ephemeral machines stay alive until `destroy()` or `reap()`; their active session marker preserves
    // the original start time and sessionId so only a single terminal record is written to the ledger.
    if (this.#mode === "ephemeral") return;
    this.#ended = true;
    recordUsageSession({
      sessionId: this.#sessionId,
      provider: this.provider.name,
      machineId: this.id,
      purpose: this.#purpose,
      mode: this.#mode,
      outcome: "closed",
      startedAt: this.#startedAt,
      endedAt: this.#now(),
      ...(this.#preflight?.estimatedMinutes !== undefined ? { estimatedMinutes: this.#preflight.estimatedMinutes } : {}),
      ...(this.#preflight?.estimatedCostUsd !== undefined ? { estimatedCostUsd: this.#preflight.estimatedCostUsd } : {}),
      ...(this.#preflight?.usdPerHour !== undefined ? { usdPerHour: this.#preflight.usdPerHour } : {}),
      ...(this.#ledgerPath !== undefined ? { ledgerPath: this.#ledgerPath } : {}),
    }, this.#reservation);
  }

  /** Delete the machine (a static SSH host is released instead). */
  async destroy(): Promise<void> {
    await this.provider.destroy(this.id);
    if (this.#ended) return;
    this.#ended = true;
    const marker = this.#attached ? consumeActiveSession(this.provider.name, this.id, this.#ledgerPath) : undefined;
    const sessionId = this.#attached && marker ? marker.sessionId : this.#sessionId;
    const startedAt = this.#attached && marker ? marker.startedAt : this.#startedAt;
    const purpose = this.#attached && marker ? marker.purpose : this.#purpose;
    const mode: UsageSessionMode = this.#attached ? (marker?.mode ?? "ephemeral") : this.#mode;
    const estimatedMinutes = this.#attached ? marker?.preflightMinutes : this.#preflight?.estimatedMinutes;
    const estimatedCostUsd = this.#attached ? marker?.preflightCostUsd : this.#preflight?.estimatedCostUsd;
    const usdPerHour = this.#attached ? marker?.preflightUsdPerHour : this.#preflight?.usdPerHour;
    recordUsageSession({
      sessionId,
      provider: this.provider.name,
      machineId: this.id,
      purpose,
      mode,
      outcome: "destroyed",
      startedAt,
      endedAt: this.#now(),
      ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      ...(usdPerHour !== undefined ? { usdPerHour } : {}),
      ...(this.#ledgerPath !== undefined ? { ledgerPath: this.#ledgerPath } : {}),
    }, this.#reservation);
  }
}

export const AGENTHAUL_LABEL = "agenthaul";
export const CREATED_AT_LABEL = "agenthaul_created_at";
export const EXPIRES_AT_LABEL = "agenthaul_expires_at";
export const LIFETIME_MINUTES_LABEL = "agenthaul_lifetime_minutes";
export const CREATE_ID_LABEL = "agenthaul_create_id";
export const CREATE_SUFFIX_LABEL = "agenthaul_create_suffix";

/** Derive a deterministic 8-hex-char suffix from a create ID (used for short display names like Codespaces). */
export function createIdSuffix(createId: string): string {
  return createHash("sha256").update(createId).digest("hex").slice(0, 8);
}

/** Whether a machine's labels match the given create ID (exact `agenthaul_create_id` or Codespaces suffix). */
export function matchesCreateId(labels: Record<string, string>, createId: string): boolean {
  if (!createId) return false;
  const fullId = labels[CREATE_ID_LABEL];
  if (fullId !== undefined) return fullId === createId;
  const suffix = labels[CREATE_SUFFIX_LABEL];
  return suffix !== undefined && suffix.toLowerCase() === createIdSuffix(createId);
}

function isAmbiguousCreateError(error: unknown): boolean {
  return !(error instanceof ProviderError) || error.code === "timeout" || error.code === "unavailable" || error.code === "provider";
}

/**
 * Reconcile orphaned machines left behind by an ambiguous or aborted `provider.create()` call.
 * Lists machines matching `createId` and destroys each one; non-`not_found` destroy failures are
 * marked `needsReap: true` in the local ledger and logged loudly. Never throws.
 */
export async function reconcileOrphanCreate(
  provider: Provider,
  createId: string,
  options?: { ledgerPath?: string },
): Promise<string[]> {
  if (!createId || !provider.list) return [];
  let listed;
  try {
    listed = await provider.list();
  } catch (error) {
    log(
      `WARNING: failed to list ${provider.name} machines while reconciling partial create ${createId}: ${errorMessage(error)}. ` +
        `Run \`agenthaul reap\` to clean up any orphaned machine.`,
    );
    return [];
  }
  const matches = listed.filter((m) => matchesCreateId(m.labels, createId));
  const reconciled: string[] = [];
  for (const m of matches) {
    log(`Reconciling orphaned ${provider.name} machine ${m.id} from failed create ${createId}...`);
    try {
      await provider.destroy(m.id);
      reconciled.push(m.id);
    } catch (err) {
      if (isNotFound(err)) {
        reconciled.push(m.id);
        continue;
      }
      const message = errorMessage(err);
      markActiveSessionNeedsReap(provider.name, m.id, message, options?.ledgerPath, createId);
      log(
        `WARNING: failed to destroy orphaned ${provider.name} machine ${m.id} from failed create ${createId}: ${message}. ` +
          `Marked for reaping — run \`agenthaul reap\` to clean it up.`,
      );
    }
  }
  return reconciled;
}

/** Build consistent labels for an ephemeral machine (keys and values stay within 63 chars). */
export function ephemeralLabels(
  purpose: string,
  options: { lifetimeMinutes?: number; labels?: Record<string, string> } = {},
  now: Date = new Date(),
): Record<string, string> {
  const labels: Record<string, string> = {
    ...options.labels,
    [AGENTHAUL_LABEL]: purpose,
    [CREATED_AT_LABEL]: now.toISOString(),
  };
  if (options.lifetimeMinutes !== undefined && Number.isFinite(options.lifetimeMinutes) && options.lifetimeMinutes > 0) {
    labels[LIFETIME_MINUTES_LABEL] = String(options.lifetimeMinutes);
    labels[EXPIRES_AT_LABEL] = new Date(now.getTime() + Math.round(options.lifetimeMinutes * 60_000)).toISOString();
  }
  return labels;
}

export type DestroyEphemeralResult = { ok: true } | { ok: false; error: unknown };

/**
 * Destroy an ephemeral machine cleanly. Treats `not_found` as success; on any other failure,
 * marks the active session `needsReap: true` in the local ledger and logs a loud WARNING to stderr.
 */
export async function destroyEphemeral(
  machine: Machine,
  context?: string,
  ledgerPath?: string,
): Promise<DestroyEphemeralResult> {
  try {
    await machine.destroy();
    return { ok: true };
  } catch (error) {
    if (isNotFound(error)) return { ok: true };
    const message = errorMessage(error);
    markActiveSessionNeedsReap(machine.provider.name, machine.id, message, ledgerPath, machine.sessionId);
    const scope = context ? ` (${context})` : "";
    log(
      `WARNING: failed to destroy ephemeral ${machine.provider.name} machine ${machine.id}${scope}: ${message}. ` +
        `Marked for reaping — run \`agenthaul reap\` to clean it up.`,
    );
    return { ok: false, error };
  }
}

async function acquireSingle(spec: MachineSpec, purpose: string, options: AcquireOptions = {}): Promise<Machine> {
  const { provider } = spec;
  observer.getStore()?.admit(provider.name);
  throwIfAborted(options.signal);
  const lifetimeMinutes = !isPersistent(spec) && spec.lifetimeMinutes !== undefined &&
    Number.isFinite(spec.lifetimeMinutes) && spec.lifetimeMinutes > 0
    ? spec.lifetimeMinutes : DEFAULT_EPHEMERAL_LIFETIME_MINUTES;
  const estimatedMinutes = isPersistent(spec)
    ? options.estimatedMinutes ?? 1
    : Math.min(options.estimatedMinutes ?? lifetimeMinutes, lifetimeMinutes);
  let preflight = options.preflight;
  let preflightEstimate: CostPreflightEstimate | undefined = isCostPreflightEstimate(preflight) ? preflight : undefined;
  if (preflight?.provider && preflight.provider !== provider.name) {
    // Re-evaluate cost preflight if routing fell back to a different provider.
    const fallbackEstimate = preflightCost({
      provider: provider.name,
      purpose,
      fallbackMinutes: preflight.estimatedMinutes,
      ...(options.approveCost !== undefined ? { approved: options.approveCost } : {}),
      ...(options.usage !== undefined ? { config: options.usage } : {}),
      ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
    });
    preflightEstimate = fallbackEstimate;
    preflight = fallbackEstimate;
  }
  const reservation = reserveUsage({
    provider: provider.name, purpose, estimatedMinutes,
    ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
  });
  try {
    return await acquireReserved(spec, purpose, options, reservation, {
      lifetimeMinutes,
      estimatedMinutes,
      ...(preflight !== undefined ? { preflight } : {}),
      ...(preflightEstimate !== undefined ? { preflightEstimate } : {}),
    });
  } catch (error) {
    reservation.release();
    throw error;
  }
}

async function acquireReserved(
  spec: MachineSpec,
  purpose: string,
  options: AcquireOptions,
  reservation: UsageReservation,
  { lifetimeMinutes, estimatedMinutes, preflight, preflightEstimate }: {
    lifetimeMinutes: number;
    estimatedMinutes: number;
    preflight?: MachinePreflightEstimate;
    preflightEstimate?: CostPreflightEstimate;
  },
): Promise<Machine> {
  const { provider } = spec;
  const startedAt = options.now?.() ?? new Date();
  const { sessionId, ledgerPath } = reservation;
  if (!isPersistent(spec)) {
    const createId = sessionId;
    const labels: Record<string, string> = {
      ...ephemeralLabels(
        purpose,
        {
          lifetimeMinutes,
          ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
        },
        startedAt,
      ),
      [CREATE_ID_LABEL]: createId,
    };
    const reconcileOpts = { ledgerPath };
    const createPromise = provider.create({
      ...(spec.from !== undefined ? { from: spec.from } : {}),
      lifetimeMinutes,
      labels,
      idempotencyKey: createId,
    });
    let id: string;
    try {
      id = await raceAbort(createPromise, options.signal);
    } catch (error) {
      // Reconciliation can itself wait on provider I/O.
      reservation.release();
      if (options.signal?.aborted) {
        await reconcileOrphanCreate(provider, createId, reconcileOpts);
        const lateCleanup = createPromise.then(
          async (lateId) => {
            try {
              await provider.destroy(lateId);
            } catch (destroyError) {
              if (isNotFound(destroyError)) return;
              const msg = errorMessage(destroyError);
              markActiveSessionNeedsReap(provider.name, lateId, msg, ledgerPath, createId);
              log(
                `WARNING: failed to destroy late-created ${provider.name} machine ${lateId} after aborted create ${createId}: ${msg}. ` +
                  `Marked for reaping — run \`agenthaul reap\` to clean it up.`,
              );
            }
          },
          async () => {
            await reconcileOrphanCreate(provider, createId, reconcileOpts);
          },
        );
        trackDisposal(lateCleanup);
      } else if (isAmbiguousCreateError(error)) {
        await reconcileOrphanCreate(provider, createId, reconcileOpts);
      }
      throw error;
    }
    try {
      registerActiveSession({
        sessionId, provider: provider.name, machineId: id, purpose, mode: "ephemeral",
        startedAt: startedAt.toISOString(), lifetimeMinutes, estimatedMinutes, ledgerPath,
        ...(preflight?.estimatedMinutes !== undefined ? { preflightMinutes: preflight.estimatedMinutes } : {}),
        ...(preflight?.estimatedCostUsd !== undefined ? { preflightCostUsd: preflight.estimatedCostUsd } : {}),
        ...(preflight?.usdPerHour !== undefined ? { preflightUsdPerHour: preflight.usdPerHour } : {}),
        ...(labels[EXPIRES_AT_LABEL] ? { expiresAt: labels[EXPIRES_AT_LABEL] } : {}),
      }, reservation);
    } catch (error) {
      await provider.destroy(id).catch(cleanup => {
        markActiveSessionNeedsReap(provider.name, id, errorMessage(cleanup), ledgerPath, sessionId);
        log(`WARNING: failed to destroy ${provider.name} machine ${id} after registration failed.`);
      });
      throw error;
    }
    return new Machine(provider, id, true, {
      sessionId,
      purpose,
      mode: "ephemeral",
      startedAt,
      spec,
      ledgerPath,
      reservation,
      ...(preflight !== undefined ? { preflight } : {}),
      ...(preflightEstimate !== undefined ? { preflightEstimate } : {}),
      ...(options.deferObserve !== undefined ? { deferObserve: options.deferObserve } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }
  const { id, name } = spec.persistent;
  if (!id && !name) throw new Error(`The persistent machine for ${purpose} needs an id or a name.`);
  const info = await raceAbort(
    provider.lookup({
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
    }),
    options.signal,
  );
  const woke = info.state !== "running";
  if (woke) {
    log(`Waking ${provider.name} machine ${name ?? info.id}...`);
    await raceAbort(provider.wake(info.id), options.signal);
  }
  return new Machine(provider, info.id, false, {
    sessionId,
    purpose,
    mode: "persistent",
    startedAt,
    woke,
    spec,
    ledgerPath,
    reservation,
    ...(preflight !== undefined ? { preflight } : {}),
    ...(preflightEstimate !== undefined ? { preflightEstimate } : {}),
    ...(options.deferObserve !== undefined ? { deferObserve: options.deferObserve } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

/**
 * Get the machine a spec (or ordered fallback list) describes: boot a fresh one, or wake and
 * attach to the persistent one. When given multiple specs, automatically falls back on
 * `quota`/`unavailable` errors or when a persistent spec's queue depth exceeds `maxQueueDepth`.
 */
export async function acquire(
  spec: MachineSpecInput,
  purpose: string,
  options: FallbackAcquireOptions = {},
): Promise<Machine> {
  return acquireWithFallback(spec, purpose, acquireSingle, options);
}

/** Attach to a machine by id (e.g. a phone booted by an earlier `phone up`). */
export async function attach(provider: Provider, id: string, options: AttachOptions = {}): Promise<Machine> {
  const info = await provider.lookup({ id });
  const now = options.now ?? (() => new Date());
  return new Machine(provider, info.id, false, {
    purpose: options.purpose ?? "session",
    mode: "ephemeral",
    startedAt: now(),
    attached: true,
    ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
