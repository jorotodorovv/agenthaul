import { getProviderCapabilities } from "../capabilities.js";
import { queueDepth } from "./lease.js";
import { log } from "./log.js";
import { isPersistent, type AcquireOptions, type Machine, type MachineSpec } from "./machine.js";
import { ProviderError, type CapabilitySupport, type PauseSemantics, type Provider, type ProviderErrorCode } from "./provider.js";

/** A single machine spec or an ordered list of fallback machine specs (primary first). */
export type MachineSpecInput = MachineSpec | readonly MachineSpec[];

/** Provider error codes that trigger automatic fallback to the next configured spec. */
export const DEFAULT_FALLBACK_ERROR_CODES: readonly ProviderErrorCode[] = ["quota", "unavailable"];

/** Capability constraints evaluated against `ProviderCapabilities` metadata. */
export interface CapabilityRequirements {
  /** Require KVM (`/dev/kvm`) support. */
  kvm?: boolean;
  /** Require GPU support. */
  gpu?: boolean;
  /** Require macOS support. */
  macos?: boolean;
  /** Require persistent machine support. */
  persistent?: boolean;
  /** Require named machine snapshot support. */
  snapshots?: boolean;
  /** Require region selection support. */
  regions?: boolean;
  /** Require a specific operating system. */
  os?: "linux" | "macos";
  /** Require one of these pause semantics (e.g. `"suspend"` or `["suspend", "auto"]`). */
  pause?: PauseSemantics | readonly PauseSemantics[];
  /**
   * How to treat `"unknown"` capability values (e.g. host-dependent SSH capabilities).
   * - `"allow"` (default): `"unknown"` is treated as eligible; only explicit mismatches are excluded.
   * - `"exclude"`: `"unknown"` is excluded; only explicit matches pass.
   */
  unknown?: "allow" | "exclude";
}

/** Generic options for filtering and ordering candidate machine specs. */
export interface RouteOptions {
  /** Filter out specs whose provider capabilities do not satisfy these requirements. */
  require?: CapabilityRequirements;
  /** Stably prefer persistent specs before ephemeral specs. */
  preferPersistent?: boolean;
  /** Optional consumer-supplied comparator for custom ordering policy (stable sort). */
  rank?: (a: MachineSpec, b: MachineSpec) => number;
}

/** Diagnostic payload emitted when acquisition falls back from one spec to the next. */
export interface FallbackEvent {
  /** Candidate index that was skipped (0-based). */
  index: number;
  /** Total number of candidates in the ordered list. */
  total: number;
  /** Spec that failed or was skipped. */
  from: MachineSpec;
  /** Next spec being attempted. */
  to: MachineSpec;
  /** Why fallback occurred (`"quota"`, `"unavailable"`, `"queue_depth"`, or a custom error code). */
  reason: ProviderErrorCode | "queue_depth";
  /** Human-readable explanation. */
  detail: string;
  /** Underlying error when fallback was triggered by a `ProviderError`. */
  error?: ProviderError;
  /** Observed queue depth when fallback was triggered by `maxQueueDepth`. */
  queueDepth?: number;
}

export interface FallbackAcquireOptions extends AcquireOptions {
  /** Provider error codes that trigger fallback. Default: `["quota", "unavailable"]`. */
  fallbackErrorCodes?: readonly ProviderErrorCode[];
  /** Queue name used to inspect `maxQueueDepth` on persistent specs. */
  queueName?: string;
  /** Optional callback invoked whenever acquisition falls back to the next spec. */
  onFallback?: (event: FallbackEvent) => void;
}

/** Normalize a single spec or ordered fallback list into a non-empty array of specs. */
export function normalizeMachineSpecs(input: MachineSpecInput): MachineSpec[] {
  const list = Array.isArray(input) ? [...input] : [input];
  if (list.length === 0) {
    throw new Error("Machine spec list must contain at least one spec.");
  }
  return list;
}

function matchBoolCap(
  actual: CapabilitySupport | undefined,
  required: boolean | undefined,
  allowUnknown: boolean,
): boolean {
  if (required === undefined) return true;
  if (actual === undefined || actual === "unknown") return allowUnknown;
  return actual === required;
}

/** Return true when `provider`'s declared or known capabilities satisfy `requirements`. */
export function matchesCapabilities(
  provider: Pick<Provider, "name" | "capabilities" | "images">,
  requirements: CapabilityRequirements,
): boolean {
  const caps = getProviderCapabilities(provider);
  const allowUnknown = (requirements.unknown ?? "allow") === "allow";

  if (!matchBoolCap(caps.kvm, requirements.kvm, allowUnknown)) return false;
  if (!matchBoolCap(caps.gpu, requirements.gpu, allowUnknown)) return false;
  if (!matchBoolCap(caps.macos, requirements.macos, allowUnknown)) return false;
  if (!matchBoolCap(caps.persistent, requirements.persistent, allowUnknown)) return false;
  if (!matchBoolCap(caps.snapshots, requirements.snapshots, allowUnknown)) return false;
  if (!matchBoolCap(caps.regions, requirements.regions, allowUnknown)) return false;

  if (requirements.os !== undefined) {
    if (caps.os === "unknown") {
      if (!allowUnknown) return false;
    } else if (caps.os !== requirements.os) {
      return false;
    }
  }

  if (requirements.pause !== undefined) {
    const allowed = Array.isArray(requirements.pause) ? requirements.pause : [requirements.pause];
    const actualPause: PauseSemantics = caps.pause ?? "unknown";
    if (actualPause === "unknown") {
      if (!allowed.includes("unknown") && !allowUnknown) return false;
    } else if (!allowed.includes(actualPause)) {
      return false;
    }
  }

  return true;
}

/**
 * Filter and order candidate `MachineSpec`s against provider capability metadata and optional
 * consumer policy. Does not mutate the input array.
 */
export function routeSpecs(specs: readonly MachineSpec[], options: RouteOptions = {}): MachineSpec[] {
  const req = options.require;
  let result = req
    ? specs.filter((spec) => matchesCapabilities(spec.provider, req))
    : [...specs];

  if (options.preferPersistent) {
    result = result.slice().sort((a, b) => Number(isPersistent(b)) - Number(isPersistent(a)));
  }

  if (options.rank) {
    const rank = options.rank;
    result = result.slice().sort(rank);
  }

  return result;
}

/** True when `error` is a `ProviderError` whose code is eligible for provider fallback. */
export function isFallbackError(
  error: unknown,
  codes: readonly ProviderErrorCode[] = DEFAULT_FALLBACK_ERROR_CODES,
): error is ProviderError {
  return error instanceof ProviderError && codes.includes(error.code);
}

/**
 * Acquire a machine from an ordered list of candidate specs, falling back to the next spec when:
 * - `acquireSingle()` throws a `ProviderError` with an eligible fallback code (`quota` or `unavailable` by default), or
 * - a persistent candidate's FIFO queue depth exceeds its configured `maxQueueDepth`.
 *
 * Non-fallback errors (e.g. `invalid`, `unsupported`, `not_found`) fail fast without trying later specs.
 */
export async function acquireWithFallback(
  specs: MachineSpecInput,
  purpose: string,
  acquireSingle: (spec: MachineSpec, purpose: string, options: AcquireOptions) => Promise<Machine>,
  options: FallbackAcquireOptions = {},
): Promise<Machine> {
  const candidates = normalizeMachineSpecs(specs);
  const codes = options.fallbackErrorCodes ?? DEFAULT_FALLBACK_ERROR_CODES;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!candidate) continue;
    const next = candidates[i + 1];

    let machine: Machine;
    try {
      machine = await acquireSingle(candidate, purpose, options);
    } catch (error) {
      if (next && isFallbackError(error, codes)) {
        const detail = error.message.split("\n")[0] ?? error.code;
        log(
          `Fallback from ${candidate.provider.name} (${error.code}: ${detail}); trying ${next.provider.name} (${i + 2}/${candidates.length}).`,
        );
        options.onFallback?.({
          index: i,
          total: candidates.length,
          from: candidate,
          to: next,
          reason: error.code,
          detail,
          error,
        });
        continue;
      }
      throw error;
    }

    if (
      next &&
      options.queueName &&
      isPersistent(candidate) &&
      candidate.queue !== false &&
      candidate.maxQueueDepth !== undefined
    ) {
      const depth = await queueDepth(machine, options.queueName);
      if (depth > candidate.maxQueueDepth) {
        await machine.close().catch(() => undefined);
        const detail = `queue depth ${depth} exceeds maxQueueDepth ${candidate.maxQueueDepth}`;
        log(
          `Fallback from ${candidate.provider.name} (${detail}); trying ${next.provider.name} (${i + 2}/${candidates.length}).`,
        );
        options.onFallback?.({
          index: i,
          total: candidates.length,
          from: candidate,
          to: next,
          reason: "queue_depth",
          detail,
          queueDepth: depth,
        });
        continue;
      }
    }

    return machine;
  }

  throw new Error("No machine spec succeeded.");
}
