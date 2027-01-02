import {
  authorizedHeader,
  configuredHosts,
  HOST_ID_RE,
  IDEMPOTENCY_KEY_RE,
  resolveHostToken,
} from "./auth.js";
import { DASHBOARD_HTML } from "./dashboard-html.js";
import {
  ControlPlaneStore,
  currentUtcMonth,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_PHONES,
  DEFAULT_RETENTION_DAYS,
  parseMonth,
} from "./store.js";
import type {
  BudgetReserveRequest,
  ControlPlanePolicy,
  HostHeartbeatInput,
  HostRegistration,
  IngestBatch,
  PhoneSlotReserveRequest,
  ProviderBudget,
} from "./types.js";

export interface ControlPlaneEnv {
  HOSTS?: HostRegistration[];
  OPERATOR_TOKEN?: string;
  HOST_TOKENS?: string;
  MAX_PHONES?: number;
  MAX_CONCURRENT?: number;
  RETENTION_DAYS?: number;
  BUDGET_MODE?: "hard" | "warn";
  BUDGETS?: Record<string, ProviderBudget>;
  WORKSPACE_CONTROLLER_URL?: string;
  WORKSPACE_CONTROLLER_TOKEN?: string;
}

const MAX_INGEST_BYTES = 512 * 1024;
const MAX_SMALL_BODY_BYTES = 16 * 1024;
const MAX_BATCH_ITEMS = 500;
const DASHBOARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function jsonReply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function policyFromEnv(env: ControlPlaneEnv): ControlPlanePolicy {
  const maxPhones =
    typeof env.MAX_PHONES === "number" && Number.isSafeInteger(env.MAX_PHONES) && env.MAX_PHONES > 0
      ? env.MAX_PHONES
      : DEFAULT_MAX_PHONES;
  const maxConcurrent =
    typeof env.MAX_CONCURRENT === "number" && Number.isSafeInteger(env.MAX_CONCURRENT) && env.MAX_CONCURRENT > 0
      ? env.MAX_CONCURRENT
      : DEFAULT_MAX_CONCURRENT;
  const retentionDays =
    typeof env.RETENTION_DAYS === "number" && Number.isSafeInteger(env.RETENTION_DAYS) && env.RETENTION_DAYS > 0
      ? env.RETENTION_DAYS
      : DEFAULT_RETENTION_DAYS;
  const enforce = env.BUDGET_MODE === "warn" ? "warn" : "hard";
  const budgets =
    env.BUDGETS && typeof env.BUDGETS === "object" && !Array.isArray(env.BUDGETS) ? env.BUDGETS : undefined;
  return {
    enforce,
    maxConcurrent,
    maxPhones,
    retentionDays,
    ...(budgets ? { budgets } : {}),
  };
}

export function validateControllerUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return null;
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) return null;
  return parsed;
}

async function readJsonBody(request: Request, maxBytes: number): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  if (!request.body) return { ok: false, status: 400, error: "Request body required" };
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder();
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return { ok: false, status: 413, error: "Payload too large" };
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Expected JSON object" };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON" };
  }
}

function validateIngestBatch(raw: unknown): { ok: true; batch: IngestBatch } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "Expected ingest object" };
  const obj = raw as Record<string, unknown>;
  const arrayKeys = [
    "runs",
    "steps",
    "logs",
    "usage",
    "activeSessions",
    "snapshotHealth",
    "reusablePhones",
    "leases",
  ] as const;
  let totalItems = 0;
  for (const key of arrayKeys) {
    const val = obj[key];
    if (val !== undefined && !Array.isArray(val)) return { ok: false, error: `Expected array for ${key}` };
    if (Array.isArray(val)) totalItems += val.length;
  }
  if (totalItems > MAX_BATCH_ITEMS) return { ok: false, error: `Batch exceeds ${MAX_BATCH_ITEMS} items` };
  if (obj.replaceActiveSessions !== undefined && typeof obj.replaceActiveSessions !== "boolean") {
    return { ok: false, error: "Expected boolean for replaceActiveSessions" };
  }
  return { ok: true, batch: obj as IngestBatch };
}

export interface RouteDecision {
  kind: "public-html" | "health" | "operator" | "host";
  hostId?: string;
}

/**
 * Authorize an incoming request at the Worker edge before forwarding into the Durable Object.
 * Enforces strict separation between operator and per-host ingest credentials.
 */
export function authorizeRequest(request: Request, env: ControlPlaneEnv): Response | RouteDecision {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/" && request.method === "GET") {
    return { kind: "public-html" };
  }
  if (path === "/api/health" && request.method === "GET") {
    return { kind: "health" };
  }

  const authHeader = request.headers.get("Authorization");

  if (path.startsWith("/api/")) {
    if (!authorizedHeader(authHeader, env.OPERATOR_TOKEN)) {
      return jsonReply({ error: "Unauthorized" }, 401);
    }
    return { kind: "operator" };
  }

  const hostMatch = /^\/v1\/hosts\/([a-z0-9-]+)\/(heartbeat|ingest|budget\/(?:reserve|renew|release)|phones\/(?:reserve|open|renew|release))$/.exec(
    path,
  );
  if (hostMatch) {
    if (request.method !== "POST") return jsonReply({ error: "Method not allowed" }, 405);
    const hostId = hostMatch[1] ?? "";
    const hosts = configuredHosts(env.HOSTS);
    const registered = hosts.find((h) => h.id === hostId);
    const hostToken = registered ? resolveHostToken(env.HOST_TOKENS, env.OPERATOR_TOKEN, hostId) : undefined;
    if (!authorizedHeader(authHeader, hostToken)) {
      return jsonReply({ error: "Unauthorized" }, 401);
    }
    return { kind: "host", hostId };
  }

  return jsonReply({ error: "Unknown route" }, 404);
}

export interface ControlPlaneRuntimeHooks {
  onMutated?: () => void;
  scheduleAlarm?: (at: number | undefined) => Promise<void> | void;
  now?: () => number;
  fetchFn?: typeof fetch;
  sseDurationMs?: number;
  ssePollMs?: number;
  getVersion?: () => number;
}

/**
 * Core HTTP request handler executed inside the ControlPlane Durable Object (and in unit tests).
 * Assumes the Worker edge has already verified authentication and passed `hostId` for host routes.
 */
export async function handleControlPlaneRequest(
  request: Request,
  store: ControlPlaneStore,
  env: ControlPlaneEnv,
  route: RouteDecision,
  runtime: ControlPlaneRuntimeHooks = {},
): Promise<Response> {
  const now = () => (runtime.now ? runtime.now() : Date.now());
  const url = new URL(request.url);
  const path = url.pathname;
  const policy = policyFromEnv(env);
  const hosts = configuredHosts(env.HOSTS);

  if (route.kind === "public-html") {
    return new Response(DASHBOARD_HTML, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": DASHBOARD_CSP,
      },
    });
  }

  if (route.kind === "health") {
    return jsonReply({ ok: true });
  }

  if (route.kind === "operator") {
    if (path === "/api/status" && request.method === "GET") {
      return jsonReply(store.statusSnapshot(url.searchParams, policy, hosts, now()));
    }
    if (path === "/api/hosts" && request.method === "GET") {
      return jsonReply({ hosts: store.listHosts(hosts, now()) });
    }
    if (path === "/api/usage" && request.method === "GET") {
      const month = url.searchParams.get("month") ?? currentUtcMonth(now());
      if (month !== "all" && !parseMonth(month)) return jsonReply({ error: "Invalid month" }, 400);
      const hostFilter = url.searchParams.get("host") || undefined;
      return jsonReply(store.usageReport(month, policy, hostFilter, now()));
    }
    if (path === "/api/search" && request.method === "GET") {
      const query = url.searchParams.get("q")?.trim();
      if (!query || query.length > 512) return jsonReply({ error: "Invalid query" }, 400);
      const hostFilter = url.searchParams.get("host") || undefined;
      if (url.searchParams.get("detailed") === "1") {
        return jsonReply(store.searchDetailed(query, hostFilter));
      }
      return jsonReply(store.search(query, hostFilter));
    }
    const logMatch = /^\/api\/logs\/([a-zA-Z0-9._-]+)$/.exec(path);
    if (logMatch && request.method === "GET") {
      const runId = logMatch[1] ?? "";
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return jsonReply({ error: "Invalid offset" }, 400);
      const bytes = await store.readLogs(runId, offset);
      return new Response(new TextDecoder().decode(bytes), {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (path === "/api/events" && request.method === "GET") {
      const encoder = new TextEncoder();
      const maxDurationMs = runtime.sseDurationMs ?? 25_000;
      const pollMs = runtime.ssePollMs ?? 1_500;
      const filters = new URLSearchParams(url.searchParams);
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const finish = () => {
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                // ignore
              }
            }
          };
          let previous = "";
          let lastVersion = -1;
          const startedAt = Date.now();
          const emit = () => {
            if (closed) return;
            const currentVer = runtime.getVersion ? runtime.getVersion() : -1;
            if (previous && currentVer >= 0 && currentVer === lastVersion) {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
              return;
            }
            const snapshot = JSON.stringify(store.statusSnapshot(filters, policy, hosts, now()));
            if (snapshot !== previous) {
              controller.enqueue(encoder.encode(`data: ${snapshot}\n\n`));
              previous = snapshot;
            } else {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            }
            lastVersion = currentVer;
          };
          emit();
          if (maxDurationMs <= 0) {
            finish();
            return;
          }
          while (!request.signal.aborted && Date.now() - startedAt < maxDurationMs) {
            await new Promise((r) => setTimeout(r, Math.min(pollMs, maxDurationMs)));
            if (request.signal.aborted) break;
            emit();
          }
          finish();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        },
      });
    }
    if (path === "/api/hooks" && request.method === "GET") {
      return jsonReply({ hooks: store.listHooks() });
    }
    if (path === "/api/hooks/schedule" && request.method === "POST") {
      const idem = request.headers.get("Idempotency-Key");
      if (idem !== null && !IDEMPOTENCY_KEY_RE.test(idem)) {
        return jsonReply({ error: "Invalid Idempotency-Key" }, 400);
      }
      const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
      if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
      const body = parsed.data as Record<string, unknown>;
      const kind = body.kind;
      const target = body.target;
      const dueAt = body.dueAt;
      if ((kind !== "wake" && kind !== "reap") || typeof target !== "string" || typeof dueAt !== "number") {
        return jsonReply({ error: "Expected kind (wake|reap), target, and dueAt (Unix ms)" }, 400);
      }
      const payload =
        body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : undefined;
      const scheduled = store.scheduleHook(
        {
          ...(idem ? { id: `hook-${idem.slice(0, 48)}` } : {}),
          kind,
          target,
          dueAt,
          ...(payload ? { payload } : {}),
        },
        now(),
      );
      if (!scheduled.ok) return jsonReply({ error: scheduled.error }, 400);
      runtime.onMutated?.();
      await runtime.scheduleAlarm?.(store.nextAlarmAt(now()));
      return jsonReply(scheduled.hook, 202);
    }
    const cancelMatch = /^\/api\/hooks\/([a-zA-Z0-9_-]+)\/cancel$/.exec(path);
    if (cancelMatch && request.method === "POST") {
      const id = cancelMatch[1] ?? "";
      const cancelled = store.cancelHook(id, now());
      if (!cancelled) return jsonReply({ error: "Hook not found" }, 404);
      runtime.onMutated?.();
      await runtime.scheduleAlarm?.(store.nextAlarmAt(now()));
      return jsonReply(cancelled);
    }
    if (path === "/api/action" && request.method === "POST") {
      return jsonReply(
        { error: "Direct host execution is disabled on the remote control plane. Run actions from the host daemon." },
        403,
      );
    }
    return jsonReply({ error: "Unknown operator route" }, 404);
  }

  // Host-scoped routes
  const hostId = route.hostId ?? "";
  if (!HOST_ID_RE.test(hostId)) return jsonReply({ error: "Invalid host id" }, 400);
  const registration = hosts.find((h) => h.id === hostId);
  const prefix = `/v1/hosts/${hostId}/`;
  const action = path.startsWith(prefix) ? path.slice(prefix.length) : "";

  if (action === "heartbeat") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const result = store.recordHeartbeat(hostId, registration, parsed.data as HostHeartbeatInput, now());
    runtime.onMutated?.();
    return jsonReply({ ok: true, ...result });
  }

  if (action === "ingest") {
    const idem = request.headers.get("Idempotency-Key") ?? undefined;
    if (idem !== undefined && !IDEMPOTENCY_KEY_RE.test(idem)) {
      return jsonReply({ error: "Invalid Idempotency-Key" }, 400);
    }
    const parsed = await readJsonBody(request, MAX_INGEST_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const checked = validateIngestBatch(parsed.data);
    if (!checked.ok) return jsonReply({ error: checked.error }, 400);
    const result = await store.ingestBatch(hostId, checked.batch, idem, now());
    runtime.onMutated?.();
    await runtime.scheduleAlarm?.(store.nextAlarmAt(now()));
    return jsonReply({ ok: true, ...result });
  }

  if (action === "budget/reserve") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const body = parsed.data as Record<string, unknown>;
    if (
      typeof body.sessionId !== "string" ||
      !body.sessionId ||
      typeof body.provider !== "string" ||
      !body.provider ||
      typeof body.purpose !== "string" ||
      !body.purpose ||
      typeof body.estimatedMinutes !== "number" ||
      !Number.isFinite(body.estimatedMinutes) ||
      body.estimatedMinutes <= 0
    ) {
      return jsonReply({ error: "Invalid budget reservation payload" }, 400);
    }
    const req: BudgetReserveRequest = {
      sessionId: body.sessionId,
      provider: body.provider,
      purpose: body.purpose,
      estimatedMinutes: body.estimatedMinutes,
      ...(typeof body.billingMultiplier === "number" ? { billingMultiplier: body.billingMultiplier } : {}),
    };
    const res = store.reserveBudget(hostId, req, policy, now());
    runtime.onMutated?.();
    await runtime.scheduleAlarm?.(store.nextAlarmAt(now()));
    return jsonReply(res, res.admitted ? 200 : 409);
  }

  if (action === "budget/renew") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const id = (parsed.data as Record<string, unknown>).reservationId;
    if (typeof id !== "string" || !id) return jsonReply({ error: "Missing reservationId" }, 400);
    const res = store.renewBudget(hostId, id, now());
    return jsonReply(res, res.renewed ? 200 : 404);
  }

  if (action === "budget/release") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const id = (parsed.data as Record<string, unknown>).reservationId;
    if (typeof id !== "string" || !id) return jsonReply({ error: "Missing reservationId" }, 400);
    const res = store.releaseBudget(hostId, id);
    runtime.onMutated?.();
    return jsonReply(res);
  }

  if (action === "phones/reserve") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const body = parsed.data as Record<string, unknown>;
    if (typeof body.reservationId !== "string" || !body.reservationId || typeof body.root !== "string") {
      return jsonReply({ error: "Invalid phone slot reservation payload" }, 400);
    }
    const req: PhoneSlotReserveRequest = {
      reservationId: body.reservationId,
      root: body.root,
      ...(typeof body.phoneId === "string" ? { phoneId: body.phoneId } : {}),
      ...(typeof body.ttlMs === "number" ? { ttlMs: body.ttlMs } : {}),
    };
    const res = store.reservePhoneSlot(hostId, req, policy.maxPhones ?? DEFAULT_MAX_PHONES, now());
    runtime.onMutated?.();
    await runtime.scheduleAlarm?.(store.nextAlarmAt(now()));
    return jsonReply(res, res.admitted ? 200 : 409);
  }

  if (action === "phones/open") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const body = parsed.data as Record<string, unknown>;
    if (typeof body.reservationId !== "string" || typeof body.phoneId !== "string" || !body.phoneId) {
      return jsonReply({ error: "Expected reservationId and phoneId" }, 400);
    }
    const res = store.openPhoneSlot(hostId, body.reservationId, body.phoneId, now());
    runtime.onMutated?.();
    return jsonReply(res, res.updated ? 200 : 404);
  }

  if (action === "phones/renew") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const id = (parsed.data as Record<string, unknown>).reservationId;
    if (typeof id !== "string" || !id) return jsonReply({ error: "Missing reservationId" }, 400);
    const res = store.renewPhoneSlot(hostId, id, now());
    return jsonReply(res, res.renewed ? 200 : 404);
  }

  if (action === "phones/release") {
    const parsed = await readJsonBody(request, MAX_SMALL_BODY_BYTES);
    if (!parsed.ok) return jsonReply({ error: parsed.error }, parsed.status);
    const body = parsed.data as Record<string, unknown>;
    const reservationId = typeof body.reservationId === "string" ? body.reservationId : undefined;
    const phoneId = typeof body.phoneId === "string" ? body.phoneId : undefined;
    if (!reservationId && !phoneId) return jsonReply({ error: "Expected reservationId or phoneId" }, 400);
    const res = store.releasePhoneSlot(hostId, {
      ...(reservationId ? { reservationId } : {}),
      ...(phoneId ? { phoneId } : {}),
    });
    runtime.onMutated?.();
    return jsonReply(res);
  }

  return jsonReply({ error: "Unknown host route" }, 404);
}

/**
 * Execute due maintenance and scheduled wake/reap alarm hooks.
 * Compatible with PR #135's Cloudflare workspace controller (`POST /v1/workspaces/:name/up`).
 */
export async function runControlPlaneAlarm(
  store: ControlPlaneStore,
  env: ControlPlaneEnv,
  options: { now?: () => number; fetchFn?: typeof fetch } = {},
): Promise<{ prunedRuns: number; processedHooks: number; nextAlarmAt: number | undefined }> {
  const nowMs = options.now ? options.now() : Date.now();
  const send = options.fetchFn ?? fetch;
  const policy = policyFromEnv(env);
  const { prunedRuns } = await store.prune(policy.retentionDays ?? DEFAULT_RETENTION_DAYS, nowMs);

  const due = store.dueHooks(nowMs);
  const controllerBase = validateControllerUrl(env.WORKSPACE_CONTROLLER_URL);
  const controllerToken = env.WORKSPACE_CONTROLLER_TOKEN;

  for (const hook of due) {
    if (hook.kind === "reap") {
      store.markExpiredSessionsForReap(hook.target, nowMs);
      store.updateHookStatus(hook.id, "dispatched", nowMs);
      continue;
    }

    // Wake hook -> optionally forward to PR #135 workspace controller (`POST /v1/workspaces/:name/up`).
    if (!controllerBase || !controllerToken || controllerToken.length < 32) {
      store.updateHookStatus(
        hook.id,
        "dispatched",
        nowMs,
        "No WORKSPACE_CONTROLLER_URL/WORKSPACE_CONTROLLER_TOKEN configured; recorded hook for operator review.",
      );
      continue;
    }

    const endpoint = new URL(`/v1/workspaces/${hook.target}/up`, controllerBase);
    const idempotencyKey = (hook.id.length >= 16 ? hook.id : `${hook.id}-0000000000000000`).slice(0, 64);
    try {
      const res = await send(endpoint.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${controllerToken}`,
          "Idempotency-Key": idempotencyKey,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status >= 300 && res.status < 400) {
        store.updateHookStatus(hook.id, "failed", nowMs, `Workspace controller unexpected redirect HTTP ${res.status}`);
      } else if (res.ok) {
        store.updateHookStatus(hook.id, "completed", nowMs);
      } else if (res.status >= 500 || res.status === 429) {
        const nextAttempt = hook.attempts + 1;
        if (nextAttempt >= 5) {
          store.updateHookStatus(hook.id, "failed", nowMs, `Workspace controller HTTP ${res.status}`);
        } else {
          const backoff = Math.min(300_000, 10_000 * 2 ** (nextAttempt - 1));
          store.updateHookStatus(hook.id, "pending", nowMs, `Workspace controller HTTP ${res.status}`, nowMs + backoff);
        }
      } else {
        store.updateHookStatus(hook.id, "failed", nowMs, `Workspace controller HTTP ${res.status}`);
      }
    } catch {
      const nextAttempt = hook.attempts + 1;
      if (nextAttempt >= 5) {
        store.updateHookStatus(hook.id, "failed", nowMs, "Workspace controller unreachable");
      } else {
        const backoff = Math.min(300_000, 10_000 * 2 ** (nextAttempt - 1));
        store.updateHookStatus(hook.id, "pending", nowMs, "Workspace controller unreachable", nowMs + backoff);
      }
    }
  }

  return {
    prunedRuns,
    processedHooks: due.length,
    nextAlarmAt: store.nextAlarmAt(nowMs),
  };
}
