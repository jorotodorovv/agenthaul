// Instabox (https://instabox.sh) machines through its REST API (https://api.instabox.sh/v1/openapi.json).
// No package to install. Machines are Firecracker microVMs with a persistent disk, so a named
// machine is a good persistent check machine: its caches survive between runs and suspensions.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getProviderCapabilities } from "../capabilities.js";
import { CREATE_ID_LABEL, createIdSuffix, DEFAULT_EPHEMERAL_LIFETIME_MINUTES } from "../core/machine.js";
import {
  ProviderError,
  recordCredentialPresence,
  type ExecResult,
  type ListedMachine,
  type MachineInfo,
  type MachineState,
  type Provider,
} from "../core/provider.js";
import { errorMessage, parseJson, tryParseJson } from "../core/json.js";
import { log, sleep } from "../core/log.js";

export interface InstaboxOptions {
  /** Default: INSTABOX_API_KEY from the environment. */
  apiKey?: string | undefined;
  /** Default: INSTABOX_API_URL, else https://api.instabox.sh. */
  baseUrl?: string | undefined;
  /** Template for new machines when a spec gives no `from` (a snapshot id `sn_...` or a template id). */
  template?: string | undefined;
  /** Base backoff delay in ms for transient retries. Default 500. */
  retryDelayMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

const NAME = "instabox";
/** Instabox ends any single command after 10 minutes. */
const EXEC_CAP_SECONDS = 600;
const OPERATION_TIMEOUT_MS = 10 * 60_000;

const fail = (message: string, code: ProviderError["code"], cause?: unknown) => new ProviderError(message, code, NAME, { cause });

interface Request {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | undefined>;
  json?: unknown;
  raw?: Uint8Array;
  accept?: string;
  /** POSTs that are safe to replay carry an Idempotency-Key, reused across retries. */
  idempotent?: boolean;
  /** Explicit Idempotency-Key header value (overrides generated UUID). */
  idempotencyKey?: string;
  confirmDelete?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const OperationErrorSchema = z.union([z.string(), z.object({ code: z.string().optional() })]);

const OperationSchema = z.object({
  id: z.string(),
  machineId: z.string(),
  state: z.string(),
  error: OperationErrorSchema.nullish(),
});
type Operation = z.infer<typeof OperationSchema>;

const ApiMachineSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  metadata: z.record(z.string(), z.string()).optional(),
  createdAt: z.string().optional(),
  deleteAt: z.string().nullish(),
});
type ApiMachine = z.infer<typeof ApiMachineSchema>;

const MachineListPageSchema = z.object({
  machines: z.array(ApiMachineSchema).optional(),
  nextCursor: z.string().nullish(),
});

const ErrorBodySchema = z.object({
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const SseDataSchema = z.object({ data: z.string() });
const SseExitSchema = z.object({
  timedOut: z.boolean().optional(),
  exitCode: z.number().optional(),
});
const SseErrorSchema = z.object({
  code: z.string().optional(),
  error: z.object({ code: z.string().optional() }).optional(),
});

export function stateOf(state: string): MachineState {
  if (state === "running") return "running";
  if (state === "suspended" || state === "suspending") return "paused";
  if (state === "creating" || state === "starting" || state === "resuming") return "starting";
  return "stopped";
}

/** Server-sent events from `POST /v1/machines/{id}/exec`, fed in arbitrary chunks. */
export class SseParser {
  #buffer = "";

  constructor(private readonly onEvent: (event: string, data: string) => void) {}

  push(text: string): void {
    this.#buffer += text.replace(/\r\n/g, "\n");
    for (let at = this.#buffer.indexOf("\n\n"); at >= 0; at = this.#buffer.indexOf("\n\n")) {
      const frame = this.#buffer.slice(0, at);
      this.#buffer = this.#buffer.slice(at + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) this.onEvent(event, data.join("\n"));
    }
  }
}

function errorOf(status: number, body: string): ProviderError {
  const parsed = tryParseJson(body, ErrorBodySchema);
  const code = parsed?.error?.code ?? "unknown";
  const message = parsed?.error?.message ?? "";
  const kind: ProviderError["code"] =
    status === 404 || code === "not_found"
      ? "not_found"
      : status === 429 || code === "quota_exceeded" || code === "no_capacity"
        ? "quota"
        : status >= 500
          ? "unavailable"
          : status === 400 || status === 422
            ? "invalid"
            : "provider";
  return fail(`Instabox answered ${status} (${code})${message ? `: ${message.slice(0, 300)}` : ""}`, kind);
}

export function instabox(options: InstaboxOptions = {}): Provider {
  const base = (options.baseUrl ?? process.env.INSTABOX_API_URL ?? "https://api.instabox.sh").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const apiKey = () => {
    const key = (options.apiKey ?? process.env.INSTABOX_API_KEY)?.trim();
    if (!key) throw fail("No Instabox API key: set INSTABOX_API_KEY or pass apiKey.", "invalid");
    return key;
  };

  /** One call with bounded retries: 429 always, 5xx and dropped connections only when replay is safe. */
  async function send(req: Request): Promise<Response> {
    const url = new URL(base + req.path);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const idempotencyKey = req.idempotencyKey ?? (req.idempotent ? randomUUID() : undefined);
    const replayable = req.method !== "POST" || idempotencyKey !== undefined;
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers({ "X-API-Key": apiKey(), "User-Agent": "agenthaul" });
      if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
      if (req.confirmDelete) headers.set("X-Confirm-Delete", req.confirmDelete);
      if (req.accept) headers.set("Accept", req.accept);
      let body: Uint8Array | string | undefined;
      if (req.raw) {
        headers.set("Content-Type", "application/octet-stream");
        body = new Uint8Array(req.raw);
      } else if (req.json !== undefined) {
        headers.set("Content-Type", "application/json");
        body = JSON.stringify(req.json);
      }
      const timeout = AbortSignal.timeout(req.timeoutMs ?? 60_000);
      let res: Response;
      try {
        res = await doFetch(url, {
          method: req.method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
          redirect: "error",
        });
      } catch (error) {
        if (req.signal?.aborted) throw error;
        if (replayable && attempt < 4) {
          const delayMs = retryDelayMs > 0 ? retryDelayMs * 2 ** attempt : 0;
          if (delayMs > 0) await sleep(delayMs);
          continue;
        }
        throw fail(`Instabox ${req.method} ${req.path} failed: ${errorMessage(error)}`, timeout.aborted ? "timeout" : "unavailable", error);
      }
      if (res.ok) return res;
      const text = await res.text().catch(() => "");
      const retry = res.status === 429 || (replayable && [502, 503, 504].includes(res.status));
      if (retry && attempt < 6) {
        const after = Number(res.headers.get("retry-after"));
        const delayMs = Math.max(Number.isFinite(after) ? after * 1000 : 0, retryDelayMs > 0 ? retryDelayMs * 2 ** attempt : 0);
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }
      throw errorOf(res.status, text);
    }
  }

  async function json<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
    const text = await (await send(req)).text();
    if (!text) throw fail(`Instabox ${req.method} ${req.path} returned an empty response`, "provider");
    try {
      return parseJson(text, schema, `Instabox ${req.method} ${req.path} response`);
    } catch (error) {
      throw fail(errorMessage(error), "provider", error);
    }
  }

  /** Long-polls an asynchronous operation until it succeeds; throws when it fails. */
  async function settle(op: Operation): Promise<Operation> {
    const deadline = Date.now() + OPERATION_TIMEOUT_MS;
    while (op.state !== "succeeded" && op.state !== "failed") {
      if (Date.now() > deadline) throw fail(`Instabox operation ${op.id} did not finish in time`, "timeout");
      op = await json(
        { method: "GET", path: `/v1/operations/${encodeURIComponent(op.id)}`, query: { wait: "25s" }, timeoutMs: 40_000 },
        OperationSchema,
      );
    }
    if (op.state === "failed") {
      const code = typeof op.error === "string" ? op.error : op.error?.code;
      throw fail(`Instabox operation ${op.id} failed${code ? ` (${code})` : ""}`, "provider");
    }
    return op;
  }

  const machinePath = (id: string) => `/v1/machines/${encodeURIComponent(id)}`;

  async function byName(name: string): Promise<ApiMachine> {
    let cursor: string | undefined;
    do {
      const page = await json(
        {
          method: "GET",
          path: "/v1/machines",
          query: { limit: "200", cursor },
        },
        MachineListPageSchema,
      );
      const hit = page.machines?.find((m) => m.name === name && m.state !== "deleting");
      if (hit) return hit;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    throw fail(`No Instabox machine named ${name}`, "not_found");
  }

  async function destroy(id: string): Promise<void> {
    try {
      await settle(await json({ method: "DELETE", path: machinePath(id), idempotent: true, confirmDelete: id }, OperationSchema));
    } catch (error) {
      if (error instanceof ProviderError && error.code === "not_found") return;
      throw error;
    }
  }

  async function list(): Promise<ListedMachine[]> {
    const all: ListedMachine[] = [];
    let cursor: string | undefined;
    do {
      const page = await json(
        {
          method: "GET",
          path: "/v1/machines",
          query: { limit: "200", cursor },
        },
        MachineListPageSchema,
      );
      for (const m of page.machines ?? []) {
        if (m.state === "deleting") continue;
        all.push({
          id: m.id,
          ...(m.name ? { name: m.name } : {}),
          state: stateOf(m.state),
          labels: m.metadata ?? {},
          ...(m.createdAt ? { createdAt: m.createdAt } : {}),
          ...(m.deleteAt ? { expiresAt: m.deleteAt } : {}),
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return all;
  }

  async function reconcileCreateOrphan(createId: string, createError: unknown): Promise<void> {
    let listed: ListedMachine[];
    try {
      listed = await list();
    } catch (listError) {
      log(
        `WARNING: Instabox create failed (${errorMessage(createError)}) and lookup for create_id=${createId} also failed: ${errorMessage(listError)}.`,
      );
      return;
    }
    for (const m of listed) {
      if (m.labels[CREATE_ID_LABEL] !== createId) continue;
      log(`Reconciling orphaned Instabox machine ${m.id} after failed create (create_id=${createId})...`);
      try {
        await destroy(m.id);
      } catch (destroyError) {
        log(
          `WARNING: failed to destroy orphaned Instabox machine ${m.id} after failed create (create_id=${createId}): ${errorMessage(destroyError)}. ` +
            `Run \`agenthaul reap\` to clean it up.`,
        );
      }
    }
  }

  const provider: Provider = {
    name: NAME,
    capabilities: getProviderCapabilities({ name: NAME }),
    maxExecMs: (EXEC_CAP_SECONDS - 10) * 1000,

    async create(input) {
      const from = input.from ?? options.template;
      const lifetimeMinutes =
        input.lifetimeMinutes !== undefined && Number.isFinite(input.lifetimeMinutes) && input.lifetimeMinutes > 0
          ? input.lifetimeMinutes
          : DEFAULT_EPHEMERAL_LIFETIME_MINUTES;
      const createId = (input.idempotencyKey ?? input.labels[CREATE_ID_LABEL])?.trim();
      const metadata: Record<string, string> = { ...input.labels };
      if (createId) metadata[CREATE_ID_LABEL] = createId;
      const body: Record<string, unknown> = {
        name: `agenthaul-${createId ? createIdSuffix(createId) : randomUUID().slice(0, 8)}`,
        metadata,
        deleteAfterSeconds: Math.min(86_400, Math.max(60, Math.round(lifetimeMinutes * 60))),
      };
      if (from?.startsWith("sn_")) body.snapshotId = from;
      else if (from) body.templateId = from;
      let op: Operation;
      try {
        op = await json(
          {
            method: "POST",
            path: "/v1/machines",
            json: body,
            idempotent: true,
            ...(createId ? { idempotencyKey: createId } : {}),
          },
          OperationSchema,
        );
      } catch (error) {
        if (createId && error instanceof ProviderError && (error.code === "timeout" || error.code === "unavailable" || error.code === "provider")) {
          await reconcileCreateOrphan(createId, error);
        }
        throw error;
      }
      try {
        await settle(op);
      } catch (error) {
        try {
          await destroy(op.machineId);
        } catch (destroyError) {
          log(
            `WARNING: failed to destroy Instabox machine ${op.machineId} after failed create operation ${op.id}: ${errorMessage(destroyError)}. ` +
              `Run \`agenthaul reap\` to clean it up.`,
          );
        }
        throw error;
      }
      return op.machineId;
    },

    async lookup({ id, name }): Promise<MachineInfo> {
      const m = id ? await json({ method: "GET", path: machinePath(id) }, ApiMachineSchema) : await byName(name ?? "");
      return { id: m.id, state: stateOf(m.state) };
    },

    async wake(id) {
      const m = await json({ method: "GET", path: machinePath(id) }, ApiMachineSchema);
      const action = m.state === "suspended" || m.state === "suspending" ? "resume" : m.state === "stopped" ? "start" : undefined;
      if (action) await settle(await json({ method: "POST", path: `${machinePath(id)}/${action}`, idempotent: true }, OperationSchema));
    },

    async suspend(id) {
      await settle(await json({ method: "POST", path: `${machinePath(id)}/suspend`, idempotent: true }, OperationSchema));
    },

    async exec(id, script, { timeoutMs }): Promise<ExecResult> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      let exit: { code: number | null; timedOut: boolean } | undefined;
      let failure: string | undefined;
      const parser = new SseParser((event, data) => {
        if (event === "stdout" || event === "stderr") {
          const parsed = tryParseJson(data, SseDataSchema);
          if (parsed) (event === "stdout" ? stdout : stderr).push(parsed.data);
        } else if (event === "exit") {
          const parsed = tryParseJson(data, SseExitSchema);
          if (parsed) {
            const timedOut = parsed.timedOut === true;
            exit = { code: !timedOut && parsed.exitCode !== undefined ? parsed.exitCode : null, timedOut };
          }
        } else if (event === "error") {
          const parsed = tryParseJson(data, SseErrorSchema);
          failure = parsed?.error?.code ?? parsed?.code ?? "unknown";
        }
      });
      const client = new AbortController();
      const timer = setTimeout(() => client.abort(), timeoutMs);
      const timedOut = (): ExecResult => ({ code: null, stdout: stdout.join(""), stderr: stderr.join(""), timedOut: true });
      try {
        let res: Response;
        try {
          res = await send({
            method: "POST",
            path: `${machinePath(id)}/exec`,
            // The server's own limit backs up the client deadline; closing the stream kills the command.
            json: { argv: ["bash", "-c", script], timeoutSeconds: Math.min(EXEC_CAP_SECONDS, Math.ceil(timeoutMs / 1000) + 1) },
            accept: "text/event-stream",
            signal: client.signal,
            timeoutMs: timeoutMs + 30_000,
          });
        } catch (error) {
          if (client.signal.aborted) return timedOut();
          throw error;
        }
        const reader = res.body?.getReader();
        if (!reader) throw fail("Instabox exec returned no stream", "provider");
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            parser.push(decoder.decode(chunk.value, { stream: true }));
            if (exit || failure) break;
          }
        } catch (error) {
          if (client.signal.aborted) return timedOut();
          throw fail("Instabox exec stream broke", "unavailable", error);
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        if (failure) throw fail(`Instabox exec failed (${failure})`, "provider");
        if (!exit) {
          if (client.signal.aborted) return timedOut();
          throw fail("Instabox exec stream ended without an exit code", "unavailable");
        }
        return { code: exit.code, stdout: stdout.join(""), stderr: stderr.join(""), timedOut: exit.timedOut };
      } finally {
        clearTimeout(timer);
      }
    },

    async write(id, path, data) {
      await send({ method: "PUT", path: `${machinePath(id)}/files`, query: { path, parents: "true" }, raw: data, timeoutMs: 300_000 });
    },

    async read(id, path) {
      try {
        const res = await send({ method: "GET", path: `${machinePath(id)}/files/content`, query: { path }, timeoutMs: 300_000 });
        return new Uint8Array(await res.arrayBuffer());
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") throw fail(`No such file: ${path}`, "not_found");
        throw error;
      }
    },

    destroy,

    list,
  };
  return recordCredentialPresence(
    provider,
    { explicit: { INSTABOX_API_KEY: Boolean(options.apiKey?.trim()) } },
    [options.apiKey],
  );
}
