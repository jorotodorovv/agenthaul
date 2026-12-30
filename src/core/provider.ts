// The contract every machine provider implements. Small on purpose: create or find a machine,
// run a bash script on it, move files, delete it. Everything else (long jobs, queues, uploads,
// the phone) is built once on top of these calls in Machine.

/** Why a provider call failed, for callers that branch on it. */
export type ProviderErrorCode = "not_found" | "unavailable" | "timeout" | "quota" | "unsupported" | "invalid" | "provider";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code: ProviderErrorCode,
    readonly provider: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}

export const isNotFound = (error: unknown): boolean => error instanceof ProviderError && error.code === "not_found";

export interface CreateInput {
  /** Snapshot, template or image to boot from (provider-specific id or slug). */
  from?: string;
  /** Hard lifetime: the provider deletes the machine after this long, even if nobody asks. */
  lifetimeMinutes?: number;
  labels: Record<string, string>;
  /** Optional idempotency key for safe create retries and partial-create reconciliation. */
  idempotencyKey?: string;
}

export type MachineState = "running" | "paused" | "stopped" | "starting";

export interface MachineInfo {
  id: string;
  state: MachineState;
}

export interface ListedMachine extends MachineInfo {
  /** Machine name or slug, when the provider names machines. */
  name?: string;
  labels: Record<string, string>;
  /** ISO 8601 timestamp when the machine (or claim) was created, if known. */
  createdAt?: string;
  /** ISO 8601 timestamp when the machine's lifetime runs out, if known. */
  expiresAt?: string;
}

export interface ExecResult {
  /** Exit code, or null when the command was killed by its timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Named machine images (snapshots), for providers that have them. Used by the phone image builder. */
export interface ImageStore {
  /** The image saved under `name`, or undefined when there is none. */
  get(name: string): Promise<{ id: string; label: string } | undefined>;
  /**
   * Save the machine's disk as the image `name`, described by `label`. When `replacing` holds the
   * name now, it loses the name first and keeps existing (delete it with `remove`).
   */
  save(machineId: string, name: string, label: string, replacing?: { id: string }): Promise<void>;
  /**
   * Optional staged capture without claiming a live slug, so callers can validate the new image on
   * a fresh machine before calling `promote()` (preserving any existing known-good image on failure).
   */
  stage?(machineId: string, label: string): Promise<{ id: string; label: string }>;
  /**
   * Promote a previously staged snapshot `stagedId` to the live `name` and `label`. If `replacing`
   * currently holds `name`, it loses `name` atomically and is restored if promotion fails.
   */
  promote?(stagedId: string, name: string, label: string, replacing?: { id: string }): Promise<void>;
  remove(id: string): Promise<void>;
}

export type CapabilitySupport = boolean | "unknown";

/** How a provider pauses or stops an idle/suspended machine. */
export type PauseSemantics = "suspend" | "auto" | "stop" | "none" | "unknown";

/** Static or declared capabilities of a machine provider. */
export interface ProviderCapabilities {
  kvm: CapabilitySupport;
  gpu: CapabilitySupport;
  macos: CapabilitySupport;
  persistent: CapabilitySupport;
  snapshots: CapabilitySupport;
  regions?: CapabilitySupport;
  pause?: PauseSemantics;
  os: "linux" | "macos" | "unknown";
}

export interface ProviderReachability {
  ok: boolean;
  message?: string;
  error?: string;
}

export interface CredentialPresence {
  /** Safe boolean presence map keyed by conventional env var names (never stores secret values). */
  explicit?: Readonly<Record<string, boolean>>;
  /** True when a custom SDK client was injected directly. */
  customClient?: boolean;
}

const CREDENTIAL_PRESENCE_SYMBOL = Symbol.for("agenthaul.credentialPresence");
const SECRET_REDACTOR_SYMBOL = Symbol.for("agenthaul.redactSecrets");

/**
 * Record safe, value-free credential-presence metadata for diagnostics (`agenthaul doctor`).
 * Uses shared `Symbol.for` non-enumerable properties so metadata works across dual-loaded
 * installations (e.g. a global CLI loading a config that imports a repo-local `agenthaul`),
 * and optional explicit secrets are held only inside a scrubbing closure — never exposed as data.
 */
export function recordCredentialPresence<T extends object>(
  target: T,
  presence: CredentialPresence,
  explicitSecrets: readonly (string | undefined)[] = [],
): T {
  const frozen: CredentialPresence = Object.freeze({
    ...(presence.explicit ? { explicit: Object.freeze({ ...presence.explicit }) } : {}),
    ...(presence.customClient ? { customClient: true } : {}),
  });
  Object.defineProperty(target, CREDENTIAL_PRESENCE_SYMBOL, {
    value: frozen,
    enumerable: false,
    writable: false,
    configurable: true,
  });

  const uniqueSecrets = [
    ...new Set(explicitSecrets.map((s) => s?.trim() ?? "").filter(Boolean)),
  ].sort((a, b) => b.length - a.length);
  if (uniqueSecrets.length > 0) {
    const scrub = (text: string): string => {
      let out = text;
      for (const secret of uniqueSecrets) out = out.split(secret).join("[redacted]");
      return out;
    };
    Object.defineProperty(target, SECRET_REDACTOR_SYMBOL, {
      value: scrub,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }
  return target;
}

/** Read value-free credential-presence metadata attached by built-in provider/runner factories. */
export function getCredentialPresence(target: object): CredentialPresence | undefined {
  const value = (target as Record<symbol, unknown>)[CREDENTIAL_PRESENCE_SYMBOL];
  return typeof value === "object" && value !== null ? (value as CredentialPresence) : undefined;
}

/** Redact any explicit secrets associated with a provider or runner instance from diagnostic text. */
export function redactTargetSecrets(target: object | undefined, text: string): string {
  if (!target) return text;
  const scrub = (target as Record<symbol, unknown>)[SECRET_REDACTOR_SYMBOL];
  return typeof scrub === "function" ? (scrub as (value: string) => string)(text) : text;
}

export interface Provider {
  readonly name: string;
  /** Optional static capability declaration used to validate configs before booting a machine. */
  readonly capabilities?: ProviderCapabilities;
  /**
   * Longest script one `exec` may run. Longer work runs as a detached job on the machine that
   * agenthaul polls, so provider caps (Freestyle's 5 minutes, Instabox's 10) never cut it off.
   */
  readonly maxExecMs: number;
  /** Boot a fresh machine; resolves once commands can run on it. Returns its id. */
  create(input: CreateInput): Promise<string>;
  /** Find an existing machine by id, or by name where the provider names machines. */
  lookup(ref: { id?: string; name?: string }): Promise<MachineInfo>;
  /** Make a paused or stopped machine run again. */
  wake(id: string): Promise<void>;
  /** Pause a running machine while preserving its processes, when supported. */
  suspend?(id: string): Promise<void>;
  /** Run a bash script. A non-zero exit is a result, not an error; transport failures throw. */
  exec(id: string, script: string, options: { timeoutMs: number }): Promise<ExecResult>;
  write(id: string, path: string, data: Uint8Array): Promise<void>;
  /** Read a file; throws a `not_found` ProviderError when it does not exist. */
  read(id: string, path: string): Promise<Uint8Array>;
  /** Delete the machine (or, for a static host, release it). Deleting a missing machine is not an error. */
  destroy(id: string): Promise<void>;
  /** List machines known to this provider (or active claims on a static pool). Optional. */
  list?(): Promise<ListedMachine[]>;
  /** Optional read-only reachability check for diagnostics when `list()` is best-effort. */
  checkReachability?(
    ref?: { id?: string; name?: string },
    options?: { signal?: AbortSignal },
  ): Promise<ProviderReachability>;
  readonly images?: ImageStore;
}
