import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { errorMessage } from "./json.js";
import { log } from "./log.js";
import { currentUsagePolicy, type ActiveSession, type UsageRecord, type UsageReservation } from "./usage.js";

export const CONTROL_PLANE_URL_ENV = "AGENTHAUL_CONTROL_PLANE_URL";
export const CONTROL_PLANE_HOST_ENV = "AGENTHAUL_CONTROL_PLANE_HOST";
export const CONTROL_PLANE_TOKEN_ENV = "AGENTHAUL_CONTROL_PLANE_TOKEN";
export const CONTROL_PLANE_OPERATOR_TOKEN_ENV = "AGENTHAUL_CONTROL_PLANE_OPERATOR_TOKEN";

export const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MIN_TOKEN_LENGTH = 32;
const DEFAULT_COORD_TIMEOUT_MS = 5_000;
const DEFAULT_API_TIMEOUT_MS = 15_000;
const BUDGET_RENEW_INTERVAL_MS = 3 * 60_000;
const PHONE_RENEW_INTERVAL_MS = 10 * 60_000;

export interface HostControlPlaneConfig {
  url: URL;
  hostId: string;
  token: string;
}

export interface OperatorControlPlaneConfig {
  url: URL;
  token: string;
}

export interface ControlPlaneRunPayload {
  id: string;
  scope?: string;
  root: string;
  project: string;
  branch?: string;
  sha?: string;
  tool: string;
  pid?: number;
  cancellable?: boolean;
  started: number;
  ended?: number;
  status: string;
  provider?: string;
  machine?: string;
  owned?: boolean;
  files?: number;
  bytes?: number;
  stages?: { at: number; name: string; durationMs?: number; status?: string }[];
  details?: Record<string, unknown>;
}

export interface ControlPlaneStepPayload {
  runId: string;
  seqKey: string;
  at: number;
  name: string;
  durationMs?: number;
  status?: string;
}

export interface ControlPlaneLogChunkPayload {
  runId: string;
  chunkId: string;
  stream: string;
  step: string;
  offset: number;
  text: string;
}

export interface ControlPlaneIngestBatch {
  runs?: ControlPlaneRunPayload[];
  steps?: ControlPlaneStepPayload[];
  logs?: ControlPlaneLogChunkPayload[];
  usage?: UsageRecord[];
  activeSessions?: ActiveSession[];
  replaceActiveSessions?: boolean;
  snapshotHealth?: {
    provider: string;
    snapshot: string;
    snapshotId: string;
    consecutiveFailures: number;
    rebuildAttempts: number;
    lastSuccessAt?: string;
    lastFailureAt?: string;
    lastError?: string;
  }[];
  reusablePhones?: {
    machineId: string;
    provider: string;
    scope: string;
    status: string;
    reuseCount: number;
    maxReuses: number;
    expiresAt?: string;
  }[];
  leases?: {
    run: string;
    state: string;
    ahead: number | null;
    updated: number;
  }[];
}

export interface ControlPlaneHeartbeatPayload {
  label?: string;
  mode?: "laptop" | "vm" | "ci" | "other";
  version?: string;
  workspaceName?: string;
  projects?: string[];
  maxPhones?: number;
  capabilities?: string[];
}

export interface BudgetReserveResult {
  admitted: boolean;
  reservationId: string;
  expiresAt: number;
  warning?: string;
  reason?: string;
}

export interface PhoneSlotReserveResult {
  admitted: boolean;
  reservationId: string;
  expiresAt: number;
  activePhones: number;
  maxPhones: number;
  reason?: string;
}

export function validateControlPlaneUrl(raw: string): URL {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Set control-plane URL to an HTTPS origin (HTTP allowed on loopback).");
  }
  const normalizedPath = parsed.pathname === "" ? "/" : parsed.pathname;
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    normalizedPath !== "/" ||
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback))
  ) {
    throw new Error("Set control-plane URL to an HTTPS origin (HTTP allowed on loopback).");
  }
  return new URL(parsed.origin);
}

export function validateHostId(raw: string): string {
  const trimmed = raw.trim();
  if (!HOST_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid control-plane host id "${trimmed}". Expected lowercase slug matching ${HOST_ID_RE.source}.`,
    );
  }
  return trimmed;
}

function defaultHostId(): string {
  const cleaned = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return HOST_ID_RE.test(cleaned) ? cleaned : "local-host";
}

export function validateControlPlaneToken(raw: string | undefined, envName: string): string {
  const token = raw?.trim() ?? "";
  if (token.length < MIN_TOKEN_LENGTH || /[\s\r\n\0]/.test(token)) {
    throw new Error(`Set ${envName} to a random bearer token of at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  return token;
}

/**
 * Resolve host-scoped control-plane configuration (for daemon sync, budget admission, and phone slots).
 * Returns `undefined` when no control-plane URL is configured so local-only workflows stay untouched.
 */
export function resolveHostControlPlane(
  explicit?: { url?: string; host?: string; token?: string },
  env: NodeJS.ProcessEnv = process.env,
): HostControlPlaneConfig | undefined {
  const rawUrl = explicit?.url?.trim() || env[CONTROL_PLANE_URL_ENV]?.trim();
  if (!rawUrl) return undefined;
  const url = validateControlPlaneUrl(rawUrl);
  const rawHost = explicit?.host?.trim() || env[CONTROL_PLANE_HOST_ENV]?.trim() || defaultHostId();
  const hostId = validateHostId(rawHost);
  const token = validateControlPlaneToken(explicit?.token ?? env[CONTROL_PLANE_TOKEN_ENV], CONTROL_PLANE_TOKEN_ENV);
  return { url, hostId, token };
}

/** Resolve operator-scoped control-plane configuration (for `agenthaul dashboard status|hosts|usage|hook`). */
export function resolveOperatorControlPlane(
  explicit?: { url?: string; token?: string },
  env: NodeJS.ProcessEnv = process.env,
): OperatorControlPlaneConfig {
  const rawUrl = explicit?.url?.trim() || env[CONTROL_PLANE_URL_ENV]?.trim();
  if (!rawUrl) {
    throw new Error(`Set ${CONTROL_PLANE_URL_ENV} (or pass --sync-url) to your control-plane HTTPS origin.`);
  }
  const url = validateControlPlaneUrl(rawUrl);
  const token = validateControlPlaneToken(
    explicit?.token ?? env[CONTROL_PLANE_OPERATOR_TOKEN_ENV],
    CONTROL_PLANE_OPERATOR_TOKEN_ENV,
  );
  return { url, token };
}

type CoordOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; denied: true; reason: string }
  | { ok: false; denied: false; error: string };

export class ControlPlaneClient {
  private readonly send: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly baseUrl: URL,
    private readonly token: string,
    options: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
  ) {
    this.send = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  }

  private async request(
    path: string,
    init: { method?: "GET" | "POST"; body?: unknown; idempotencyKey?: string; timeoutMs?: number } = {},
  ): Promise<Response> {
    const endpoint = new URL(path, this.baseUrl);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    return this.send(endpoint, {
      method: init.method ?? "GET",
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
    });
  }

  private async jsonOrThrow<T>(response: Response, label: string): Promise<T> {
    if (!response.ok) {
      throw new Error(`Control plane ${label} returned HTTP ${response.status}.`);
    }
    return (await response.json()) as T;
  }

  // Host-scoped endpoints (require per-host ingest token)

  async heartbeat(hostId: string, payload: ControlPlaneHeartbeatPayload): Promise<{
    ok: boolean;
    host?: unknown;
    pendingActions?: { kind: "reap"; hookId: string }[];
  }> {
    const res = await this.request(`/v1/hosts/${hostId}/heartbeat`, { method: "POST", body: payload });
    return this.jsonOrThrow(res, "heartbeat");
  }

  async ingest(hostId: string, batch: ControlPlaneIngestBatch, idempotencyKey: string = randomUUID()): Promise<{
    ok: boolean;
    deduplicated: boolean;
    runs: number;
    steps: number;
    logs: number;
    r2OffloadedLogs: number;
    usage: number;
    activeSessions: number;
    snapshotHealth: number;
    reusablePhones: number;
    leases: number;
  }> {
    const res = await this.request(`/v1/hosts/${hostId}/ingest`, {
      method: "POST",
      body: batch,
      idempotencyKey,
    });
    return this.jsonOrThrow(res, "ingest");
  }

  async reserveBudget(
    hostId: string,
    payload: {
      sessionId: string;
      provider: string;
      purpose: string;
      estimatedMinutes: number;
      billingMultiplier?: number;
    },
  ): Promise<CoordOutcome<BudgetReserveResult>> {
    try {
      const res = await this.request(`/v1/hosts/${hostId}/budget/reserve`, {
        method: "POST",
        body: payload,
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
      if (res.status === 409) {
        const body = (await res.json().catch(() => ({}))) as { reason?: string; error?: string };
        return {
          ok: false,
          denied: true,
          reason: body.reason || body.error || `Global budget/concurrency limit reached for ${payload.provider}.`,
        };
      }
      if (!res.ok) {
        return { ok: false, denied: false, error: `HTTP ${res.status}` };
      }
      return { ok: true, data: (await res.json()) as BudgetReserveResult };
    } catch (error) {
      return { ok: false, denied: false, error: errorMessage(error) };
    }
  }

  async renewBudget(hostId: string, reservationId: string): Promise<boolean> {
    try {
      const res = await this.request(`/v1/hosts/${hostId}/budget/renew`, {
        method: "POST",
        body: { reservationId },
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async releaseBudget(hostId: string, reservationId: string): Promise<void> {
    try {
      await this.request(`/v1/hosts/${hostId}/budget/release`, {
        method: "POST",
        body: { reservationId },
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
    } catch {
      // Best effort: server TTL expires stale reservations automatically.
    }
  }

  async reservePhoneSlot(
    hostId: string,
    payload: { reservationId: string; root: string; phoneId?: string; ttlMs?: number },
  ): Promise<CoordOutcome<PhoneSlotReserveResult>> {
    try {
      const res = await this.request(`/v1/hosts/${hostId}/phones/reserve`, {
        method: "POST",
        body: payload,
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
      if (res.status === 409) {
        const body = (await res.json().catch(() => ({}))) as { reason?: string; error?: string };
        return {
          ok: false,
          denied: true,
          reason: body.reason || body.error || "Global phone limit reached across connected hosts.",
        };
      }
      if (!res.ok) {
        return { ok: false, denied: false, error: `HTTP ${res.status}` };
      }
      return { ok: true, data: (await res.json()) as PhoneSlotReserveResult };
    } catch (error) {
      return { ok: false, denied: false, error: errorMessage(error) };
    }
  }

  async openPhoneSlot(hostId: string, reservationId: string, phoneId: string): Promise<void> {
    try {
      await this.request(`/v1/hosts/${hostId}/phones/open`, {
        method: "POST",
        body: { reservationId, phoneId },
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
    } catch {
      // Best effort
    }
  }

  async renewPhoneSlot(hostId: string, reservationId: string): Promise<boolean> {
    try {
      const res = await this.request(`/v1/hosts/${hostId}/phones/renew`, {
        method: "POST",
        body: { reservationId },
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async releasePhoneSlot(hostId: string, target: { reservationId?: string; phoneId?: string }): Promise<void> {
    try {
      await this.request(`/v1/hosts/${hostId}/phones/release`, {
        method: "POST",
        body: target,
        timeoutMs: DEFAULT_COORD_TIMEOUT_MS,
      });
    } catch {
      // Best effort
    }
  }

  // Operator-scoped endpoints (require OPERATOR_TOKEN)

  async status(filters?: { host?: string; provider?: string; tool?: string; status?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (filters?.host) params.set("host", filters.host);
    if (filters?.provider) params.set("provider", filters.provider);
    if (filters?.tool) params.set("tool", filters.tool);
    if (filters?.status) params.set("status", filters.status);
    const qs = params.toString();
    const res = await this.request(`/api/status${qs ? `?${qs}` : ""}`);
    return this.jsonOrThrow(res, "status");
  }

  async hosts(): Promise<{ hosts: unknown[] }> {
    const res = await this.request("/api/hosts");
    return this.jsonOrThrow(res, "hosts");
  }

  async usage(options?: { month?: string; host?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (options?.month) params.set("month", options.month);
    if (options?.host) params.set("host", options.host);
    const qs = params.toString();
    const res = await this.request(`/api/usage${qs ? `?${qs}` : ""}`);
    return this.jsonOrThrow(res, "usage");
  }

  async listHooks(): Promise<{ hooks: unknown[] }> {
    const res = await this.request("/api/hooks");
    return this.jsonOrThrow(res, "hooks");
  }

  async scheduleHook(
    input: { kind: "wake" | "reap"; target: string; dueAt: number; payload?: Record<string, unknown> },
    idempotencyKey: string = randomUUID(),
  ): Promise<unknown> {
    const res = await this.request("/api/hooks/schedule", {
      method: "POST",
      body: input,
      idempotencyKey,
    });
    return this.jsonOrThrow(res, "hook schedule");
  }

  async cancelHook(id: string): Promise<unknown> {
    const res = await this.request(`/api/hooks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
    return this.jsonOrThrow(res, "hook cancel");
  }
}

/**
 * Optionally coordinate a local `UsageReservation` with the remote Cloudflare control plane.
 * - No-op when `AGENTHAUL_CONTROL_PLANE_URL` is unset.
 * - Hard-rejects when control plane denies admission (HTTP 409) unless policy is `warn`.
 * - Gracefully falls back to the local reservation when the control plane is offline/unreachable.
 */
export async function attachGlobalBudgetReservation(
  localReservation: UsageReservation,
  input: {
    provider: string;
    purpose: string;
    estimatedMinutes: number;
    billingMultiplier?: number;
  },
  options: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {},
): Promise<UsageReservation> {
  const env = options.env ?? process.env;
  let config: HostControlPlaneConfig | undefined;
  try {
    config = resolveHostControlPlane(undefined, env);
  } catch (error) {
    log(`Warning: invalid control-plane configuration (${errorMessage(error)}); using local budget admission.`);
    return localReservation;
  }
  if (!config) return localReservation;

  const client = new ControlPlaneClient(config.url, config.token, {
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  });
  const outcome = await client.reserveBudget(config.hostId, {
    sessionId: localReservation.sessionId,
    provider: input.provider,
    purpose: input.purpose,
    estimatedMinutes: input.estimatedMinutes,
    ...(input.billingMultiplier !== undefined ? { billingMultiplier: input.billingMultiplier } : {}),
  });

  if (!outcome.ok) {
    if (outcome.denied) {
      const policy = currentUsagePolicy();
      if (policy?.enforce === "warn") {
        log(`Warning: ${outcome.reason}`);
        return localReservation;
      }
      localReservation.release();
      throw new Error(outcome.reason);
    }
    log(`Warning: control plane unreachable for budget admission (${outcome.error}); falling back to local ledger.`);
    return localReservation;
  }

  if (outcome.data.warning) {
    log(`Warning: ${outcome.data.warning}`);
  }

  const hostId = config.hostId;
  const reservationId = outcome.data.reservationId;
  const renewTimer = setInterval(() => {
    void client.renewBudget(hostId, reservationId);
  }, BUDGET_RENEW_INTERVAL_MS);
  renewTimer.unref();

  let released = false;
  return {
    sessionId: localReservation.sessionId,
    ledgerPath: localReservation.ledgerPath,
    release() {
      if (released) return;
      released = true;
      clearInterval(renewTimer);
      localReservation.release();
      void client.releaseBudget(hostId, reservationId);
    },
  };
}

export interface CoordinatedPhoneLease {
  keep: (id: string) => void;
  release: () => void;
}

/**
 * Optionally coordinate a local phone slot reservation with the remote Cloudflare control plane.
 * - No-op when `AGENTHAUL_CONTROL_PLANE_URL` is unset.
 * - Returns `undefined` (and releases the local slot) when global phone capacity is exhausted (HTTP 409).
 * - Gracefully falls back to the local slot when the control plane is offline/unreachable.
 */
export async function coordinateGlobalPhoneSlot(
  localLease: CoordinatedPhoneLease,
  input: { root: string; reservationId?: string; onHeldRelease?: (phoneId: string, releaseRemote: () => void) => void },
  options: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {},
): Promise<CoordinatedPhoneLease | undefined> {
  const env = options.env ?? process.env;
  let config: HostControlPlaneConfig | undefined;
  try {
    config = resolveHostControlPlane(undefined, env);
  } catch (error) {
    log(`Warning: invalid control-plane configuration (${errorMessage(error)}); using local phone slot.`);
    return localLease;
  }
  if (!config) return localLease;

  const reservationId = input.reservationId ?? randomUUID();
  const client = new ControlPlaneClient(config.url, config.token, {
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  });
  const outcome = await client.reservePhoneSlot(config.hostId, {
    reservationId,
    root: input.root,
  });

  if (!outcome.ok) {
    if (outcome.denied) {
      localLease.release();
      return undefined;
    }
    log(`Warning: control plane unreachable for phone slot coordination (${outcome.error}); falling back to local slot.`);
    return localLease;
  }

  const hostId = config.hostId;
  let held = false;
  let remoteReleased = false;
  let openedPhoneId: string | undefined;
  const renewTimer = setInterval(() => {
    void client.renewPhoneSlot(hostId, reservationId);
  }, PHONE_RENEW_INTERVAL_MS);
  renewTimer.unref();

  const releaseRemote = () => {
    if (remoteReleased) return;
    remoteReleased = true;
    clearInterval(renewTimer);
    void client.releasePhoneSlot(hostId, {
      reservationId,
      ...(openedPhoneId ? { phoneId: openedPhoneId } : {}),
    });
  };

  let released = false;
  return {
    keep(phoneId: string) {
      if (held) return;
      held = true;
      openedPhoneId = phoneId;
      localLease.keep(phoneId);
      input.onHeldRelease?.(phoneId, releaseRemote);
      void client.openPhoneSlot(hostId, reservationId, phoneId);
    },
    release() {
      if (released) return;
      released = true;
      localLease.release();
      if (!held) releaseRemote();
    },
  };
}

/** Notify the control plane (best-effort) when a phone machine is destroyed outside its original slot handle. */
export function releaseGlobalPhoneIds(ids: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
  if (!ids.length) return;
  let config: HostControlPlaneConfig | undefined;
  try {
    config = resolveHostControlPlane(undefined, env);
  } catch {
    return;
  }
  if (!config) return;
  const client = new ControlPlaneClient(config.url, config.token);
  for (const phoneId of ids) {
    void client.releasePhoneSlot(config.hostId, { phoneId });
  }
}
