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

export type * from "../shared/sdk/provider.js";
