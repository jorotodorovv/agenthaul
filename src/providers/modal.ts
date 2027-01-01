// Modal (https://modal.com) Sandboxes through Modal's official TypeScript SDK, the `modal`
// package (install it next to agenthaul). Sandboxes boot in seconds, bill only while running,
// and can mount persistent Modal Volumes so ephemeral check runs keep warm package/build caches
// with zero idle cost.
import { getProviderCapabilities } from "../capabilities.js";
import {
  AlreadyExistsError,
  ClientClosedError,
  ConflictError,
  ExecutionError,
  InternalFailure,
  InvalidError,
  ModalClient as ModalSdkClient,
  NotFoundError,
  RemoteError,
  ResourceExhaustedError,
  SandboxFilesystemError,
  SandboxFilesystemNotFoundError,
  SandboxPaused,
  SandboxTimeoutError,
  TimeoutError,
} from "modal";
import { log } from "../core/log.js";
import { CREATE_ID_LABEL, CREATED_AT_LABEL, DEFAULT_EPHEMERAL_LIFETIME_MINUTES, EXPIRES_AT_LABEL } from "../core/machine.js";
import {
  ProviderError,
  recordCredentialPresence,
  type ExecResult,
  type ListedMachine,
  type MachineInfo,
  type MachineState,
  type Provider,
  type ProviderErrorCode,
} from "../core/provider.js";
import { quote } from "../core/shell.js";

export interface ModalOptions {
  /** Modal App name that owns the sandboxes (created if missing). Default `"agenthaul"`. */
  app?: string;
  /** Default container registry image when a spec gives no `from`. Default `"ubuntu:24.04"`. */
  image?: string;
  /** Optional Dockerfile commands layered onto the image via `Image.dockerfileCommands()`. */
  dockerfileCommands?: string[];
  /** Physical CPU core reservation (can be fractional). */
  cpu?: number;
  /** Memory reservation in MiB. */
  memoryMiB?: number;
  /** GPU reservation (e.g. `"T4"`, `"A10G"`, `"H100"`), or a ranked preference list. */
  gpu?: string | string[];
  /** Terminate a sandbox after this many idle minutes to avoid burning credits. */
  idleTimeoutMinutes?: number;
  /** Map of mount path (e.g. `"/cache"`) to Modal Volume name (created if missing). */
  volumes?: Record<string, string>;
  /** Optional Modal environment name (falls back to `MODAL_ENVIRONMENT` / profile). */
  environment?: string;
  /** Optional Modal token ID (falls back to `MODAL_TOKEN_ID` / `~/.modal.toml`). */
  tokenId?: string;
  /** Optional Modal token secret (falls back to `MODAL_TOKEN_SECRET` / `~/.modal.toml`). */
  tokenSecret?: string;
  /** For tests: a client with the slice of the Modal SDK this provider uses. */
  client?: ModalClient;
}

export interface ModalApp {
  readonly appId: string;
  readonly name?: string;
}

export interface ModalVolume {
  readonly volumeId: string;
  readonly name?: string;
}

export interface ModalImage {
  readonly imageId?: string;
  dockerfileCommands(commands: string[]): ModalImage;
}

export interface ModalReadStream {
  readText(): Promise<string>;
  getReader?(): {
    read(): Promise<{ done: boolean; value?: string | undefined }>;
    releaseLock(): void;
  };
}

export interface ModalProcess {
  readonly stdout: ModalReadStream;
  readonly stderr: ModalReadStream;
  wait(): Promise<number>;
}

export interface ModalSandboxFilesystem {
  writeBytes(data: Uint8Array | ArrayBuffer | Buffer, remotePath: string): Promise<void>;
  readBytes(remotePath: string): Promise<Uint8Array>;
}

export interface ModalSandbox {
  readonly sandboxId: string;
  readonly filesystem: ModalSandboxFilesystem;
  exec(
    command: string[],
    params?: {
      mode?: "text" | "binary";
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore";
      timeoutMs?: number;
    },
  ): Promise<ModalProcess>;
  poll(): Promise<number | null>;
  terminate(params?: { wait?: boolean }): Promise<void | number>;
  waitUntilReady?(timeoutMs?: number): Promise<void>;
  getTags(): Promise<Record<string, string>>;
  detach?(): void;
}

/** The slice of the `modal` SDK agenthaul uses (so tests can pass a fake). */
export interface ModalClient {
  apps: {
    fromName(name: string, params?: { createIfMissing?: boolean }): Promise<ModalApp>;
  };
  images: {
    fromId(imageId: string): Promise<ModalImage>;
    fromRegistry(tag: string): ModalImage;
  };
  volumes: {
    fromName(name: string, params?: { createIfMissing?: boolean }): Promise<ModalVolume>;
  };
  sandboxes: {
    create(
      app: ModalApp,
      image: ModalImage,
      params?: {
        cpu?: number;
        memoryMiB?: number;
        gpu?: string | string[];
        timeoutMs?: number;
        idleTimeoutMs?: number;
        volumes?: Record<string, ModalVolume>;
        tags?: Record<string, string>;
      },
    ): Promise<ModalSandbox>;
    fromId(sandboxId: string): Promise<ModalSandbox>;
    fromName(appName: string, name: string, params?: { includeTerminated?: boolean }): Promise<ModalSandbox>;
    list(params?: { appId?: string; tags?: Record<string, string> }): AsyncIterable<ModalSandbox>;
  };
}

const NAME = "modal";
const DEFAULT_APP = "agenthaul";
const DEFAULT_IMAGE = "ubuntu:24.04";
// Modal execs are bounded by sandbox lifetime; keep single execs under 10 minutes so longer work
// automatically runs as a detached job with line streaming and reconnect resilience.
const MAX_EXEC_MS = 10 * 60_000;

// gRPC status codes surfaced by nice-grpc ClientError.
const GRPC_INVALID_ARGUMENT = 3;
const GRPC_DEADLINE_EXCEEDED = 4;
const GRPC_NOT_FOUND = 5;
const GRPC_RESOURCE_EXHAUSTED = 8;
const GRPC_UNIMPLEMENTED = 12;
const GRPC_INTERNAL = 13;
const GRPC_UNAVAILABLE = 14;
const GRPC_UNAUTHENTICATED = 16;

const NETWORK_UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EPIPE"]);

const fail = (message: string, code: ProviderErrorCode, cause?: unknown) => new ProviderError(message, code, NAME, { cause });

const grpcCode = (error: unknown): number | undefined => {
  const c = (error as { code?: unknown } | null)?.code;
  return typeof c === "number" ? c : undefined;
};

const stringCode = (error: unknown): string | undefined => {
  const c = (error as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : undefined;
};

const httpStatus = (error: unknown): number | undefined => {
  const s = (error as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
};

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "");
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function isTimeoutError(error: unknown): boolean {
  if (error instanceof TimeoutError || error instanceof SandboxTimeoutError) return true;
  const name = errorName(error);
  if (name === "TimeoutError" || name === "SandboxTimeoutError") return true;
  if (grpcCode(error) === GRPC_DEADLINE_EXCEEDED) return true;
  if (stringCode(error) === "ETIMEDOUT") return true;
  const msg = errorMessage(error);
  return /deadline exceeded/i.test(msg);
}

/** Map Modal SDK and gRPC errors onto agenthaul's ProviderErrorCode. */
export function errorCode(error: unknown): ProviderErrorCode {
  if (error instanceof ProviderError) return error.code;
  const name = errorName(error);
  const g = grpcCode(error);
  const s = httpStatus(error);
  const sc = stringCode(error);

  if (
    error instanceof NotFoundError ||
    error instanceof SandboxFilesystemNotFoundError ||
    name === "NotFoundError" ||
    name === "SandboxFilesystemNotFoundError" ||
    g === GRPC_NOT_FOUND ||
    s === 404
  ) {
    return "not_found";
  }
  if (error instanceof ResourceExhaustedError || name === "ResourceExhaustedError" || g === GRPC_RESOURCE_EXHAUSTED || s === 429) {
    return "quota";
  }
  if (isTimeoutError(error)) return "timeout";
  if (
    error instanceof InvalidError ||
    name === "InvalidError" ||
    g === GRPC_INVALID_ARGUMENT ||
    g === GRPC_UNAUTHENTICATED ||
    s === 400 ||
    s === 401 ||
    s === 422
  ) {
    return "invalid";
  }
  if (g === GRPC_UNIMPLEMENTED) return "unsupported";
  if (
    error instanceof InternalFailure ||
    error instanceof ClientClosedError ||
    name === "InternalFailure" ||
    name === "ClientClosedError" ||
    g === GRPC_INTERNAL ||
    g === GRPC_UNAVAILABLE ||
    (s !== undefined && s >= 500) ||
    (sc !== undefined && (NETWORK_UNAVAILABLE_CODES.has(sc) || sc.startsWith("UND_ERR_")))
  ) {
    return "unavailable";
  }
  if (
    error instanceof AlreadyExistsError ||
    error instanceof ConflictError ||
    error instanceof RemoteError ||
    error instanceof ExecutionError ||
    error instanceof SandboxPaused ||
    error instanceof SandboxFilesystemError ||
    g !== undefined ||
    s !== undefined
  ) {
    return "provider";
  }
  return "unavailable";
}

function toProviderError(what: string, error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  return fail(`Modal ${what} failed: ${errorMessage(error)}`, errorCode(error), error);
}

async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toProviderError(what, error);
  }
}

/** Modal requires timeoutMs values to be positive multiples of 1000 ms. */
const toModalTimeoutMs = (ms: number): number => Math.max(1, Math.ceil(ms / 1000)) * 1000;
const minutesToModalTimeoutMs = (minutes: number): number => Math.max(1, Math.round(minutes * 60)) * 1000;

function parseIsoString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** Map a Modal `poll()` exit code to agenthaul's MachineState. */
export function stateOf(exitCode: number | null): MachineState {
  return exitCode === null ? "running" : "stopped";
}

/** Read a Modal text stream incrementally so partial output survives a timeout. */
async function collectStream(stream: ModalReadStream): Promise<{ text: string; timedOut: boolean }> {
  if (typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const chunks: string[] = [];
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) return { text: chunks.join(""), timedOut: false };
        if (next.value !== undefined) chunks.push(next.value);
      }
    } catch (error) {
      if (isTimeoutError(error)) return { text: chunks.join(""), timedOut: true };
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  try {
    return { text: await stream.readText(), timedOut: false };
  } catch (error) {
    if (isTimeoutError(error)) return { text: "", timedOut: true };
    throw error;
  }
}

export function modal(options: ModalOptions = {}): Provider {
  const appName = options.app?.trim() || DEFAULT_APP;
  let client = options.client;
  let cachedApp: ModalApp | undefined;
  const handles = new Map<string, ModalSandbox>();

  const sdk = (): ModalClient => {
    if (client) return client;
    const tokenId = options.tokenId?.trim();
    const tokenSecret = options.tokenSecret?.trim();
    if ((tokenId && !tokenSecret) || (!tokenId && tokenSecret)) {
      throw fail("Modal credentials require both tokenId and tokenSecret.", "invalid");
    }
    try {
      client = new ModalSdkClient({
        ...(tokenId && tokenSecret ? { tokenId, tokenSecret } : {}),
        ...(options.environment ? { environment: options.environment } : {}),
      }) as unknown as ModalClient;
      return client;
    } catch (error) {
      throw toProviderError("client initialization", error);
    }
  };

  async function getApp(createIfMissing: true): Promise<ModalApp>;
  async function getApp(createIfMissing: boolean): Promise<ModalApp | undefined>;
  async function getApp(createIfMissing: boolean): Promise<ModalApp | undefined> {
    if (cachedApp) return cachedApp;
    try {
      cachedApp = await call(`app lookup ${appName}`, () => sdk().apps.fromName(appName, { createIfMissing }));
      return cachedApp;
    } catch (error) {
      if (!createIfMissing && error instanceof ProviderError && error.code === "not_found") return undefined;
      throw error;
    }
  }

  async function sandbox(id: string): Promise<ModalSandbox> {
    const existing = handles.get(id);
    if (existing) return existing;
    const sb = await call("sandbox lookup", () => sdk().sandboxes.fromId(id));
    handles.set(id, sb);
    return sb;
  }

  const provider: Provider = {
    name: NAME,
    capabilities: getProviderCapabilities({ name: NAME }),
    maxExecMs: MAX_EXEC_MS,

    async create(input) {
      const app = await getApp(true);
      const imageRef = input.from ?? options.image ?? DEFAULT_IMAGE;
      let image = imageRef.startsWith("im-")
        ? await call(`image lookup ${imageRef}`, () => sdk().images.fromId(imageRef))
        : sdk().images.fromRegistry(imageRef);
      if (options.dockerfileCommands?.length) {
        image = image.dockerfileCommands(options.dockerfileCommands);
      }

      const volumeEntries = Object.entries(options.volumes ?? {});
      const volumes = volumeEntries.length
        ? Object.fromEntries(
            await Promise.all(
              volumeEntries.map(async ([mountPath, volumeName]) => [
                mountPath,
                await call(`volume lookup ${volumeName}`, () => sdk().volumes.fromName(volumeName, { createIfMissing: true })),
              ]),
            ),
          )
        : undefined;

      const now = new Date();
      const lifetimeMinutes =
        input.lifetimeMinutes !== undefined && Number.isFinite(input.lifetimeMinutes) && input.lifetimeMinutes > 0
          ? input.lifetimeMinutes
          : DEFAULT_EPHEMERAL_LIFETIME_MINUTES;
      const timeoutMs = minutesToModalTimeoutMs(lifetimeMinutes);
      const idleTimeoutMs =
        options.idleTimeoutMinutes !== undefined && Number.isFinite(options.idleTimeoutMinutes) && options.idleTimeoutMinutes > 0
          ? minutesToModalTimeoutMs(options.idleTimeoutMinutes)
          : undefined;

      const createId = (input.idempotencyKey ?? input.labels[CREATE_ID_LABEL])?.trim();
      const tags: Record<string, string> = { ...input.labels };
      if (createId) tags[CREATE_ID_LABEL] = createId;
      if (!tags[CREATED_AT_LABEL]) tags[CREATED_AT_LABEL] = now.toISOString();
      if (!tags[EXPIRES_AT_LABEL]) {
        tags[EXPIRES_AT_LABEL] = new Date(now.getTime() + timeoutMs).toISOString();
      }

      let sb: ModalSandbox;
      try {
        sb = await call("sandbox create", () =>
          sdk().sandboxes.create(app, image, {
            ...(options.cpu !== undefined ? { cpu: options.cpu } : {}),
            ...(options.memoryMiB !== undefined ? { memoryMiB: options.memoryMiB } : {}),
            ...(options.gpu !== undefined ? { gpu: options.gpu } : {}),
            timeoutMs,
            ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
            ...(volumes ? { volumes } : {}),
            ...(Object.keys(tags).length ? { tags } : {}),
          }),
        );
      } catch (error) {
        if (createId && error instanceof ProviderError && (error.code === "timeout" || error.code === "unavailable")) {
          let adopted: ModalSandbox | undefined;
          try {
            for await (const candidate of sdk().sandboxes.list({ appId: app.appId, tags: { [CREATE_ID_LABEL]: createId } })) {
              let candidateTags: Record<string, string>;
              try {
                candidateTags = await candidate.getTags();
              } catch (tagError) {
                if (errorCode(tagError) === "not_found") continue;
                throw tagError;
              }
              if (candidateTags[CREATE_ID_LABEL] === createId) {
                adopted = candidate;
                break;
              }
            }
          } catch (listError) {
            log(
              `WARNING: Modal sandbox create failed (${errorMessage(error)}) and lookup for create_id=${createId} also failed: ${errorMessage(listError)}.`,
            );
          }
          if (adopted) {
            log(`Adopted existing Modal sandbox ${adopted.sandboxId} after ambiguous create failure (create_id=${createId}).`);
            sb = adopted;
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }

      const waitUntilReady = sb.waitUntilReady;
      if (waitUntilReady) {
        try {
          await call("sandbox ready", () => waitUntilReady.call(sb));
        } catch (error) {
          try {
            await sb.terminate({ wait: true });
          } catch (termError) {
            const alreadyGone =
              errorCode(termError) === "not_found" ||
              (await sb.poll().catch(() => null)) !== null;
            if (!alreadyGone) {
              log(
                `WARNING: failed to terminate Modal sandbox ${sb.sandboxId} after readiness failure: ${errorMessage(termError)}. ` +
                  `Run \`agenthaul reap\` to clean it up.`,
              );
            }
          }
          sb.detach?.();
          throw error;
        }
      }

      handles.set(sb.sandboxId, sb);
      return sb.sandboxId;
    },

    async lookup({ id, name }): Promise<MachineInfo> {
      let sb: ModalSandbox;
      if (id) {
        sb = await call("sandbox lookup", () => sdk().sandboxes.fromId(id));
      } else if (name) {
        sb = await call("sandbox lookup", () => sdk().sandboxes.fromName(appName, name));
      } else {
        throw fail("Modal lookup requires an id or a name.", "invalid");
      }
      const exitCode = await call("sandbox poll", () => sb.poll());
      if (exitCode === null) handles.set(sb.sandboxId, sb);
      else handles.delete(sb.sandboxId);
      return { id: sb.sandboxId, state: stateOf(exitCode) };
    },

    async wake(id) {
      const sb = await call("sandbox lookup", () => sdk().sandboxes.fromId(id));
      const exitCode = await call("sandbox poll", () => sb.poll());
      if (exitCode !== null) {
        handles.delete(id);
        throw fail(
          `Modal sandbox ${id} has already terminated (exit code ${exitCode}) and cannot be restarted; create a new sandbox instead.`,
          "unsupported",
        );
      }
      handles.set(sb.sandboxId, sb);
    },

    async exec(id, script, { timeoutMs }): Promise<ExecResult> {
      const sb = await sandbox(id);
      const modalTimeoutMs = toModalTimeoutMs(timeoutMs);
      const started = Date.now();
      const proc = await call("exec", () =>
        sb.exec(["bash", "-c", script], {
          mode: "text",
          stdout: "pipe",
          stderr: "pipe",
          timeoutMs: modalTimeoutMs,
        }),
      );

      const [stdoutRes, stderrRes, waitRes] = await Promise.allSettled([
        collectStream(proc.stdout),
        collectStream(proc.stderr),
        proc.wait(),
      ]);

      const stdout = stdoutRes.status === "fulfilled" ? stdoutRes.value.text : "";
      const stderr = stderrRes.status === "fulfilled" ? stderrRes.value.text : "";
      const waitTimedOut = waitRes.status === "rejected" && isTimeoutError(waitRes.reason);
      const streamTimedOut =
        (stdoutRes.status === "fulfilled" && stdoutRes.value.timedOut) ||
        (stderrRes.status === "fulfilled" && stderrRes.value.timedOut);
      // Modal's container runtime kills timed-out execs with SIGKILL (137) or 124; if the server
      // finishes right at our timeout window before the client deadline fires, report timedOut.
      const serverTimedOut =
        waitRes.status === "fulfilled" &&
        (waitRes.value === 137 || waitRes.value === 124) &&
        Date.now() - started >= modalTimeoutMs - 250;

      if (waitTimedOut || streamTimedOut || serverTimedOut) {
        return { code: null, stdout, stderr, timedOut: true };
      }
      if (waitRes.status === "rejected") throw toProviderError("exec", waitRes.reason);
      if (stdoutRes.status === "rejected") throw toProviderError("exec stdout", stdoutRes.reason);
      if (stderrRes.status === "rejected") throw toProviderError("exec stderr", stderrRes.reason);

      return { code: waitRes.value, stdout, stderr, timedOut: false };
    },

    async write(id, path, data) {
      const sb = await sandbox(id);
      try {
        await call(`write ${path}`, () => sb.filesystem.writeBytes(data, path));
      } catch (error) {
        // Fallback for environments where parent directories are not created automatically.
        if (!(error instanceof ProviderError && error.code === "not_found")) throw error;
        const dir = path.slice(0, path.lastIndexOf("/"));
        if (!dir) throw error;
        const r = await provider.exec(id, `mkdir -p -- ${quote(dir)}`, { timeoutMs: 30_000 });
        if (r.code !== 0) throw error;
        await call(`write ${path}`, () => sb.filesystem.writeBytes(data, path));
      }
    },

    async read(id, path) {
      const sb = await sandbox(id);
      return call(`read ${path}`, () => sb.filesystem.readBytes(path));
    },

    async destroy(id) {
      const cached = handles.get(id);
      handles.delete(id);
      let sb: ModalSandbox | undefined;
      try {
        const target = cached ?? (await call("sandbox lookup", () => sdk().sandboxes.fromId(id)));
        sb = target;
        await call("sandbox terminate", () => target.terminate({ wait: true }));
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") return;
        // Treat already-terminated sandboxes as successfully destroyed.
        if (sb) {
          const exitCode = await sb.poll().catch(() => null);
          if (exitCode !== null) return;
        }
        throw error;
      } finally {
        sb?.detach?.();
      }
    },

    async list(): Promise<ListedMachine[]> {
      const app = await getApp(false);
      if (!app) return [];
      const all: ListedMachine[] = [];
      await call("sandbox list", async () => {
        for await (const sb of sdk().sandboxes.list({ appId: app.appId })) {
          let labels: Record<string, string> = {};
          try {
            labels = await sb.getTags();
          } catch (error) {
            if (errorCode(error) === "not_found") continue;
            throw error;
          }
          const createdAt = parseIsoString(labels[CREATED_AT_LABEL]);
          const expiresAt = parseIsoString(labels[EXPIRES_AT_LABEL]);
          all.push({
            id: sb.sandboxId,
            state: "running",
            labels,
            ...(createdAt ? { createdAt } : {}),
            ...(expiresAt ? { expiresAt } : {}),
          });
        }
      });
      return all;
    },
  };

  return recordCredentialPresence(
    provider,
    {
      explicit: {
        MODAL_TOKEN_ID: Boolean(options.tokenId?.trim()),
        MODAL_TOKEN_SECRET: Boolean(options.tokenSecret?.trim()),
      },
      ...(options.client ? { customClient: true } : {}),
    },
    [options.tokenId, options.tokenSecret],
  );
}
