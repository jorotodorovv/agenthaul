// boat.dev (https://boat.dev) EU KVM sandboxes through its REST API (https://docs.boat.dev/openapi/boat-v1.yaml).
// No extra package required; uses plain fetch. Every sandbox is a full Linux KVM VM with /dev/kvm,
// Docker, systemd, SSH, and saved snapshots, billed per second while running ($0 while stopped, disk kept 14+ days).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { getProviderCapabilities } from "../capabilities.js";
import { sleepAbortable, throwIfAborted } from "../core/abort.js";
import { CREATED_AT_LABEL, EXPIRES_AT_LABEL, LIFETIME_MINUTES_LABEL } from "../core/machine.js";
import {
  ProviderError,
  type ExecResult,
  type ImageStore,
  type ListedMachine,
  type MachineInfo,
  type MachineState,
  type Provider,
} from "../core/provider.js";
import { errorMessage, parseJson, tryParseJson } from "../core/json.js";
import { sleep } from "../core/log.js";
import { quote } from "../core/shell.js";

export type BoatSize = "small" | "default" | "large" | "xlarge";

export interface BoatOptions {
  /** Default: BOAT_API_KEY from the environment. */
  apiKey?: string | undefined;
  /** Default: BOAT_API_URL, else https://boat.dev/api/v1. */
  baseUrl?: string | undefined;
  /** Sandbox size: small (2c/4G), default (4c/8G), large (8c/16G, $100+ plan), xlarge (16c/32G, $250+ plan). */
  size?: BoatSize | undefined;
  /** Default saved snapshot name to boot from when a spec gives no `from`. */
  from?: string | undefined;
  /** Optional organization slug or id (sent as X-Boat-Org). */
  org?: string | undefined;
  /**
   * Isolate sandboxes from account-level boat.dev secrets so only agenthaul's `forwardEnv`
   * allowlist is passed. Defaults to `true`.
   */
  noEnv?: boolean | undefined;
  /** Default overall per-request / retry budget in milliseconds. Defaults to 60_000. */
  requestTimeoutMs?: number | undefined;
  /** For tests. */
  fetch?: typeof fetch;
}

const NAME = "boat";
/** boat.dev caps single command execution at 600 seconds. */
const EXEC_CAP_SECONDS = 600;
const READY_TIMEOUT_MS = 5 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 10 * 60_000;
const INLINE_FILE_LIMIT_BYTES = 5 * 1024 * 1024;
const IMAGE_META_FILE = ".agenthaul-image.json";
const IMAGE_META_SANDBOX_PATH = `/home/user/${IMAGE_META_FILE}`;
const VALID_SAVED_SNAPSHOT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const READY_STATES = new Set(["ready", "idle", "running"]);
const STARTING_STATES = new Set(["init", "provisioning", "provisioned", "cloning"]);
const TERMINAL_ERROR_STATES = new Set(["error", "cancelled"]);

let lastSnapshotVersionMs = 0;

function parseIsoMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Deterministic prefix for versioned boat.dev saved snapshots representing a logical image name. */
function snapshotNamePrefix(name: string): string {
  const clean =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "img";
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${clean}-${hash}-`;
}

function makeVersionedSnapshotName(name: string): string {
  const ts = Math.max(Date.now(), lastSnapshotVersionMs + 1);
  lastSnapshotVersionMs = ts;
  const version = `${ts.toString(36).padStart(9, "0")}-${randomBytes(3).toString("hex")}`;
  return `${snapshotNamePrefix(name)}${version}`;
}

const fail = (message: string, code: ProviderError["code"], cause?: unknown) =>
  new ProviderError(message, code, NAME, { cause });

interface Request {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | undefined>;
  json?: unknown;
  /** POSTs that are safe to replay carry an Idempotency-Key, reused across retries. */
  idempotent?: boolean;
  confirmDelete?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const SandboxSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  state: z.string(),
  error: z.string().nullish(),
  labels: z.record(z.string(), z.string()).nullish(),
  createdAt: z.string().nullish(),
  archiveAfter: z.string().nullish(),
});
type ApiSandbox = z.infer<typeof SandboxSchema>;

const CreateSandboxResponseSchema = z.object({
  sandbox: SandboxSchema,
});

const SandboxInfoResponseSchema = z.object({
  sandbox: SandboxSchema,
});

const SandboxListResponseSchema = z.object({
  sandboxes: z.array(SandboxSchema),
  pageInfo: z
    .object({
      nextCursor: z.string().nullish(),
      hasMore: z.boolean().optional(),
    })
    .optional(),
});

const CommandResponseSchema = z.object({
  exitCode: z.number().nullable().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  timedOut: z.boolean().optional(),
});

const FileReadResponseSchema = z.object({
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).optional(),
});

const FileUrlResponseSchema = z.object({
  url: z.string(),
});

const SavedSnapshotSchema = z.object({
  name: z.string(),
  status: z.string(),
  error: z.string().nullish(),
  snapshotId: z.string().nullish(),
  createdAt: z.string().nullish(),
});

const SavedSnapshotInfoResponseSchema = z.object({
  snapshot: SavedSnapshotSchema,
});

const SavedSnapshotListResponseSchema = z.object({
  snapshots: z.array(SavedSnapshotSchema),
});

const ImageMetaSchema = z.object({
  name: z.string().optional(),
  label: z.string(),
});

const ErrorEnvelopeSchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

export function stateOf(state: string): MachineState {
  if (READY_STATES.has(state)) return "running";
  if (STARTING_STATES.has(state)) return "starting";
  return "stopped";
}

function errorOf(status: number, body: string): ProviderError {
  const parsed = tryParseJson(body, ErrorEnvelopeSchema);
  const code = parsed?.error?.code ?? parsed?.code ?? "unknown";
  const message = parsed?.error?.message ?? parsed?.message ?? "";
  const kind: ProviderError["code"] =
    status === 404 || code === "not_found" || code === "sandbox_not_found" || code === "file_not_found"
      ? "not_found"
      : status === 429 || code === "quota_exceeded" || code === "rate_limited" || code === "no_capacity"
        ? "quota"
        : status >= 500
          ? "unavailable"
          : status === 400 || status === 422 || code === "invalid_path"
            ? "invalid"
            : "provider";
  return fail(`boat.dev answered ${status} (${code})${message ? `: ${message.slice(0, 300)}` : ""}`, kind);
}

export function boat(options: BoatOptions = {}): Provider {
  const base = (options.baseUrl ?? process.env.BOAT_API_URL ?? "https://boat.dev/api/v1").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const size: BoatSize = options.size ?? "default";
  const noEnv = options.noEnv ?? true;

  const apiKey = () => {
    const key = (options.apiKey ?? process.env.BOAT_API_KEY)?.trim();
    if (!key) throw fail("No boat.dev API key: set BOAT_API_KEY or pass apiKey.", "invalid");
    return key;
  };

  const defaultTimeoutMs = options.requestTimeoutMs ?? 60_000;

  /** One API call with bounded retries: 429 always, 5xx/dropped connections/409 idempotency_in_progress when replay is safe. */
  async function send(req: Request): Promise<Response> {
    const url = new URL(base + req.path);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const idempotencyKey = req.idempotent ? randomUUID() : undefined;
    const replayable = req.method !== "POST" || idempotencyKey !== undefined;
    const retryDeadline = Date.now() + (req.timeoutMs ?? defaultTimeoutMs);
    let lastError: ProviderError | undefined;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(req.signal);
      const attemptRemaining = retryDeadline - Date.now();
      if (attemptRemaining <= 0) {
        throw lastError ?? fail(`boat.dev ${req.method} ${req.path} timed out`, "timeout");
      }
      const headers = new Headers({
        Authorization: `Bearer ${apiKey()}`,
        "User-Agent": "agenthaul",
      });
      if (options.org) headers.set("X-Boat-Org", options.org);
      if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
      if (req.confirmDelete) headers.set("X-Ascii-Confirm-Delete", req.confirmDelete);
      let body: string | undefined;
      if (req.json !== undefined) {
        headers.set("Content-Type", "application/json");
        body = JSON.stringify(req.json);
      }
      const timeout = AbortSignal.timeout(attemptRemaining);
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
        const err = fail(
          `boat.dev ${req.method} ${req.path} failed: ${errorMessage(error)}`,
          timeout.aborted ? "timeout" : "unavailable",
          error,
        );
        const remaining = retryDeadline - Date.now();
        if (replayable && attempt < 4 && remaining > 0) {
          const waitMs = 500 * 2 ** attempt;
          if (waitMs >= remaining && !req.signal) {
            throw err;
          }
          lastError = err;
          await sleepAbortable(Math.min(waitMs, remaining), req.signal);
          continue;
        }
        throw err;
      }
      if (res.ok) return res;
      const text = await res.text().catch(() => "");
      const parsedErr = tryParseJson(text, ErrorEnvelopeSchema);
      const errCode = parsedErr?.error?.code ?? parsedErr?.code;
      const isIdempotencyInProgress =
        Boolean(idempotencyKey) && res.status === 409 && errCode === "idempotency_in_progress";
      const retry =
        res.status === 429 || (replayable && [502, 503, 504].includes(res.status)) || isIdempotencyInProgress;
      const maxAttempts = isIdempotencyInProgress ? 20 : 6;
      const remaining = retryDeadline - Date.now();
      const err = errorOf(res.status, text);
      if (retry && attempt < maxAttempts && remaining > 0) {
        const after = Number(res.headers.get("retry-after"));
        const backoffMs = isIdempotencyInProgress ? Math.min(5_000, 500 * 2 ** attempt) : 500 * 2 ** attempt;
        const waitMs = Math.max(Number.isFinite(after) ? after * 1000 : 0, backoffMs);
        if (waitMs >= remaining && !req.signal) {
          throw err;
        }
        lastError = err;
        await sleepAbortable(Math.min(waitMs, remaining), req.signal);
        continue;
      }
      throw err;
    }
  }

  async function json<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
    const text = await (await send(req)).text();
    if (!text) throw fail(`boat.dev ${req.method} ${req.path} returned an empty response`, "provider");
    try {
      return parseJson(text, schema, `boat.dev ${req.method} ${req.path} response`);
    } catch (error) {
      throw fail(errorMessage(error), "provider", error);
    }
  }

  const sandboxPath = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;

  async function getSandbox(id: string): Promise<ApiSandbox> {
    const { sandbox } = await json({ method: "GET", path: sandboxPath(id) }, SandboxInfoResponseSchema);
    return sandbox;
  }

  async function waitUntilReady(id: string): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let delayMs = 1_000;
    for (;;) {
      const s = await getSandbox(id);
      if (READY_STATES.has(s.state)) return;
      if (TERMINAL_ERROR_STATES.has(s.state)) {
        throw fail(`boat.dev sandbox ${id} entered ${s.state}${s.error ? `: ${s.error}` : ""}`, "provider");
      }
      if (Date.now() > deadline) {
        throw fail(`boat.dev sandbox ${id} did not become ready in time (last state: ${s.state})`, "timeout");
      }
      await sleep(delayMs);
      delayMs = Math.min(5_000, Math.round(delayMs * 1.5));
    }
  }

  async function byName(name: string): Promise<ApiSandbox> {
    let cursor: string | undefined;
    do {
      const page = await json(
        {
          method: "GET",
          path: "/sandboxes",
          query: { name, limit: "200", cursor },
        },
        SandboxListResponseSchema,
      );
      const hit = page.sandboxes.find((s) => s.name === name && s.state !== "cancelled");
      if (hit) return hit;
      cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    throw fail(`No boat.dev sandbox named ${name}`, "not_found");
  }

  async function destroy(id: string): Promise<void> {
    try {
      await send({ method: "DELETE", path: sandboxPath(id), confirmDelete: id });
    } catch (error) {
      if (error instanceof ProviderError && error.code === "not_found") return;
      throw error;
    }
  }

  async function writeFile(id: string, path: string, data: Uint8Array): Promise<void> {
    if (data.byteLength <= INLINE_FILE_LIMIT_BYTES) {
      await send({
        method: "PUT",
        path: `${sandboxPath(id)}/files`,
        json: {
          path,
          content: Buffer.from(data).toString("base64"),
          encoding: "base64",
        },
        timeoutMs: 300_000,
      });
      return;
    }
    const { url } = await json(
      { method: "POST", path: `${sandboxPath(id)}/files/upload-url`, json: { path } },
      FileUrlResponseSchema,
    );
    const res = await doFetch(url, {
      method: "PUT",
      body: new Uint8Array(data),
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) {
      throw fail(
        `boat.dev signed upload for ${path} failed with ${res.status}`,
        res.status >= 500 ? "unavailable" : "provider",
      );
    }
  }

  async function readSnapshotMeta(snapshotId: string | null | undefined): Promise<{ name?: string; label: string } | undefined> {
    if (!snapshotId) return undefined;
    for (const metaPath of [IMAGE_META_FILE, `home/user/${IMAGE_META_FILE}`]) {
      try {
        const res = await send({
          method: "GET",
          path: `/snapshots/${encodeURIComponent(snapshotId)}/files`,
          query: { path: metaPath },
        });
        const text = await res.text();
        const parsed = tryParseJson(text, ImageMetaSchema);
        if (parsed) {
          return { ...(parsed.name !== undefined ? { name: parsed.name } : {}), label: parsed.label };
        }
        return undefined;
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") continue;
        throw error;
      }
    }
    return undefined;
  }

  const images: ImageStore = {
    async get(name) {
      const prefix = snapshotNamePrefix(name);
      const { snapshots } = await json(
        { method: "GET", path: "/saved-snapshots", query: { namePrefix: prefix } },
        SavedSnapshotListResponseSchema,
      );
      const ready = snapshots
        .filter((s) => s.status === "ready" && s.name.startsWith(prefix))
        .sort((a, b) => {
          const aMs = parseIsoMs(a.createdAt) ?? 0;
          const bMs = parseIsoMs(b.createdAt) ?? 0;
          if (bMs !== aMs) return bMs - aMs;
          return b.name.localeCompare(a.name);
        });
      for (const candidate of ready) {
        const meta = await readSnapshotMeta(candidate.snapshotId);
        if (meta?.name !== undefined && meta.name !== name) continue;
        return { id: candidate.name, label: meta?.label ?? "" };
      }
      // Fallback for pre-existing saved snapshots created directly under `name`.
      if (VALID_SAVED_SNAPSHOT_NAME_RE.test(name)) {
        try {
          const { snapshot } = await json(
            { method: "GET", path: `/saved-snapshots/${encodeURIComponent(name)}` },
            SavedSnapshotInfoResponseSchema,
          );
          if (snapshot.status === "ready") {
            const meta = await readSnapshotMeta(snapshot.snapshotId);
            if (meta?.name === undefined || meta.name === name) {
              return { id: snapshot.name, label: meta?.label ?? "" };
            }
          }
        } catch (error) {
          if (!(error instanceof ProviderError && error.code === "not_found")) throw error;
        }
      }
      return undefined;
    },

    async save(machineId, name, label, replacing) {
      await writeFile(
        machineId,
        IMAGE_META_SANDBOX_PATH,
        new TextEncoder().encode(JSON.stringify({ name, label })),
      );
      let versionName = makeVersionedSnapshotName(name);
      if (replacing && versionName === replacing.id) {
        versionName = makeVersionedSnapshotName(name);
      }
      await send({
        method: "POST",
        path: "/saved-snapshots",
        json: { sandboxId: machineId, name: versionName },
      });
      const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
      let delayMs = 2_000;
      try {
        for (;;) {
          const { snapshot } = await json(
            { method: "GET", path: `/saved-snapshots/${encodeURIComponent(versionName)}` },
            SavedSnapshotInfoResponseSchema,
          );
          if (snapshot.status === "ready") return;
          if (snapshot.status === "failed") {
            throw fail(
              `boat.dev saved snapshot "${name}" (${versionName}) failed${snapshot.error ? `: ${snapshot.error}` : ""}`,
              "provider",
            );
          }
          if (Date.now() > deadline) {
            throw fail(`boat.dev saved snapshot "${name}" (${versionName}) did not finish in time`, "timeout");
          }
          await sleep(delayMs);
          delayMs = Math.min(5_000, Math.round(delayMs * 1.25));
        }
      } catch (error) {
        await send({ method: "DELETE", path: `/saved-snapshots/${encodeURIComponent(versionName)}` }).catch(() => undefined);
        throw error;
      }
    },

    async remove(id) {
      try {
        await send({ method: "DELETE", path: `/saved-snapshots/${encodeURIComponent(id)}` });
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") return;
        throw error;
      }
    },
  };

  return {
    name: NAME,
    capabilities: getProviderCapabilities({ name: NAME }),
    maxExecMs: (EXEC_CAP_SECONDS - 10) * 1000,
    images,

    async create(input) {
      const from = input.from ?? options.from;
      const body: Record<string, unknown> = {
        type: size,
        name: `agenthaul-${randomUUID().slice(0, 8)}`,
        labels: input.labels,
        noEnv,
      };
      if (from) body.from = from;
      if (input.lifetimeMinutes !== undefined) {
        if (!Number.isFinite(input.lifetimeMinutes) || input.lifetimeMinutes <= 0) {
          throw fail("lifetimeMinutes must be a positive number.", "invalid");
        }
        const requestedSeconds = Math.floor(input.lifetimeMinutes * 60);
        if (requestedSeconds < 1) {
          throw fail("lifetimeMinutes must be at least 1 second for boat.dev.", "invalid");
        }
        body.ttlSeconds = Math.min(2_592_000, requestedSeconds);
      }
      const { sandbox } = await json(
        { method: "POST", path: "/sandboxes", json: body, idempotent: true },
        CreateSandboxResponseSchema,
      );
      try {
        if (!READY_STATES.has(sandbox.state)) {
          await waitUntilReady(sandbox.id);
        }
      } catch (error) {
        await destroy(sandbox.id).catch(() => undefined);
        throw error;
      }
      return sandbox.id;
    },

    async lookup({ id, name }): Promise<MachineInfo> {
      const s = id ? await getSandbox(id) : await byName(name ?? "");
      return { id: s.id, state: stateOf(s.state) };
    },

    async wake(id) {
      const s = await getSandbox(id);
      if (READY_STATES.has(s.state)) return;
      let resumed = false;
      if (!STARTING_STATES.has(s.state)) {
        await send({
          method: "POST",
          path: `${sandboxPath(id)}/resume`,
          json: { type: size },
          idempotent: true,
        });
        resumed = true;
      }
      try {
        await waitUntilReady(id);
      } catch (error) {
        if (resumed) {
          await send({ method: "POST", path: `${sandboxPath(id)}/stop` }).catch(() => undefined);
        }
        throw error;
      }
    },

    async exec(id, script, { timeoutMs }): Promise<ExecResult> {
      const client = new AbortController();
      const timer = setTimeout(() => client.abort(), timeoutMs);
      try {
        const res = await json(
          {
            method: "POST",
            path: `${sandboxPath(id)}/commands`,
            json: {
              command: `bash -c ${quote(script)}`,
              timeoutSeconds: Math.min(EXEC_CAP_SECONDS, Math.max(1, Math.ceil(timeoutMs / 1000))),
            },
            signal: client.signal,
            timeoutMs: timeoutMs + 30_000,
          },
          CommandResponseSchema,
        );
        const timedOut = res.timedOut === true;
        if (!timedOut && res.exitCode === undefined) {
          throw fail("boat.dev command response omitted exitCode", "provider");
        }
        return {
          code: timedOut ? null : (res.exitCode ?? null),
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
          timedOut,
        };
      } catch (error) {
        if (client.signal.aborted) {
          return { code: null, stdout: "", stderr: "", timedOut: true };
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },

    write: writeFile,

    async read(id, path) {
      try {
        const res = await json(
          {
            method: "GET",
            path: `${sandboxPath(id)}/files`,
            query: { path, encoding: "base64" },
            timeoutMs: 300_000,
          },
          FileReadResponseSchema,
        );
        return res.encoding === "utf8"
          ? new TextEncoder().encode(res.content)
          : new Uint8Array(Buffer.from(res.content, "base64"));
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") {
          throw fail(`No such file: ${path}`, "not_found");
        }
        // Files > 5 MiB require a signed download URL.
        if (error instanceof ProviderError && error.message.includes("413")) {
          const { url } = await json(
            { method: "POST", path: `${sandboxPath(id)}/files/download-url`, json: { path } },
            FileUrlResponseSchema,
          );
          const res = await doFetch(url, { method: "GET", signal: AbortSignal.timeout(300_000) });
          if (res.status === 404) throw fail(`No such file: ${path}`, "not_found");
          if (!res.ok) {
            throw fail(`boat.dev signed download for ${path} failed with ${res.status}`, res.status >= 500 ? "unavailable" : "provider");
          }
          return new Uint8Array(await res.arrayBuffer());
        }
        throw error;
      }
    },

    destroy,

    async list(): Promise<ListedMachine[]> {
      const all: ListedMachine[] = [];
      let cursor: string | undefined;
      do {
        const page = await json(
          {
            method: "GET",
            path: "/sandboxes",
            query: { limit: "200", cursor },
          },
          SandboxListResponseSchema,
        );
        for (const s of page.sandboxes) {
          if (s.state === "cancelled") continue;
          const labels = s.labels ?? {};
          const createdMs = parseIsoMs(s.createdAt) ?? parseIsoMs(labels[CREATED_AT_LABEL]);
          let fixedExpiresMs = parseIsoMs(labels[EXPIRES_AT_LABEL]);
          if (fixedExpiresMs === undefined && createdMs !== undefined) {
            const minutes = Number(labels[LIFETIME_MINUTES_LABEL]);
            if (Number.isFinite(minutes) && minutes > 0) {
              fixedExpiresMs = createdMs + Math.round(minutes * 60_000);
            }
          }
          const archiveMs = parseIsoMs(s.archiveAfter);
          let expiresAt: string | undefined;
          if (fixedExpiresMs !== undefined && archiveMs !== undefined) {
            expiresAt = new Date(Math.min(fixedExpiresMs, archiveMs)).toISOString();
          } else if (fixedExpiresMs !== undefined) {
            expiresAt = new Date(fixedExpiresMs).toISOString();
          } else if (s.archiveAfter) {
            expiresAt = s.archiveAfter;
          }
          all.push({
            id: s.id,
            ...(s.name ? { name: s.name } : {}),
            state: stateOf(s.state),
            labels,
            ...(s.createdAt ? { createdAt: s.createdAt } : {}),
            ...(expiresAt ? { expiresAt } : {}),
          });
        }
        cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      } while (cursor);
      return all;
    },
  };
}
