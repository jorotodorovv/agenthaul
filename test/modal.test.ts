import { describe, expect, test } from "bun:test";
import {
  AlreadyExistsError,
  ClientClosedError,
  ConflictError,
  ExecutionError,
  InternalFailure,
  InvalidError,
  NotFoundError,
  RemoteError,
  ResourceExhaustedError,
  SandboxFilesystemError,
  SandboxFilesystemNotFoundError,
  SandboxPaused,
  SandboxTimeoutError,
  TimeoutError,
} from "modal";
import { CREATE_ID_LABEL, CREATED_AT_LABEL, EXPIRES_AT_LABEL } from "../src/core/machine.js";
import { isNotFound, ProviderError } from "../src/core/provider.js";
import {
  errorCode,
  modal,
  stateOf,
  type ModalClient,
  type ModalImage,
  type ModalOptions,
  type ModalProcess,
  type ModalReadStream,
  type ModalSandbox,
} from "../src/providers/modal.js";

function textStream(text: string): ModalReadStream {
  return {
    async readText() {
      return text;
    },
  };
}

/** A ReadableStream that yields chunks and then errors (simulating partial output before timeout). */
function failingStream(chunks: string[], error: Error): ModalReadStream {
  let i = 0;
  const rs = new ReadableStream<string>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]!);
      else controller.error(error);
    },
  });
  return {
    async readText() {
      throw error;
    },
    getReader: () => rs.getReader(),
  };
}

interface FakeSandboxConfig {
  sandboxId?: string;
  exitCode?: number | null;
  tags?: Record<string, string>;
  exec?: ModalSandbox["exec"];
  writeBytes?: ModalSandbox["filesystem"]["writeBytes"];
  readBytes?: ModalSandbox["filesystem"]["readBytes"];
  waitUntilReady?: ModalSandbox["waitUntilReady"];
  terminate?: ModalSandbox["terminate"];
  getTags?: ModalSandbox["getTags"];
}

function fakeModal(
  options: {
    providerOptions?: Omit<ModalOptions, "client">;
    sandboxOverrides?: FakeSandboxConfig;
    sandboxes?: Map<string, ModalSandbox>;
    namedSandboxes?: Map<string, ModalSandbox>;
    listed?: ModalSandbox[];
    missingApp?: boolean;
  } = {},
) {
  const log: unknown[][] = [];
  const files = new Map<string, Uint8Array>();
  const sandboxes = options.sandboxes ?? new Map<string, ModalSandbox>();
  const named = options.namedSandboxes ?? new Map<string, ModalSandbox>();

  const makeImage = (tag: string, commands: string[] = []): ModalImage & { tag: string; commands: string[] } => ({
    tag,
    commands,
    dockerfileCommands(cmds) {
      log.push(["dockerfileCommands", tag, cmds]);
      return makeImage(tag, [...commands, ...cmds]);
    },
  });

  const makeSandbox = (cfg: FakeSandboxConfig = {}): ModalSandbox => {
    const id = cfg.sandboxId ?? "sb-1";
    let exitCode: number | null = cfg.exitCode ?? null;
    const tags = { ...(cfg.tags ?? {}) };
    const sb: ModalSandbox = {
      sandboxId: id,
      filesystem: {
        async writeBytes(data, remotePath) {
          log.push(["writeBytes", id, remotePath, data instanceof Uint8Array ? data.length : data.byteLength]);
          if (cfg.writeBytes) return cfg.writeBytes(data, remotePath);
          const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
          files.set(remotePath, bytes);
        },
        async readBytes(remotePath) {
          log.push(["readBytes", id, remotePath]);
          if (cfg.readBytes) return cfg.readBytes(remotePath);
          const f = files.get(remotePath);
          if (!f) throw new SandboxFilesystemNotFoundError(`No such file: ${remotePath}`);
          return new Uint8Array(f);
        },
      },
      async exec(command, params) {
        log.push(["exec", id, command, params]);
        if (cfg.exec) return cfg.exec(command, params);
        return {
          stdout: textStream("ok\n"),
          stderr: textStream(""),
          async wait() {
            return 0;
          },
        };
      },
      async poll() {
        log.push(["poll", id]);
        return exitCode;
      },
      async terminate(params) {
        log.push(["terminate", id, params]);
        if (cfg.terminate) return cfg.terminate(params);
        exitCode = 137;
      },
      async waitUntilReady(timeoutMs) {
        log.push(["waitUntilReady", id, timeoutMs]);
        if (cfg.waitUntilReady) return cfg.waitUntilReady(timeoutMs);
      },
      detach() {
        log.push(["detach", id]);
      },
      async getTags() {
        log.push(["getTags", id]);
        if (cfg.getTags) return cfg.getTags();
        return { ...tags };
      },
    };
    return sb;
  };

  const defaultSb = makeSandbox({ sandboxId: "sb-1", ...options.sandboxOverrides });
  if (!sandboxes.has("sb-1")) sandboxes.set("sb-1", defaultSb);

  const client: ModalClient = {
    apps: {
      async fromName(name, params) {
        log.push(["apps.fromName", name, params]);
        if (options.missingApp && !params?.createIfMissing) {
          throw new NotFoundError(`App '${name}' not found`);
        }
        return { appId: `ap-${name}`, name };
      },
    },
    images: {
      async fromId(imageId) {
        log.push(["images.fromId", imageId]);
        if (imageId === "im-missing") throw new NotFoundError(`Image ${imageId} not found`);
        return makeImage(imageId);
      },
      fromRegistry(tag) {
        log.push(["images.fromRegistry", tag]);
        return makeImage(tag);
      },
    },
    volumes: {
      async fromName(name, params) {
        log.push(["volumes.fromName", name, params]);
        return { volumeId: `vo-${name}`, name };
      },
    },
    sandboxes: {
      async create(app, image, params) {
        log.push(["sandboxes.create", app, image, params]);
        const sb = makeSandbox({
          sandboxId: "sb-created",
          ...(params?.tags ? { tags: params.tags } : {}),
          ...options.sandboxOverrides,
        });
        sandboxes.set(sb.sandboxId, sb);
        return sb;
      },
      async fromId(sandboxId) {
        log.push(["sandboxes.fromId", sandboxId]);
        const sb = sandboxes.get(sandboxId);
        if (!sb) {
          // Modal's fromId is lazy; subsequent RPCs (poll/terminate) fail with gRPC NOT_FOUND.
          return {
            sandboxId,
            filesystem: {
              async writeBytes() {
                throw Object.assign(new Error("not found"), { code: 5 });
              },
              async readBytes() {
                throw Object.assign(new Error("not found"), { code: 5 });
              },
            },
            async exec() {
              throw Object.assign(new Error("not found"), { code: 5 });
            },
            async poll() {
              throw Object.assign(new Error("not found"), { code: 5 });
            },
            async terminate() {
              throw Object.assign(new Error("not found"), { code: 5 });
            },
            detach() {
              log.push(["detach", sandboxId]);
            },
            async getTags() {
              throw Object.assign(new Error("not found"), { code: 5 });
            },
          };
        }
        return sb;
      },
      async fromName(appName, name, params) {
        log.push(["sandboxes.fromName", appName, name, params]);
        const hit = named.get(`${appName}:${name}`);
        if (!hit) throw new NotFoundError(`Sandbox '${name}' not found in App '${appName}'`);
        return hit;
      },
      async *list(params) {
        log.push(["sandboxes.list", params]);
        for (const sb of options.listed ?? []) yield sb;
      },
    },
  };

  return {
    log,
    files,
    sandboxes,
    makeSandbox,
    provider: modal({ ...options.providerOptions, client }),
  };
}

describe("modal provider", () => {
  test("create resolves app, registry image, dockerfileCommands, volumes, timeouts, resources and tags", async () => {
    const { provider, log } = fakeModal({
      providerOptions: {
        app: "my-ci",
        image: "node:22-bookworm",
        dockerfileCommands: ["RUN apt-get update && apt-get install -y git"],
        cpu: 4,
        memoryMiB: 8192,
        gpu: "T4",
        idleTimeoutMinutes: 5,
        volumes: { "/cache/bun": "bun-cache", "/cache/turbo": "turbo-cache" },
      },
    });

    const id = await provider.create({
      lifetimeMinutes: 30,
      labels: { agenthaul: "check", repo: "agenthaul" },
    });
    expect(id).toBe("sb-created");

    expect(log).toContainEqual(["apps.fromName", "my-ci", { createIfMissing: true }]);
    expect(log).toContainEqual(["images.fromRegistry", "node:22-bookworm"]);
    expect(log).toContainEqual(["dockerfileCommands", "node:22-bookworm", ["RUN apt-get update && apt-get install -y git"]]);
    expect(log).toContainEqual(["volumes.fromName", "bun-cache", { createIfMissing: true }]);
    expect(log).toContainEqual(["volumes.fromName", "turbo-cache", { createIfMissing: true }]);

    const createCall = log.find((entry) => entry[0] === "sandboxes.create")!;
    const params = createCall[3] as Record<string, unknown>;
    expect(params).toMatchObject({
      cpu: 4,
      memoryMiB: 8192,
      gpu: "T4",
      timeoutMs: 30 * 60_000,
      idleTimeoutMs: 5 * 60_000,
      volumes: {
        "/cache/bun": { volumeId: "vo-bun-cache", name: "bun-cache" },
        "/cache/turbo": { volumeId: "vo-turbo-cache", name: "turbo-cache" },
      },
    });
    const tags = params.tags as Record<string, string>;
    expect(tags.agenthaul).toBe("check");
    expect(tags.repo).toBe("agenthaul");
    expect(Number.isFinite(Date.parse(tags[CREATED_AT_LABEL]!))).toBe(true);
    expect(Date.parse(tags[EXPIRES_AT_LABEL]!)).toBeGreaterThan(Date.parse(tags[CREATED_AT_LABEL]!));
    expect(log.some((entry) => entry[0] === "waitUntilReady" && entry[1] === "sb-created")).toBe(true);
  });

  test("create supports `from` as either a Modal image ID (im-...) or a registry ref", async () => {
    const byId = fakeModal();
    await byId.provider.create({ from: "im-abc123", labels: {} });
    expect(byId.log).toContainEqual(["apps.fromName", "agenthaul", { createIfMissing: true }]);
    expect(byId.log).toContainEqual(["images.fromId", "im-abc123"]);

    const byRef = fakeModal();
    await byRef.provider.create({ from: "debian:bookworm-slim", labels: {} });
    expect(byRef.log).toContainEqual(["images.fromRegistry", "debian:bookworm-slim"]);

    const defaulted = fakeModal();
    await defaulted.provider.create({ labels: {} });
    expect(defaulted.log).toContainEqual(["images.fromRegistry", "ubuntu:24.04"]);
    const defaultParams = defaulted.log.find((entry) => entry[0] === "sandboxes.create")![3] as Record<string, unknown>;
    expect(defaultParams.timeoutMs).toBe(60 * 60_000);
    const defaultTags = defaultParams.tags as Record<string, string>;
    expect(Number.isFinite(Date.parse(defaultTags[EXPIRES_AT_LABEL]!))).toBe(true);
    expect(Date.parse(defaultTags[EXPIRES_AT_LABEL]!) - Date.parse(defaultTags[CREATED_AT_LABEL]!)).toBe(60 * 60_000);
  });

  test("create terminates and detaches the sandbox if readiness fails", async () => {
    const { provider, log } = fakeModal({
      sandboxOverrides: {
        async waitUntilReady() {
          throw new TimeoutError("readiness probe timed out");
        },
      },
    });
    const err = await provider.create({ labels: { agenthaul: "check" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("timeout");
    expect(log).toContainEqual(["terminate", "sb-created", { wait: true }]);
    expect(log).toContainEqual(["detach", "sb-created"]);
  });

  test("lookup resolves by id or name, maps running/stopped state, and reports not_found", async () => {
    const named = new Map<string, ModalSandbox>();
    const { provider, sandboxes, makeSandbox } = fakeModal({
      providerOptions: { app: "ci-app" },
      namedSandboxes: named,
    });
    const stopped = makeSandbox({ sandboxId: "sb-done", exitCode: 0 });
    const namedSb = makeSandbox({ sandboxId: "sb-named", exitCode: null });
    sandboxes.set("sb-done", stopped);
    named.set("ci-app:warm-box", namedSb);

    expect(await provider.lookup({ id: "sb-1" })).toEqual({ id: "sb-1", state: "running" });
    expect(await provider.lookup({ id: "sb-done" })).toEqual({ id: "sb-done", state: "stopped" });
    expect(await provider.lookup({ name: "warm-box" })).toEqual({ id: "sb-named", state: "running" });

    expect(isNotFound(await provider.lookup({ id: "sb-missing" }).catch((e: unknown) => e))).toBe(true);
    expect(isNotFound(await provider.lookup({ name: "nope" }).catch((e: unknown) => e))).toBe(true);

    const invalid = await provider.lookup({}).catch((e: unknown) => e);
    expect(invalid).toBeInstanceOf(ProviderError);
    expect((invalid as ProviderError).code).toBe("invalid");
  });

  test("wake succeeds on a running sandbox and fails informatively on a terminated one", async () => {
    const { provider, sandboxes, makeSandbox } = fakeModal();
    sandboxes.set("sb-stopped", makeSandbox({ sandboxId: "sb-stopped", exitCode: 137 }));

    await provider.wake("sb-1");

    const err = await provider.wake("sb-stopped").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("unsupported");
    expect((err as ProviderError).message).toMatch(/already terminated.*137.*cannot be restarted/i);

    expect(isNotFound(await provider.wake("sb-missing").catch((e: unknown) => e))).toBe(true);
  });

  test("exec runs bash -c, rounds timeoutMs to whole seconds, and collects stdout, stderr and exit code", async () => {
    const { provider, log } = fakeModal({
      sandboxOverrides: {
        async exec() {
          return {
            stdout: textStream("out 42\n"),
            stderr: textStream("warn\n"),
            async wait() {
              return 3;
            },
          };
        },
      },
    });

    const result = await provider.exec("sb-1", 'echo "out 42"; echo warn >&2; exit 3', { timeoutMs: 2_500 });
    expect(result).toEqual({ code: 3, stdout: "out 42\n", stderr: "warn\n", timedOut: false });
    expect(log).toContainEqual([
      "exec",
      "sb-1",
      ["bash", "-c", 'echo "out 42"; echo warn >&2; exit 3'],
      { mode: "text", stdout: "pipe", stderr: "pipe", timeoutMs: 3_000 },
    ]);
  });

  test("exec reports timeouts and preserves partial streamed output", async () => {
    const deadlineErr = new Error("Deadline exceeded while waiting for exec ex-1");
    const timed = fakeModal({
      sandboxOverrides: {
        async exec(): Promise<ModalProcess> {
          return {
            stdout: failingStream(["line 1\n", "line 2\n"], new Error("Deadline exceeded while streaming stdio for exec ex-1")),
            stderr: failingStream(["err 1\n"], new SandboxTimeoutError("timed out")),
            async wait() {
              throw deadlineErr;
            },
          };
        },
      },
    });

    expect(await timed.provider.exec("sb-1", "sleep 60", { timeoutMs: 2_000 })).toEqual({
      code: null,
      stdout: "line 1\nline 2\n",
      stderr: "err 1\n",
      timedOut: true,
    });

    const broken = fakeModal({
      sandboxOverrides: {
        async exec(): Promise<ModalProcess> {
          return {
            stdout: textStream(""),
            stderr: textStream(""),
            async wait() {
              throw new InternalFailure("router dropped");
            },
          };
        },
      },
    });
    const err = await broken.provider.exec("sb-1", "true", { timeoutMs: 5_000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("unavailable");
  });

  test("write and read transfer arbitrary binary bytes, create missing parent dirs, and map missing reads to not_found", async () => {
    const { provider, files } = fakeModal();
    const binary = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    await provider.write("sb-1", "/workspace/blob.bin", binary);
    expect([...(await provider.read("sb-1", "/workspace/blob.bin"))]).toEqual([...binary]);
    expect(files.has("/workspace/blob.bin")).toBe(true);
    expect(isNotFound(await provider.read("sb-1", "/workspace/missing.bin").catch((e: unknown) => e))).toBe(true);

    // If writeBytes reports a missing parent dir, provider creates it via mkdir -p and retries once.
    let firstWrite = true;
    const retryCase = fakeModal({
      sandboxOverrides: {
        async writeBytes(data, remotePath) {
          if (firstWrite) {
            firstWrite = false;
            throw new SandboxFilesystemNotFoundError(`Parent directory missing for ${remotePath}`);
          }
          retryCase.files.set(remotePath, new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data)));
        },
      },
    });
    await retryCase.provider.write("sb-1", "/deep/nested dir/file.bin", new Uint8Array([9, 8]));
    expect(retryCase.log).toContainEqual([
      "exec",
      "sb-1",
      ["bash", "-c", "mkdir -p -- '/deep/nested dir'"],
      { mode: "text", stdout: "pipe", stderr: "pipe", timeoutMs: 30_000 },
    ]);
    expect([...(retryCase.files.get("/deep/nested dir/file.bin") ?? [])]).toEqual([9, 8]);
  });

  test("destroy terminates and detaches sandboxes and is idempotent on missing or already-terminated sandboxes", async () => {
    const { provider, log } = fakeModal();
    await provider.destroy("sb-1");
    expect(log).toContainEqual(["terminate", "sb-1", { wait: true }]);
    expect(log).toContainEqual(["detach", "sb-1"]);

    // Missing sandbox succeeds silently.
    await provider.destroy("sb-missing");

    // Already-terminated sandbox whose terminate throws ConflictError succeeds silently.
    const alreadyDone = fakeModal({
      sandboxOverrides: {
        exitCode: 0,
        async terminate() {
          throw new ConflictError("sandbox already terminated");
        },
      },
    });
    await alreadyDone.provider.destroy("sb-1");

    // Real unavailable error on a live sandbox propagates.
    const failing = fakeModal({
      sandboxOverrides: {
        exitCode: null,
        async terminate() {
          throw new InternalFailure("backend unavailable");
        },
      },
    });
    const err = await failing.provider.destroy("sb-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("unavailable");
  });

  test("list returns active sandboxes with tags and timestamps, skips vanished sandboxes, and returns [] if app is missing", async () => {
    const empty = fakeModal({ missingApp: true });
    expect(await empty.provider.list!()).toEqual([]);

    const helper = fakeModal();
    const sb1 = helper.makeSandbox({
      sandboxId: "sb-a",
      tags: {
        agenthaul: "check",
        [CREATED_AT_LABEL]: "2026-12-07T10:00:00.000Z",
        [EXPIRES_AT_LABEL]: "2026-12-07T10:30:00.000Z",
      },
    });
    const sbVanished = helper.makeSandbox({
      sandboxId: "sb-gone",
      async getTags() {
        throw new NotFoundError("sandbox vanished");
      },
    });
    const sb2 = helper.makeSandbox({
      sandboxId: "sb-b",
      tags: { custom: "v" },
    });

    const { provider, log } = fakeModal({ listed: [sb1, sbVanished, sb2] });
    const listed = await provider.list!();
    expect(log).toContainEqual(["apps.fromName", "agenthaul", { createIfMissing: false }]);
    expect(log).toContainEqual(["sandboxes.list", { appId: "ap-agenthaul" }]);
    expect(listed).toEqual([
      {
        id: "sb-a",
        state: "running",
        labels: {
          agenthaul: "check",
          [CREATED_AT_LABEL]: "2026-12-07T10:00:00.000Z",
          [EXPIRES_AT_LABEL]: "2026-12-07T10:30:00.000Z",
        },
        createdAt: "2026-12-07T10:00:00.000Z",
        expiresAt: "2026-12-07T10:30:00.000Z",
      },
      {
        id: "sb-b",
        state: "running",
        labels: { custom: "v" },
      },
    ]);
  });

  test("error mapping and partial credential validation", async () => {
    expect(errorCode(new NotFoundError("missing"))).toBe("not_found");
    expect(errorCode(new SandboxFilesystemNotFoundError("no file"))).toBe("not_found");
    expect(errorCode(Object.assign(new Error("grpc 5"), { code: 5 }))).toBe("not_found");
    expect(errorCode(new ResourceExhaustedError("limit"))).toBe("quota");
    expect(errorCode(Object.assign(new Error("grpc 8"), { code: 8 }))).toBe("quota");
    expect(errorCode(new TimeoutError("slow"))).toBe("timeout");
    expect(errorCode(new SandboxTimeoutError("slow"))).toBe("timeout");
    expect(errorCode(Object.assign(new Error("grpc 4"), { code: 4 }))).toBe("timeout");
    expect(errorCode(new InvalidError("bad"))).toBe("invalid");
    expect(errorCode(Object.assign(new Error("grpc 3"), { code: 3 }))).toBe("invalid");
    expect(errorCode(Object.assign(new Error("grpc 16"), { code: 16 }))).toBe("invalid");
    expect(errorCode(Object.assign(new Error("grpc 12"), { code: 12 }))).toBe("unsupported");
    expect(errorCode(new InternalFailure("oops"))).toBe("unavailable");
    expect(errorCode(new ClientClosedError("closed"))).toBe("unavailable");
    expect(errorCode(Object.assign(new Error("grpc 14"), { code: 14 }))).toBe("unavailable");
    expect(errorCode(Object.assign(new Error("conn refused"), { code: "ECONNREFUSED" }))).toBe("unavailable");
    expect(errorCode(new AlreadyExistsError("dup"))).toBe("provider");
    expect(errorCode(new ConflictError("conflict"))).toBe("provider");
    expect(errorCode(new ExecutionError("exec"))).toBe("provider");
    expect(errorCode(new RemoteError("remote"))).toBe("provider");
    expect(errorCode(new SandboxPaused("paused"))).toBe("provider");
    expect(errorCode(new SandboxFilesystemError("fs"))).toBe("provider");

    expect(stateOf(null)).toBe("running");
    expect(stateOf(0)).toBe("stopped");
    expect(stateOf(137)).toBe("stopped");

    const partialCreds = modal({ tokenId: "ak-only" });
    const err = await partialCreds.lookup({ id: "sb-1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("invalid");
    expect((err as ProviderError).message).toMatch(/tokenId and tokenSecret/);
  });

  test("create preserves CREATE_ID_LABEL and adopts matching sandbox on ambiguous timeout/unavailable errors", async () => {
    const createId = "modal-create-id-123";
    const makeAdoptionHarness = (opts: {
      createError: Error;
      candidates?: ModalSandbox[];
    }) => {
      const log: unknown[][] = [];
      let listCalls = 0;
      const client: ModalClient = {
        apps: {
          async fromName(name) {
            return { appId: `ap-${name}`, name };
          },
        },
        images: {
          async fromId(id) {
            return { imageId: id, dockerfileCommands: () => ({ imageId: id, dockerfileCommands: () => { throw new Error("unused"); } }) };
          },
          fromRegistry(tag) {
            return { imageId: tag, dockerfileCommands: () => { throw new Error("unused"); } };
          },
        },
        volumes: {
          async fromName(name) {
            return { volumeId: `vo-${name}`, name };
          },
        },
        sandboxes: {
          async create(_app, _image, params) {
            log.push(["create", params]);
            throw opts.createError;
          },
          async fromId(sandboxId) {
            throw new NotFoundError(`missing ${sandboxId}`);
          },
          async fromName(_app, name) {
            throw new NotFoundError(`missing ${name}`);
          },
          async *list(params) {
            listCalls += 1;
            log.push(["list", params]);
            for (const c of opts.candidates ?? []) yield c;
          },
        },
      };
      return { log, provider: modal({ app: "ci-app", client }), getListCalls: () => listCalls };
    };

    const helper = fakeModal();
    const wrong = helper.makeSandbox({ sandboxId: "sb-wrong", tags: { [CREATE_ID_LABEL]: "other-id" } });
    const match = helper.makeSandbox({ sandboxId: "sb-match", tags: { [CREATE_ID_LABEL]: createId } });

    const onTimeout = makeAdoptionHarness({
      createError: new TimeoutError("create RPC timed out"),
      candidates: [wrong, match],
    });
    expect(await onTimeout.provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId })).toBe("sb-match");
    const createParams = onTimeout.log.find((e) => e[0] === "create")![1] as { tags: Record<string, string> };
    expect(createParams.tags[CREATE_ID_LABEL]).toBe(createId);
    expect(onTimeout.log).toContainEqual(["list", { appId: "ap-ci-app", tags: { [CREATE_ID_LABEL]: createId } }]);
    expect(helper.log.some((e) => e[0] === "waitUntilReady" && e[1] === "sb-match")).toBe(true);

    // Ambiguous InternalFailure with no matching sandbox rethrows original unavailable error.
    const noMatch = makeAdoptionHarness({
      createError: new InternalFailure("backend hiccup"),
      candidates: [wrong],
    });
    const noMatchErr = await noMatch.provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId }).catch((e: unknown) => e);
    expect(noMatchErr).toBeInstanceOf(ProviderError);
    expect((noMatchErr as ProviderError).code).toBe("unavailable");
    expect(noMatch.getListCalls()).toBe(1);

    // Definitive InvalidError never calls sandboxes.list.
    const invalid = makeAdoptionHarness({
      createError: new InvalidError("bad image"),
      candidates: [match],
    });
    const invalidErr = await invalid.provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId }).catch((e: unknown) => e);
    expect(invalidErr).toBeInstanceOf(ProviderError);
    expect((invalidErr as ProviderError).code).toBe("invalid");
    expect(invalid.getListCalls()).toBe(0);
  });

  test("adopted sandbox logs loudly if terminate fails after waitUntilReady error", async () => {
    const createId = "modal-ready-fail-7";
    const helper = fakeModal();
    const flaky = helper.makeSandbox({
      sandboxId: "sb-adopted-flaky",
      tags: { [CREATE_ID_LABEL]: createId },
      async waitUntilReady() {
        throw new TimeoutError("never became ready");
      },
      async terminate() {
        throw new InternalFailure("terminate failed");
      },
    });
    const client: ModalClient = {
      apps: { async fromName(name) { return { appId: `ap-${name}`, name }; } },
      images: {
        async fromId(id) { return { imageId: id, dockerfileCommands: () => { throw new Error("unused"); } }; },
        fromRegistry(tag) { return { imageId: tag, dockerfileCommands: () => { throw new Error("unused"); } }; },
      },
      volumes: { async fromName(name) { return { volumeId: `vo-${name}`, name }; } },
      sandboxes: {
        async create() { throw new InternalFailure("lost response"); },
        async fromId(id) { throw new NotFoundError(id); },
        async fromName(_app, name) { throw new NotFoundError(name); },
        async *list() { yield flaky; },
      },
    };
    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const provider = modal({ client });
      const err = await provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe("timeout");
      expect(helper.log).toContainEqual(["detach", "sb-adopted-flaky"]);
      const output = stderr.join("");
      expect(output).toContain("WARNING");
      expect(output).toContain("sb-adopted-flaky");
      expect(output).toContain("terminate failed");
      expect(output).toContain("agenthaul reap");
    } finally {
      process.stderr.write = origErr;
    }
  });
});
