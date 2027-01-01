// Freestyle (https://freestyle.sh) VMs through Freestyle's own SDK, the `freestyle` package
// (install it next to agenthaul). Freestyle VMs have /dev/kvm, so they can run the Android
// emulator, and named snapshots, so the phone image boots in seconds.
import { Freestyle } from "freestyle";
import { z } from "zod";
import { getProviderCapabilities } from "../capabilities.js";
import { errorMessage } from "../core/json.js";
import { log, sleep } from "../core/log.js";
import { CREATE_ID_LABEL, DEFAULT_EPHEMERAL_LIFETIME_MINUTES } from "../core/machine.js";
import {
  ProviderError,
  recordCredentialPresence,
  type ExecResult,
  type ImageStore,
  type ListedMachine,
  type MachineInfo,
  type MachineState,
  type Provider,
} from "../core/provider.js";
import { bash, quote } from "../core/shell.js";

export interface FreestyleOptions {
  /** Default: FREESTYLE_API_KEY from the environment. */
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  /** Snapshot new machines boot from when a spec gives no `from`. Default: Freestyle's `freestyle/ubuntu`. */
  snapshot?: string | undefined;
  /** Linux user commands run as. Default `root`. */
  user?: string;
  /** Pause a machine after this long without network activity. Default: never. */
  idleTimeoutMinutes?: number;
  /** Base backoff delay in ms for transient retries. Default 500. */
  retryDelayMs?: number;
  /** For tests: a client with the parts of the Freestyle SDK this provider uses. */
  client?: FreestyleClient;
}

export interface FreestyleVmData {
  id: string;
  state: string;
  slug?: string | null;
  displayName?: string | null;
  metadata?: Record<string, string>;
  createdAt?: string;
  ttlSeconds?: number | null;
}

/** The slice of the `freestyle` SDK agenthaul uses (so tests can pass a fake). */
export interface FreestyleClient {
  vms: {
    create(options: {
      snapshotId?: string | null;
      ttlSeconds?: number | null;
      idleTimeoutSeconds?: number | null;
      metadata?: Record<string, string>;
      firewall: { rules: { action: "allow"; source: Record<string, never>; destination: { public: true } }[] };
    }): Promise<{ vmId: string }>;
    list(options?: { limit?: number; offset?: number }): Promise<{ vms: FreestyleVmData[]; totalCount?: number }>;
    get(vmIdOrSlug: string): Promise<{ id: string; state: string }>;
    ref(vmIdOrSlug: string): FreestyleVm;
    snapshots: {
      get(snapshotIdOrSlug: string): Promise<{ id: string; displayName?: string | null }>;
      update(snapshotId: string, options: { slug?: string; displayName?: string }): Promise<unknown>;
      delete(snapshotId: string): Promise<void>;
    };
  };
}

export interface FreestyleVm {
  exec(options: { command: string; linuxUser?: string; timeoutMs?: number }): Promise<{
    stdout?: string | null;
    stderr?: string | null;
    statusCode?: number | null;
  }>;
  start(): Promise<unknown>;
  delete(): Promise<void>;
  snapshot(options: { slug?: string; displayName?: string }): Promise<unknown>;
  fs: {
    writeFile(path: string, content: Uint8Array): Promise<void>;
    readFile(path: string): Promise<Uint8Array>;
  };
}

const NAME = "freestyle";
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
const fail = (message: string, code: ProviderError["code"], cause?: unknown) => new ProviderError(message, code, NAME, { cause });
const HttpStatusSchema = z.object({ status: z.number() });

type RetryPolicy = "idempotent" | "exec" | "rate_limit";

function httpStatus(error: unknown): number | undefined {
  const parsed = HttpStatusSchema.safeParse(error);
  return parsed.success ? parsed.data.status : undefined;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  if (/timed?\s*out|timeout|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT/i.test(error.message)) return true;
  if ("cause" in error && error.cause && error.cause !== error) return isTimeoutError(error.cause);
  return false;
}

function isTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "FreestyleTransportError") return true;
  if (/fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|network|connection/i.test(error.message)) return true;
  if ("cause" in error && error.cause && error.cause !== error) return isTransportError(error.cause);
  return false;
}

function classifyError(error: unknown): { status: number | undefined; code: ProviderError["code"] } {
  const s = httpStatus(error);
  const code: ProviderError["code"] =
    s === 404
      ? "not_found"
      : s === 429
        ? "quota"
        : s === 408 || (s === undefined && isTimeoutError(error))
          ? "timeout"
          : s !== undefined && s >= 500
            ? "unavailable"
            : s === 400 || s === 422
              ? "invalid"
              : s !== undefined
                ? "provider"
                : "unavailable";
  return { status: s, code };
}

function maxRetriesFor(policy: RetryPolicy, status: number | undefined, error: unknown): number {
  if (status === 429) return 4;
  if (policy === "idempotent") {
    if (status === 408 || (status !== undefined && status >= 500) || status === undefined) return 4;
    return 0;
  }
  if (policy === "exec") {
    if (status === 502 || status === 503 || status === 504) return 2;
    if (status === undefined && !isTimeoutError(error) && isTransportError(error)) return 2;
    return 0;
  }
  return 0;
}

/** Freestyle errors as ProviderErrors with bounded exponential backoff retries on transient failures. */
async function call<T>(what: string, fn: () => Promise<T>, policy: RetryPolicy, baseDelayMs: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const { status, code } = classifyError(error);
      const maxRetries = maxRetriesFor(policy, status, error);
      if (attempt < maxRetries) {
        const delayMs = baseDelayMs > 0 ? Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt) : 0;
        log(`Freestyle ${what} failed (${status !== undefined ? `HTTP ${status}` : code}); retrying (${attempt + 1}/${maxRetries})...`);
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }
      throw fail(`Freestyle ${what} failed: ${errorMessage(error)}`, code, error);
    }
  }
}

export function stateOf(state: string): MachineState {
  if (state === "running") return "running";
  if (state === "paused" || state === "pausing") return "paused";
  if (state === "starting") return "starting";
  return "stopped";
}

export function freestyle(options: FreestyleOptions = {}): Provider & { images: ImageStore } {
  let client = options.client;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const run = <T>(what: string, fn: () => Promise<T>, policy: RetryPolicy = "idempotent") => call(what, fn, policy, retryDelayMs);
  const sdk = (): FreestyleClient => {
    if (client) return client;
    const apiKey = (options.apiKey ?? process.env.FREESTYLE_API_KEY)?.trim();
    if (!apiKey) throw fail("No Freestyle API key: set FREESTYLE_API_KEY or pass apiKey.", "invalid");
    client = new Freestyle({
      apiKey,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    }) as unknown as FreestyleClient;
    return client;
  };
  const vm = (id: string) => sdk().vms.ref(id);

  async function list(): Promise<ListedMachine[]> {
    const all: ListedMachine[] = [];
    const limit = 100;
    for (let offset = 0; ; ) {
      const page = await run("VM list", () => sdk().vms.list({ limit, offset }));
      for (const item of page.vms) {
        const createdMs = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
        const expiresAt =
          item.ttlSeconds && item.ttlSeconds > 0 && Number.isFinite(createdMs)
            ? new Date(createdMs + item.ttlSeconds * 1000).toISOString()
            : undefined;
        all.push({
          id: item.id,
          ...(item.slug ? { name: item.slug } : {}),
          state: stateOf(item.state),
          labels: item.metadata ?? {},
          ...(item.createdAt ? { createdAt: item.createdAt } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        });
      }
      offset += page.vms.length;
      if (page.vms.length < limit || (page.totalCount !== undefined && offset >= page.totalCount)) break;
    }
    return all;
  }

  const images: ImageStore = {
    async get(name) {
      try {
        const s = await run("snapshot lookup", () => sdk().vms.snapshots.get(name));
        return { id: s.id, label: s.displayName ?? "" };
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") return undefined;
        throw error;
      }
    },
    async save(machineId, name, label, replacing) {
      const take = () => run("snapshot", () => vm(machineId).snapshot({ slug: name, displayName: label }), "rate_limit");
      try {
        await take();
      } catch (error) {
        if (!replacing) throw error;
        // A snapshot cannot take a slug another one holds: free it (the old one keeps its id), then retry.
        await run("snapshot rename", () => sdk().vms.snapshots.update(replacing.id, { slug: "" }));
        try {
          await take();
        } catch (retryError) {
          try {
            await run("snapshot restore", () => sdk().vms.snapshots.update(replacing.id, { slug: name }));
          } catch (restoreError) {
            throw fail(
              `Freestyle snapshot save failed (${errorMessage(retryError)}) and restoring previous snapshot ${replacing.id} to slug "${name}" also failed (${errorMessage(restoreError)}); snapshot ${replacing.id} remains available by ID without slug "${name}".`,
              "provider",
              retryError,
            );
          }
          throw retryError;
        }
      }
    },
    async stage(machineId, label) {
      const created = await run(
        "snapshot stage",
        () => vm(machineId).snapshot({ displayName: `${label} (staging)` }),
        "rate_limit",
      );
      const parsed = z
        .object({
          snapshotId: z.string().min(1).optional(),
          id: z.string().min(1).optional(),
          snapshot: z.object({ id: z.string().min(1) }).optional(),
        })
        .safeParse(created);
      const id = parsed.success ? (parsed.data.snapshotId ?? parsed.data.snapshot?.id ?? parsed.data.id) : undefined;
      if (!id) throw fail("Freestyle snapshot stage did not return a snapshotId.", "provider");
      return { id, label };
    },
    async promote(stagedId, name, label, replacing) {
      const assign = () => run("snapshot promote", () => sdk().vms.snapshots.update(stagedId, { slug: name, displayName: label }));
      try {
        await assign();
      } catch (error) {
        if (!replacing) throw error;
        await run("snapshot rename", () => sdk().vms.snapshots.update(replacing.id, { slug: "" }));
        try {
          await assign();
        } catch (promoteError) {
          try {
            await run("snapshot restore", () => sdk().vms.snapshots.update(replacing.id, { slug: name }));
          } catch (restoreError) {
            throw fail(
              `Freestyle snapshot promote failed (${errorMessage(promoteError)}) and restoring previous snapshot ${replacing.id} to slug "${name}" also failed (${errorMessage(restoreError)}); snapshot ${replacing.id} remains available by ID without slug "${name}".`,
              "provider",
              promoteError,
            );
          }
          throw promoteError;
        }
      }
    },
    async remove(id) {
      await run("snapshot delete", () => sdk().vms.snapshots.delete(id));
    },
  };

  const provider: Provider & { images: ImageStore } = {
    name: NAME,
    capabilities: getProviderCapabilities({ name: NAME }),
    // Without Freestyle's native guest agent one exec may last at most 5 minutes.
    maxExecMs: 280_000,
    images,

    async create(input) {
      const lifetimeMinutes =
        input.lifetimeMinutes !== undefined && Number.isFinite(input.lifetimeMinutes) && input.lifetimeMinutes > 0
          ? input.lifetimeMinutes
          : DEFAULT_EPHEMERAL_LIFETIME_MINUTES;
      const createId = (input.idempotencyKey ?? input.labels[CREATE_ID_LABEL])?.trim().slice(0, 63);
      const metadata = Object.fromEntries(Object.entries(input.labels).map(([k, v]) => [k.slice(0, 63), v.slice(0, 63)]));
      if (createId) metadata[CREATE_ID_LABEL] = createId;
      try {
        const created = await run(
          "VM create",
          () =>
            sdk().vms.create({
              snapshotId: input.from ?? options.snapshot ?? null,
              ttlSeconds: Math.max(1, Math.round(lifetimeMinutes * 60)),
              idleTimeoutSeconds: options.idleTimeoutMinutes ? Math.round(options.idleTimeoutMinutes * 60) : -1,
              metadata,
              firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] },
            }),
          "rate_limit",
        );
        return created.vmId;
      } catch (error) {
        if (createId && error instanceof ProviderError && (error.code === "timeout" || error.code === "unavailable")) {
          try {
            const existing = (await list()).find((m) => m.labels[CREATE_ID_LABEL] === createId);
            if (existing) {
              log(`Adopted existing Freestyle VM ${existing.id} after ambiguous create failure (create_id=${createId}).`);
              return existing.id;
            }
          } catch (listError) {
            log(
              `WARNING: Freestyle VM create failed (${errorMessage(error)}) and lookup for create_id=${createId} also failed: ${errorMessage(listError)}.`,
            );
          }
        }
        throw error;
      }
    },

    async lookup({ id, name }): Promise<MachineInfo> {
      const data = await run("VM lookup", () => sdk().vms.get(id ?? name ?? ""));
      return { id: data.id, state: stateOf(data.state) };
    },

    async wake(id) {
      await run("VM start", () => vm(id).start());
    },

    async exec(id, script, { timeoutMs }): Promise<ExecResult> {
      const r = await run(
        "exec",
        () => vm(id).exec({ command: bash(script), linuxUser: options.user ?? "root", timeoutMs }),
        "exec",
      );
      const code = r.statusCode ?? null;
      return { code, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: code === null };
    },

    async write(id, path, data) {
      // Large files go up in resumable chunks (the SDK switches over above 8 MiB).
      try {
        await run(`write ${path}`, () => vm(id).fs.writeFile(path, data));
      } catch (error) {
        // Most likely a missing parent directory: create it and try once more.
        const dir = path.slice(0, path.lastIndexOf("/"));
        if (!dir) throw error;
        const r = await provider.exec(id, `mkdir -p -- ${quote(dir)}`, { timeoutMs: 30_000 });
        if (r.code !== 0) throw error;
        await run(`write ${path}`, () => vm(id).fs.writeFile(path, data));
      }
    },

    async read(id, path) {
      return run(`read ${path}`, () => vm(id).fs.readFile(path));
    },

    async destroy(id) {
      try {
        await run("VM delete", () => vm(id).delete());
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") return;
        throw error;
      }
    },

    list,
  };
  return recordCredentialPresence(
    provider,
    {
      explicit: { FREESTYLE_API_KEY: Boolean(options.apiKey?.trim()) },
      ...(options.client ? { customClient: true } : {}),
    },
    [options.apiKey],
  );
}
