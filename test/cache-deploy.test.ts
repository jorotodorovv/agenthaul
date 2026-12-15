import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import worker, {
  type Env as WorkerEnv,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from "../assets/cloudflare-turbo-cache/src/index.js";
import { main } from "../src/cli.js";
import {
  deployCloudflareCache,
  inferWorkerNameFromUrl,
  loadBundledWorkerScript,
  parseTeamsList,
  writeTokenToEnvLocal,
  type WranglerRunner,
} from "../src/core/cache-deploy.js";
import { gitRepo, tempDir } from "./helpers.js";

interface StoredObject {
  bytes: Uint8Array;
  httpEtag: string;
  customMetadata?: Record<string, string>;
}

function createMemoryR2(): { bucket: R2BucketLike; store: Map<string, StoredObject> } {
  const store = new Map<string, StoredObject>();

  const toBytes = async (
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
  ): Promise<Uint8Array> => {
    if (value === null) return new Uint8Array(0);
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    const reader = value.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  const toMeta = (entry: StoredObject): R2ObjectLike => ({
    size: entry.bytes.byteLength,
    httpEtag: entry.httpEtag,
    ...(entry.customMetadata !== undefined ? { customMetadata: { ...entry.customMetadata } } : {}),
  });

  const bucket: R2BucketLike = {
    async head(key: string): Promise<R2ObjectLike | null> {
      const entry = store.get(key);
      return entry ? toMeta(entry) : null;
    },
    async get(key: string): Promise<R2ObjectBodyLike | null> {
      const entry = store.get(key);
      if (!entry) return null;
      const copy = entry.bytes.slice(0);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      });
      return { ...toMeta(entry), body };
    },
    async put(
      key: string,
      value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
      options?: R2PutOptionsLike,
    ): Promise<R2ObjectLike | null> {
      const bytes = await toBytes(value);
      const etag = `"${createHash("md5").update(bytes).digest("hex")}"`;
      const entry: StoredObject = {
        bytes,
        httpEtag: etag,
        ...(options?.customMetadata !== undefined ? { customMetadata: { ...options.customMetadata } } : {}),
      };
      store.set(key, entry);
      return toMeta(entry);
    },
    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) store.delete(key);
    },
  };

  return { bucket, store };
}

interface MockWorkerState {
  scriptSource: string;
  metadata: {
    main_module: string;
    compatibility_date: string;
    bindings: Array<{ type: string; name: string; bucket_name?: string; text?: string }>;
    keep_bindings?: string[];
  };
  secrets: Map<string, string>;
  subdomainEnabled: boolean;
}

interface MockCfState {
  accounts: Array<{ id: string; name: string }>;
  subdomain: string;
  buckets: Map<string, { r2: ReturnType<typeof createMemoryR2>; lifecycle: Record<string, unknown>[] }>;
  workers: Map<string, MockWorkerState>;
  calls: Array<{ method: string; path: string }>;
}

function createMockCloudflare(
  apiToken: string,
  initial: Partial<Pick<MockCfState, "accounts" | "subdomain">> = {},
): { state: MockCfState; fetch: typeof fetch } {
  const state: MockCfState = {
    accounts: initial.accounts ?? [{ id: "acct-123", name: "Acme" }],
    subdomain: initial.subdomain ?? "acme-sub",
    buckets: new Map(),
    workers: new Map(),
    calls: [],
  };

  const cfJson = (result: unknown, status = 200, errors: Array<{ code?: number; message?: string }> = []): Response =>
    new Response(JSON.stringify({ success: status >= 200 && status < 300 && errors.length === 0, result, errors }), {
      status,
      headers: { "content-type": "application/json" },
    });

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input.toString(), init);
    const url = new URL(req.url);

    // Route deployed *.workers.dev requests directly to the real Worker handler backed by mock R2!
    if (url.hostname.endsWith(`.${state.subdomain}.workers.dev`)) {
      const workerName = url.hostname.slice(0, url.hostname.length - `.${state.subdomain}.workers.dev`.length);
      const deployed = state.workers.get(workerName);
      if (!deployed || !deployed.subdomainEnabled) {
        return new Response("Worker not found", { status: 404 });
      }
      const r2Binding = deployed.metadata.bindings.find((b) => b.type === "r2_bucket" && b.name === "CACHE_BUCKET");
      const bucketEntry = r2Binding?.bucket_name ? state.buckets.get(r2Binding.bucket_name) : undefined;
      if (!bucketEntry) {
        return new Response("Missing R2 bucket binding", { status: 500 });
      }
      const allowedTeams = deployed.metadata.bindings.find((b) => b.type === "plain_text" && b.name === "ALLOWED_TEAMS")?.text;
      const readOnly = deployed.metadata.bindings.find((b) => b.type === "plain_text" && b.name === "READ_ONLY")?.text;
      const turboToken = deployed.secrets.get("TURBO_TOKEN");
      const env: WorkerEnv = {
        CACHE_BUCKET: bucketEntry.r2.bucket,
        ...(turboToken !== undefined ? { TURBO_TOKEN: turboToken } : {}),
        ...(allowedTeams !== undefined ? { ALLOWED_TEAMS: allowedTeams } : {}),
        ...(readOnly !== undefined ? { READ_ONLY: readOnly } : {}),
      };
      return worker.fetch(req, env);
    }

    // Cloudflare REST API v4 mock.
    if (req.headers.get("authorization") !== `Bearer ${apiToken}`) {
      return cfJson(null, 401, [{ code: 10000, message: "Authentication error" }]);
    }

    const prefix = "/client/v4";
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    const method = req.method.toUpperCase();
    state.calls.push({ method, path });

    if (method === "GET" && path === "/accounts") {
      return cfJson(state.accounts);
    }

    const acctMatch = path.match(/^\/accounts\/([^/]+)(\/.*)$/);
    if (!acctMatch) return cfJson(null, 404, [{ message: "Not found" }]);
    const accountId = acctMatch[1]!;
    const rest = acctMatch[2]!;
    if (!state.accounts.some((a) => a.id === accountId)) {
      return cfJson(null, 404, [{ message: "Unknown account" }]);
    }

    // R2 bucket get
    const bucketGetMatch = rest.match(/^\/r2\/buckets\/([^/]+)$/);
    if (method === "GET" && bucketGetMatch) {
      const name = decodeURIComponent(bucketGetMatch[1]!);
      if (!state.buckets.has(name)) return cfJson(null, 404, [{ code: 10006, message: "Bucket not found" }]);
      return cfJson({ name });
    }

    // R2 bucket create
    if (method === "POST" && rest === "/r2/buckets") {
      const body = (await req.json()) as { name: string };
      if (state.buckets.has(body.name)) {
        return cfJson(null, 409, [{ code: 10004, message: "Bucket already exists" }]);
      }
      state.buckets.set(body.name, { r2: createMemoryR2(), lifecycle: [] });
      return cfJson({ name: body.name }, 201);
    }

    // R2 bucket lifecycle get/put
    const lifecycleMatch = rest.match(/^\/r2\/buckets\/([^/]+)\/lifecycle$/);
    if (lifecycleMatch) {
      const name = decodeURIComponent(lifecycleMatch[1]!);
      const entry = state.buckets.get(name);
      if (!entry) return cfJson(null, 404, [{ code: 10006, message: "Bucket not found" }]);
      if (method === "GET") {
        return cfJson({ rules: entry.lifecycle });
      }
      if (method === "PUT") {
        const body = (await req.json()) as { rules: Record<string, unknown>[] };
        entry.lifecycle = body.rules;
        return cfJson({ rules: entry.lifecycle });
      }
    }

    // Worker secrets list
    const secretsMatch = rest.match(/^\/workers\/scripts\/([^/]+)\/secrets$/);
    if (method === "GET" && secretsMatch) {
      const name = decodeURIComponent(secretsMatch[1]!);
      const deployed = state.workers.get(name);
      if (!deployed) return cfJson(null, 404, [{ code: 10007, message: "Script not found" }]);
      return cfJson([...deployed.secrets.keys()].map((k) => ({ name: k, type: "secret_text" })));
    }

    // Worker script upload (multipart/form-data)
    const scriptMatch = rest.match(/^\/workers\/scripts\/([^/]+)$/);
    if (method === "PUT" && scriptMatch) {
      const name = decodeURIComponent(scriptMatch[1]!);
      const form = await req.formData();
      const metaEntry = form.get("metadata");
      if (!metaEntry || typeof metaEntry === "string") {
        return cfJson(null, 400, [{ message: "Missing metadata part" }]);
      }
      const metadata = JSON.parse(await metaEntry.text()) as MockWorkerState["metadata"];
      const mainEntry = form.get(metadata.main_module);
      if (!mainEntry || typeof mainEntry === "string") {
        return cfJson(null, 400, [{ message: `Missing main_module ${metadata.main_module}` }]);
      }
      const scriptSource = await mainEntry.text();
      const prev = state.workers.get(name);
      const keepSecrets = metadata.keep_bindings?.includes("secret_text") ?? false;
      const secrets = new Map<string, string>(keepSecrets && prev ? prev.secrets : []);
      for (const b of metadata.bindings) {
        if (b.type === "secret_text" && b.text !== undefined) {
          secrets.set(b.name, b.text);
        }
      }
      state.workers.set(name, {
        scriptSource,
        metadata,
        secrets,
        subdomainEnabled: prev?.subdomainEnabled ?? false,
      });
      return cfJson({ id: name });
    }

    // Worker script subdomain enable
    const scriptSubMatch = rest.match(/^\/workers\/scripts\/([^/]+)\/subdomain$/);
    if (method === "POST" && scriptSubMatch) {
      const name = decodeURIComponent(scriptSubMatch[1]!);
      const deployed = state.workers.get(name);
      if (!deployed) return cfJson(null, 404, [{ message: "Script not found" }]);
      const body = (await req.json()) as { enabled?: boolean };
      deployed.subdomainEnabled = Boolean(body.enabled);
      return cfJson({ enabled: deployed.subdomainEnabled });
    }

    // Account workers.dev subdomain lookup
    if (method === "GET" && rest === "/workers/subdomain") {
      return cfJson({ subdomain: state.subdomain });
    }

    return cfJson(null, 404, [{ message: `Unhandled route ${method} ${path}` }]);
  }) as typeof fetch;

  return { state, fetch: mockFetch };
}

async function captureCli(
  argv: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origCwd = process.cwd();
  const savedEnv = new Map<string, string | undefined>();
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    if (options.env) {
      for (const [k, v] of Object.entries(options.env)) {
        savedEnv.set(k, process.env[k]);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    if (options.cwd) process.chdir(options.cwd);
    const code = await main(argv);
    return { code, stdout, stderr };
  } finally {
    if (options.cwd) process.chdir(origCwd);
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("cache deploy helpers", () => {
  test("inferWorkerNameFromUrl extracts worker name from workers.dev URLs only", () => {
    expect(inferWorkerNameFromUrl("https://my-cache.acme.workers.dev/")).toBe("my-cache");
    expect(inferWorkerNameFromUrl("https://agenthaul-turbo-cache.sub123.workers.dev")).toBe("agenthaul-turbo-cache");
    expect(inferWorkerNameFromUrl("https://cache.example.com")).toBeUndefined();
    expect(inferWorkerNameFromUrl("not-a-url")).toBeUndefined();
    expect(inferWorkerNameFromUrl(undefined)).toBeUndefined();
  });

  test("parseTeamsList splits comma-separated & repeated values, deduplicates, and validates", () => {
    expect(parseTeamsList("repo-a, repo-b , repo-a")).toEqual(["repo-a", "repo-b"]);
    expect(parseTeamsList(["alpha,beta", "beta", "gamma"])).toEqual(["alpha", "beta", "gamma"]);
    expect(parseTeamsList(undefined)).toEqual([]);
    expect(() => parseTeamsList("good,../bad")).toThrow(/Invalid team slug/);
  });

  test("loadBundledWorkerScript returns a standalone ES module with default fetch handler", () => {
    const source = loadBundledWorkerScript();
    expect(source).toContain("MAX_ARTIFACT_BYTES");
    expect(source).toContain("export default");
    expect(source).not.toContain("interface R2BucketLike");
  });

  test("writeTokenToEnvLocal writes 0600 file, appends without clobbering, and updates existing TURBO_TOKEN", () => {
    const dir = tempDir();
    const p1 = writeTokenToEnvLocal(dir, "tok-first");
    expect(p1).toBe(join(dir, ".env.local"));
    expect(readFileSync(p1, "utf8")).toBe("TURBO_TOKEN=tok-first\n");
    expect(statSync(p1).mode & 0o777).toBe(0o600);

    writeFileSync(p1, "OTHER_KEY=keep-me\n# comment\n");
    writeTokenToEnvLocal(dir, "tok-second");
    expect(readFileSync(p1, "utf8")).toBe("OTHER_KEY=keep-me\n# comment\nTURBO_TOKEN=tok-second\n");

    writeTokenToEnvLocal(dir, "tok-third");
    expect(readFileSync(p1, "utf8")).toBe("OTHER_KEY=keep-me\n# comment\nTURBO_TOKEN=tok-third\n");
  });
});

describe("deployCloudflareCache via Cloudflare REST API", () => {
  const API_TOKEN = "CANARY_CF_API_TOKEN_111";

  test("first deploy provisions bucket, lifecycle rule, generated token, Worker bindings, subdomain, and end-to-end probe", async () => {
    const mock = createMockCloudflare(API_TOKEN);
    const logs: string[] = [];

    const result = await deployCloudflareCache({
      workerName: "acme-cache",
      teams: "repo-a, repo-b",
      expireDays: 7,
      apiToken: API_TOKEN,
      fetch: mock.fetch,
      log: (m) => logs.push(m),
      probeRetryDelayMs: 0,
    });

    expect(result.ok).toBe(true);
    expect(result.method).toBe("api");
    expect(result.accountId).toBe("acct-123");
    expect(result.workerName).toBe("acme-cache");
    expect(result.bucketName).toBe("acme-cache");
    expect(result.bucketCreated).toBe(true);
    expect(result.expireDays).toBe(7);
    expect(result.teams).toEqual(["repo-a", "repo-b"]);
    expect(result.readOnly).toBe(false);
    expect(result.url).toBe("https://acme-cache.acme-sub.workers.dev");
    expect(result.tokenAction).toBe("generated");
    expect(result.generatedToken).toMatch(/^[0-9a-f]{64}$/);
    expect(result.probe?.ok).toBe(true);
    expect(result.probe?.team).toBe("repo-a");
    expect(result.probe?.roundtrip?.ok).toBe(true);
    expect(result.probe?.roundtrip?.deleted).toBe(true);

    // Bucket created with artifacts/ lifecycle rule (7 * 86400s) and probe artifact cleaned up.
    const bucket = mock.state.buckets.get("acme-cache")!;
    expect(bucket.r2.store.size).toBe(0);
    expect(bucket.lifecycle).toEqual([
      {
        id: "expire-turbo-cache",
        enabled: true,
        conditions: { prefix: "artifacts/" },
        deleteObjectsTransition: { condition: { type: "Age", maxAge: 7 * 86_400 } },
      },
    ]);

    // Worker uploaded with R2 binding, ALLOWED_TEAMS, secret_text TURBO_TOKEN, and keep_bindings.
    const deployed = mock.state.workers.get("acme-cache")!;
    expect(deployed.subdomainEnabled).toBe(true);
    expect(deployed.metadata.main_module).toBe("index.mjs");
    expect(deployed.metadata.keep_bindings).toEqual(["secret_text"]);
    expect(deployed.metadata.bindings).toEqual([
      { type: "r2_bucket", name: "CACHE_BUCKET", bucket_name: "acme-cache" },
      { type: "plain_text", name: "ALLOWED_TEAMS", text: "repo-a,repo-b" },
      { type: "secret_text", name: "TURBO_TOKEN", text: result.generatedToken! },
    ]);

    // Secrets never appear in logs.
    const joinedLogs = logs.join("\n");
    expect(joinedLogs).not.toContain(API_TOKEN);
    expect(joinedLogs).not.toContain(result.generatedToken!);
  });

  test("idempotent re-deploy preserves unrelated lifecycle rules, updates explicit token without leaking, or preserves existing secret", async () => {
    const mock = createMockCloudflare(API_TOKEN);
    const logs: string[] = [];

    // Seed existing bucket with an unrelated lifecycle rule and an existing Worker secret.
    mock.state.buckets.set("shared-r2", {
      r2: createMemoryR2(),
      lifecycle: [
        { id: "user-custom-rule", enabled: true, conditions: { prefix: "logs/" } },
        {
          id: "expire-turbo-cache",
          enabled: true,
          conditions: { prefix: "artifacts/" },
          deleteObjectsTransition: { condition: { type: "Age", maxAge: 30 * 86_400 } },
        },
      ],
    });

    // 1. Re-deploy with explicit token -> updates secret & lifecycle rule while preserving unrelated rule.
    const EXPLICIT_TOKEN = "CANARY_EXPLICIT_TURBO_TOKEN_222";
    const r1 = await deployCloudflareCache({
      workerName: "shared-cache",
      bucketName: "shared-r2",
      teams: ["team-x"],
      token: EXPLICIT_TOKEN,
      apiToken: API_TOKEN,
      fetch: mock.fetch,
      log: (m) => logs.push(m),
      probeRetryDelayMs: 0,
    });

    expect(r1.ok).toBe(true);
    expect(r1.bucketCreated).toBe(false);
    expect(r1.tokenAction).toBe("updated");
    expect(r1.generatedToken).toBeUndefined();
    expect(r1.probe?.roundtrip?.ok).toBe(true);
    expect(JSON.stringify(r1)).not.toContain(EXPLICIT_TOKEN);
    expect(logs.join("\n")).not.toContain(EXPLICIT_TOKEN);

    const rules = mock.state.buckets.get("shared-r2")!.lifecycle;
    expect(rules.length).toBe(2);
    expect(rules[0]).toEqual({ id: "user-custom-rule", enabled: true, conditions: { prefix: "logs/" } });
    expect(rules[1]).toEqual({
      id: "expire-turbo-cache",
      enabled: true,
      conditions: { prefix: "artifacts/" },
      deleteObjectsTransition: { condition: { type: "Age", maxAge: 14 * 86_400 } },
    });

    // 2. Re-deploy without local token -> preserves existing TURBO_TOKEN secret on Worker and runs /health check.
    const r2 = await deployCloudflareCache({
      workerName: "shared-cache",
      bucketName: "shared-r2",
      teams: ["team-x", "team-y"],
      apiToken: API_TOKEN,
      fetch: mock.fetch,
      log: (m) => logs.push(m),
      probeRetryDelayMs: 0,
    });

    expect(r2.ok).toBe(true);
    expect(r2.tokenAction).toBe("preserved");
    expect(r2.generatedToken).toBeUndefined();
    expect(r2.healthOk).toBe(true);
    expect(r2.probe).toBeUndefined();
    expect(mock.state.workers.get("shared-cache")!.secrets.get("TURBO_TOKEN")).toBe(EXPLICIT_TOKEN);
    expect(
      mock.state.workers
        .get("shared-cache")!
        .metadata.bindings.find((b) => b.name === "ALLOWED_TEAMS")?.text,
    ).toBe("team-x,team-y");
  });

  test("read-only deploy sets READ_ONLY=true and runs status-only probe without failing on 403 PUT", async () => {
    const mock = createMockCloudflare(API_TOKEN);
    const result = await deployCloudflareCache({
      workerName: "ro-cache",
      bucketName: "ro-r2",
      teams: "public-prs",
      token: "ro-token-secret",
      readOnly: true,
      apiToken: API_TOKEN,
      fetch: mock.fetch,
      log: () => undefined,
      probeRetryDelayMs: 0,
    });

    expect(result.ok).toBe(true);
    expect(result.readOnly).toBe(true);
    expect(result.probe?.ok).toBe(true);
    expect(result.probe?.status).toBe("enabled");
    expect(result.probe?.roundtrip).toBeUndefined();

    const deployed = mock.state.workers.get("ro-cache")!;
    expect(deployed.metadata.bindings).toContainEqual({
      type: "plain_text",
      name: "READ_ONLY",
      text: "true",
    });
  });

  test("errors clearly on multiple Cloudflare accounts without accountId and redacts secrets on API failures", async () => {
    const multi = createMockCloudflare(API_TOKEN, {
      accounts: [
        { id: "acct-1", name: "Personal" },
        { id: "acct-2", name: "Work" },
      ],
    });
    await expect(
      deployCloudflareCache({
        apiToken: API_TOKEN,
        fetch: multi.fetch,
        log: () => undefined,
      }),
    ).rejects.toThrow(/Multiple Cloudflare accounts found.*acct-1.*acct-2/);

    // Auth failure must never leak the API token.
    await expect(
      deployCloudflareCache({
        apiToken: "WRONG_CANARY_TOKEN_999",
        fetch: multi.fetch,
        log: () => undefined,
      }),
    ).rejects.toThrow(/Failed to list Cloudflare accounts/);
    try {
      await deployCloudflareCache({
        apiToken: "WRONG_CANARY_TOKEN_999",
        fetch: multi.fetch,
        log: () => undefined,
      });
    } catch (error) {
      expect(String(error)).not.toContain("WRONG_CANARY_TOKEN_999");
    }
  });
});

describe("deployCloudflareCache via Wrangler fallback", () => {
  test("creates temp wrangler.toml, provisions idempotently, passes secret via stdin, probes, and cleans up temp dir", async () => {
    const { bucket, store } = createMemoryR2();
    const deployedSecrets = new Map<string, string>();
    const invocations: Array<{ args: readonly string[]; hasInput: boolean }> = [];
    let observedTempDir = "";
    let observedToml = "";
    let lifecycleAddCalls = 0;

    const runWrangler: WranglerRunner = (args, options) => {
      invocations.push({ args: [...args], hasInput: options?.input !== undefined });
      if (options?.cwd && !observedTempDir) {
        observedTempDir = options.cwd;
        observedToml = readFileSync(join(options.cwd, "wrangler.toml"), "utf8");
        expect(existsSync(join(options.cwd, "index.mjs"))).toBe(true);
      }
      if (args[0] === "r2" && args[1] === "bucket" && args[2] === "create") {
        return { code: 1, stdout: Buffer.from(""), stderr: "Bucket already exists (code: 10004)" };
      }
      if (args[0] === "r2" && args[1] === "bucket" && args[2] === "lifecycle" && args[3] === "add") {
        lifecycleAddCalls++;
        if (lifecycleAddCalls === 1) {
          return { code: 1, stdout: Buffer.from(""), stderr: "Rule with id expire-turbo-cache already exists" };
        }
        return { code: 0, stdout: Buffer.from("Added lifecycle rule"), stderr: "" };
      }
      if (args[0] === "r2" && args[1] === "bucket" && args[2] === "lifecycle" && args[3] === "remove") {
        return { code: 0, stdout: Buffer.from("Removed lifecycle rule"), stderr: "" };
      }
      if (args[0] === "deploy") {
        return {
          code: 0,
          stdout: Buffer.from("Uploaded wrangler-cache\n  https://wrangler-cache.dev-sub.workers.dev\n"),
          stderr: "",
        };
      }
      if (args[0] === "secret" && args[1] === "list") {
        return { code: 0, stdout: Buffer.from("[]"), stderr: "" };
      }
      if (args[0] === "secret" && args[1] === "put" && args[2] === "TURBO_TOKEN") {
        deployedSecrets.set("TURBO_TOKEN", options?.input ?? "");
        return { code: 0, stdout: Buffer.from("Success"), stderr: "" };
      }
      return { code: 1, stdout: Buffer.from(""), stderr: `Unexpected wrangler args: ${args.join(" ")}` };
    };

    const workerFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input.toString(), init);
      const token = deployedSecrets.get("TURBO_TOKEN");
      return worker.fetch(req, {
        CACHE_BUCKET: bucket,
        ALLOWED_TEAMS: "team-a,team-b",
        ...(token !== undefined ? { TURBO_TOKEN: token } : {}),
      });
    }) as typeof fetch;

    const result = await deployCloudflareCache({
      workerName: "wrangler-cache",
      bucketName: "wrangler-r2",
      teams: ["team-a", "team-b"],
      expireDays: 21,
      runWrangler,
      fetch: workerFetch,
      log: () => undefined,
      probeRetryDelayMs: 0,
    });

    expect(result.ok).toBe(true);
    expect(result.method).toBe("wrangler");
    expect(result.url).toBe("https://wrangler-cache.dev-sub.workers.dev");
    expect(result.bucketCreated).toBe(false);
    expect(result.tokenAction).toBe("generated");
    expect(result.generatedToken).toMatch(/^[0-9a-f]{64}$/);
    expect(result.probe?.ok).toBe(true);
    expect(result.probe?.roundtrip?.ok).toBe(true);
    expect(store.size).toBe(0);

    // Generated wrangler.toml had exact bindings & vars, and temp dir was cleaned up in finally.
    expect(observedToml).toContain('name = "wrangler-cache"');
    expect(observedToml).toContain('main = "index.mjs"');
    expect(observedToml).toContain('bucket_name = "wrangler-r2"');
    expect(observedToml).toContain('ALLOWED_TEAMS = "team-a,team-b"');
    expect(existsSync(observedTempDir)).toBe(false);

    // Lifecycle add collided -> remove -> add succeeded.
    expect(lifecycleAddCalls).toBe(2);
    expect(invocations.some((i) => i.args[3] === "remove")).toBe(true);

    // Secret was delivered via stdin, never as a CLI argument.
    const putCall = invocations.find((i) => i.args[0] === "secret" && i.args[1] === "put")!;
    expect(putCall.hasInput).toBe(true);
    expect(putCall.args.join(" ")).not.toContain(result.generatedToken!);
  });
});

describe("CLI `agenthaul cache deploy`", () => {
  test("reads defaults from agenthaul.config.mjs and .env.local, writes generated token with --write-env without printing it, and probes end-to-end", async () => {
    const API_TOKEN = "CANARY_CLI_CF_TOKEN_333";
    const mock = createMockCloudflare(API_TOKEN);

    // Serve both the Cloudflare REST API and the deployed Worker over a local HTTP server.
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.startsWith("/client/v4/")) {
          return mock.fetch(req);
        }
        // Forward worker requests directly to the deployed Worker in mock state.
        const deployed = mock.state.workers.get("cfg-cache");
        if (!deployed) return new Response("Not found", { status: 404 });
        const bucketName = deployed.metadata.bindings.find((b) => b.name === "CACHE_BUCKET")?.bucket_name;
        const bucketEntry = bucketName ? mock.state.buckets.get(bucketName) : undefined;
        if (!bucketEntry) return new Response("Missing bucket", { status: 500 });
        const allowedTeams = deployed.metadata.bindings.find((b) => b.name === "ALLOWED_TEAMS")?.text;
        const readOnly = deployed.metadata.bindings.find((b) => b.name === "READ_ONLY")?.text;
        const turboToken = deployed.secrets.get("TURBO_TOKEN");
        return worker.fetch(req, {
          CACHE_BUCKET: bucketEntry.r2.bucket,
          ...(turboToken !== undefined ? { TURBO_TOKEN: turboToken } : {}),
          ...(allowedTeams !== undefined ? { ALLOWED_TEAMS: allowedTeams } : {}),
          ...(readOnly !== undefined ? { READ_ONLY: readOnly } : {}),
        });
      },
    });

    try {
      // Make GET /workers/subdomain return 404 so fallback cache.url (pointing to our local server) is probed!
      const origFetch = mock.fetch;
      const patchedServer = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/client/v4/accounts/acct-123/workers/subdomain") {
            return new Response(JSON.stringify({ success: false, result: null, errors: [{ message: "no subdomain" }] }), {
              status: 404,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.pathname.startsWith("/client/v4/")) {
            return origFetch(req);
          }
          return fetch(`${server.url.origin}${url.pathname}${url.search}`, {
            method: req.method,
            headers: req.headers,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          });
        },
      });

      try {
        const repo = gitRepo(
          {
            "agenthaul.config.mjs": `export default {
  cache: {
    url: ${JSON.stringify(patchedServer.url.origin)},
    team: "acme-team",
  },
};
`,
          },
          {
            ".env.local": `CLOUDFLARE_API_TOKEN=${API_TOKEN}\n`,
          },
        );

        // 1. First deploy with --write-env and --json: generates token, writes to .env.local, NEVER prints token!
        const r1 = await captureCli(
          ["cache", "deploy", "--name", "cfg-cache", "--write-env", "--json"],
          {
            cwd: repo,
            env: {
              CLOUDFLARE_API_URL: `${patchedServer.url.origin}/client/v4`,
              TURBO_TOKEN: undefined,
            },
          },
        );
        expect(r1.code).toBe(0);
        const envText = readFileSync(join(repo, ".env.local"), "utf8");
        const generated = envText.match(/^TURBO_TOKEN=([0-9a-f]{64})$/m)?.[1];
        expect(generated).toBeTruthy();

        expect(r1.stdout).not.toContain(generated!);
        expect(r1.stderr).not.toContain(generated!);
        expect(r1.stdout).not.toContain(API_TOKEN);
        expect(r1.stderr).not.toContain(API_TOKEN);

        const parsed = JSON.parse(r1.stdout) as {
          ok: boolean;
          workerName: string;
          bucketName: string;
          teams: string[];
          tokenAction: string;
          tokenFile?: string;
          generatedToken?: string;
          probe?: { ok: boolean; roundtrip?: { ok: boolean; deleted?: boolean } };
        };
        expect(parsed.ok).toBe(true);
        expect(parsed.workerName).toBe("cfg-cache");
        expect(parsed.bucketName).toBe("cfg-cache");
        expect(parsed.teams).toEqual(["acme-team"]);
        expect(parsed.tokenAction).toBe("generated");
        expect(parsed.tokenFile).toBe(join(repo, ".env.local"));
        expect(parsed.generatedToken).toBeUndefined();
        expect(parsed.probe?.ok).toBe(true);
        expect(parsed.probe?.roundtrip?.ok).toBe(true);
        expect(parsed.probe?.roundtrip?.deleted).toBe(true);

        // 2. Subsequent `agenthaul cache status --probe` works immediately using auto-defaulted TURBO_TOKEN from .env.local!
        const statusRes = await captureCli(["cache", "status", "--probe"], {
          cwd: repo,
          env: { TURBO_TOKEN: undefined },
        });
        expect(statusRes.code).toBe(0);
        expect(statusRes.stdout).toContain("roundtrip  ok");
        expect(statusRes.stdout).not.toContain(generated!);
        expect(statusRes.stderr).not.toContain(generated!);

        // 3. Re-deploy reads TURBO_TOKEN from .env.local -> tokenAction: "updated", never printed.
        const r2 = await captureCli(["cache", "deploy", "--name", "cfg-cache", "--expire-days", "30"], {
          cwd: repo,
          env: {
            CLOUDFLARE_API_URL: `${patchedServer.url.origin}/client/v4`,
            TURBO_TOKEN: undefined,
          },
        });
        expect(r2.code).toBe(0);
        expect(r2.stdout).toContain("token      updated");
        expect(r2.stdout).toContain("expire artifacts/ after 30d");
        expect(r2.stdout).toContain("probe      ok");
        expect(r2.stdout).not.toContain(generated!);
        expect(r2.stderr).not.toContain(generated!);
      } finally {
        patchedServer.stop(true);
      }
    } finally {
      server.stop(true);
    }
  });
});
