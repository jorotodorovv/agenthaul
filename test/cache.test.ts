import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import worker, {
  MAX_ARTIFACT_BYTES,
  type Env as WorkerEnv,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
  type R2PutOptionsLike,
} from "../assets/cloudflare-turbo-cache/src/index.js";
import { main } from "../src/cli.js";
import { makeCtx, validateConfig, type CheckConfig } from "../src/config.js";
import {
  normalizeCacheUrl,
  probeCache,
  resolveCacheConfig,
  resolveCacheEnv,
  scaffoldCloudflareCache,
  type TurboCacheConfig,
} from "../src/core/cache.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { gitRepo, localProvider, tempDir } from "./helpers.js";

interface StoredObject {
  bytes: Uint8Array;
  httpEtag: string;
  customMetadata?: Record<string, string>;
}

/** In-memory R2Bucket mock that consumes streams incrementally (never assuming buffered inputs). */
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

function makeWorkerFetch(env: WorkerEnv): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input.toString(), init);
    return worker.fetch(req, env);
  }) as typeof fetch;
}

async function captureCli(argv: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origCwd = process.cwd();
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    if (cwd) process.chdir(cwd);
    const code = await main(argv);
    return { code, stdout, stderr };
  } finally {
    if (cwd) process.chdir(origCwd);
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("normalizeCacheUrl", () => {
  test("normalizes valid http/https URLs and strips trailing slashes", () => {
    expect(normalizeCacheUrl("https://cache.example.com/")).toBe("https://cache.example.com");
    expect(normalizeCacheUrl("https://cache.example.com///")).toBe("https://cache.example.com");
    expect(normalizeCacheUrl("  http://localhost:8787/prefix/  ")).toBe("http://localhost:8787/prefix");
    expect(normalizeCacheUrl("https://cache.example.com:8443")).toBe("https://cache.example.com:8443");
  });

  test("rejects invalid, non-http(s), or query/fragment URLs", () => {
    expect(() => normalizeCacheUrl("")).toThrow(/cannot be empty/);
    expect(() => normalizeCacheUrl("not-a-url")).toThrow(/Invalid Turbo cache URL/);
    expect(() => normalizeCacheUrl("ftp://cache.example.com")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => normalizeCacheUrl("file:///tmp/cache")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => normalizeCacheUrl("https://cache.example.com/?team=a")).toThrow(/query string or fragment/);
    expect(() => normalizeCacheUrl("https://cache.example.com/#frag")).toThrow(/query string or fragment/);
  });
});

describe("resolveCacheEnv", () => {
  test("returns {} when cache is undefined", () => {
    expect(resolveCacheEnv(undefined)).toEqual({});
  });

  test("skips injection with a clear stderr notice when token is missing and allowAnonymous is false", () => {
    const notices: string[] = [];
    const env = resolveCacheEnv(
      { url: "https://turbo.example.workers.dev/", team: "acme" },
      { log: (m) => notices.push(m) },
    );
    expect(env).toEqual({});
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("https://turbo.example.workers.dev");
    expect(notices[0]).toContain("no token");
  });

  test("injects TURBO_API and TURBO_TEAM without token when allowAnonymous is true", () => {
    const notices: string[] = [];
    const env = resolveCacheEnv(
      { url: "http://127.0.0.1:8787/", allowAnonymous: true },
      { log: (m) => notices.push(m) },
    );
    expect(notices).toEqual([]);
    expect(env).toEqual({
      TURBO_API: "http://127.0.0.1:8787",
      TURBO_TEAM: "default",
    });
  });

  test("injects all configured Turborepo env vars and never logs secrets", () => {
    const notices: string[] = [];
    const env = resolveCacheEnv(
      {
        url: "https://turbo.example.workers.dev///",
        team: "my-org",
        token: "CANARY_TURBO_TOKEN_XYZ",
        signatureKey: "CANARY_SIG_KEY_ABC",
        timeoutSeconds: 30,
        uploadTimeoutSeconds: 90,
      },
      { log: (m) => notices.push(m) },
    );
    expect(notices).toEqual([]);
    expect(env).toEqual({
      TURBO_API: "https://turbo.example.workers.dev",
      TURBO_TEAM: "my-org",
      TURBO_TOKEN: "CANARY_TURBO_TOKEN_XYZ",
      TURBO_REMOTE_CACHE_SIGNATURE_KEY: "CANARY_SIG_KEY_ABC",
      TURBO_REMOTE_CACHE_TIMEOUT: "30",
      TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT: "90",
    });
  });

  test("defaults omitted token and signatureKey from env lookup while preserving explicit properties", () => {
    const fakeEnv = (name: string) =>
      ({
        TURBO_TOKEN: "env-default-token",
        TURBO_REMOTE_CACHE_SIGNATURE_KEY: "env-default-sig",
      })[name];

    // Omitted keys pick up TURBO_TOKEN and TURBO_REMOTE_CACHE_SIGNATURE_KEY.
    const defaulted = resolveCacheEnv({ url: "https://turbo.example.workers.dev", team: "acme" }, { env: fakeEnv });
    expect(defaulted).toEqual({
      TURBO_API: "https://turbo.example.workers.dev",
      TURBO_TEAM: "acme",
      TURBO_TOKEN: "env-default-token",
      TURBO_REMOTE_CACHE_SIGNATURE_KEY: "env-default-sig",
    });

    // Explicit `token: undefined` (e.g. `token: fromEnv("CUSTOM_VAR")` when unset) does NOT fall back.
    const notices: string[] = [];
    const explicitUnset = resolveCacheEnv(
      { url: "https://turbo.example.workers.dev", token: undefined },
      { env: fakeEnv, log: (m) => notices.push(m) },
    );
    expect(explicitUnset).toEqual({});
    expect(notices.length).toBe(1);

    // resolveCacheConfig preserves explicit values verbatim.
    const resolved = resolveCacheConfig(
      { url: "https://turbo.example.workers.dev", token: "explicit-token" },
      fakeEnv,
    );
    expect(resolved.token).toBe("explicit-token");
    expect(resolved.signatureKey).toBe("env-default-sig");
  });
});

describe("config validation for cache", () => {
  test("accepts valid cache configs and rejects malformed ones", () => {
    expect(() =>
      validateConfig(
        {
          cache: {
            url: "https://turbo.example.workers.dev/",
            team: "acme",
            token: "tok",
            timeoutSeconds: 15,
            uploadTimeoutSeconds: 60,
          },
        },
        "test.ts",
      ),
    ).not.toThrow();

    expect(() => validateConfig({ cache: { url: "ftp://bad.example.com" } }, "test.ts")).toThrow(/Invalid test\.ts: cache\.url/);
    expect(() => validateConfig({ cache: { url: "https://ok.example.com", timeoutSeconds: 0 } }, "test.ts")).toThrow(
      /Invalid test\.ts: cache\.timeoutSeconds/,
    );
  });
});

describe("presets cache env injection", () => {
  test("runCheck injects cache env and allows explicit env/forwardEnv to override it", async () => {
    const root = gitRepo({ "a.txt": "1" }, { ".env.local": "TURBO_TOKEN=forwarded-token\n" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    const outFile = join(home, "check-env.txt");
    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: {
        inspect: `printf '%s|%s|%s|%s\n' "$TURBO_API" "$TURBO_TEAM" "$TURBO_TOKEN" "$TURBO_REMOTE_CACHE_TIMEOUT" > ${outFile}`,
      },
      env: { TURBO_TEAM: "override-team" },
      forwardEnv: ["TURBO_TOKEN"],
    };
    const cache: TurboCacheConfig = {
      url: "https://turbo.example.workers.dev/",
      team: "base-team",
      token: "base-token",
      timeoutSeconds: 45,
    };

    const res = await runCheck(config, makeCtx(root), [], { logsDir, cache });
    expect(res.ok).toBe(true);
    expect(readFileSync(outFile, "utf8").trim()).toBe(
      "https://turbo.example.workers.dev|override-team|forwarded-token|45",
    );
  });

  test("runCheck skips cache env cleanly when token is missing (fork checkout)", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    const outFile = join(home, "fork-env.txt");
    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: {
        inspect: `printf '%s|%s\n' "\${TURBO_API:-unset}" "\${TURBO_TOKEN:-unset}" > ${outFile}`,
      },
    };
    const res = await runCheck(config, makeCtx(root), [], {
      logsDir,
      cache: { url: "https://turbo.example.workers.dev" },
    });
    expect(res.ok).toBe(true);
    expect(readFileSync(outFile, "utf8").trim()).toBe("unset|unset");
  });

  test("runRemote injects cache env and allows explicit env to override", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);
    const outFile = join(home, "run-env.txt");
    const code = await runRemote(
      { provider, persistent: { name: "local" }, queue: false },
      makeCtx(root),
      {
        command: `printf '%s|%s|%s\n' "$TURBO_API" "$TURBO_TEAM" "$TURBO_TOKEN" > ${outFile}`,
        env: { TURBO_TEAM: "custom-run-team" },
        cache: {
          url: "https://turbo.example.workers.dev/",
          team: "default",
          token: "run-token-123",
        },
      },
    );
    expect(code).toBe(0);
    expect(readFileSync(outFile, "utf8").trim()).toBe("https://turbo.example.workers.dev|custom-run-team|run-token-123");
  });

  test("runCheck automatically defaults omitted cache token and signatureKey from .env.local", async () => {
    const root = gitRepo(
      { "a.txt": "1" },
      { ".env.local": "TURBO_TOKEN=dotenv-token-42\nTURBO_REMOTE_CACHE_SIGNATURE_KEY=dotenv-sig-99\n" },
    );
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    const outFile = join(home, "auto-cache-env.txt");
    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: {
        inspect: `printf '%s|%s|%s|%s\n' "$TURBO_API" "$TURBO_TEAM" "$TURBO_TOKEN" "$TURBO_REMOTE_CACHE_SIGNATURE_KEY" > ${outFile}`,
      },
    };
    const res = await runCheck(config, makeCtx(root), [], {
      logsDir,
      cache: { url: "https://turbo.example.workers.dev/", team: "acme" },
    });
    expect(res.ok).toBe(true);
    expect(readFileSync(outFile, "utf8").trim()).toBe(
      "https://turbo.example.workers.dev|acme|dotenv-token-42|dotenv-sig-99",
    );
  });
});

describe("scaffoldCloudflareCache", () => {
  test("scaffolds all template files with custom workerName, bucketName, and team, and respects force", () => {
    const target = join(tempDir(), "turbo-cache");
    const r1 = scaffoldCloudflareCache(target, {
      workerName: "acme-cache-worker",
      bucketName: "acme-cache-r2",
      team: "acme-eng",
    });

    expect(r1.written.sort()).toEqual(["README.md", "package.json", "src/index.ts", "tsconfig.json", "wrangler.toml"]);
    expect(r1.skipped).toEqual([]);

    const wrangler = readFileSync(join(target, "wrangler.toml"), "utf8");
    expect(wrangler).toContain('name = "acme-cache-worker"');
    expect(wrangler).toContain('bucket_name = "acme-cache-r2"');
    expect(wrangler).toContain('ALLOWED_TEAMS = "acme-eng"');

    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("acme-cache-worker");

    const readme = readFileSync(join(target, "README.md"), "utf8");
    expect(readme).toContain("wrangler r2 bucket create acme-cache-r2");
    expect(readme).toContain("https://acme-cache-worker.<your-subdomain>.workers.dev");
    expect(readme).toContain('team: "acme-eng"');

    // Second run without force skips all existing files and preserves user edits.
    writeFileSync(join(target, "wrangler.toml"), "# custom edit\n");
    const r2 = scaffoldCloudflareCache(target, { workerName: "other-worker" });
    expect(r2.written).toEqual([]);
    expect(r2.skipped.length).toBe(5);
    expect(readFileSync(join(target, "wrangler.toml"), "utf8")).toBe("# custom edit\n");

    // With force: true, files are overwritten.
    const r3 = scaffoldCloudflareCache(target, { workerName: "other-worker", force: true });
    expect(r3.written.length).toBe(5);
    expect(readFileSync(join(target, "wrangler.toml"), "utf8")).toContain('name = "other-worker"');
  });

  test("rejects invalid Cloudflare names or team slugs", () => {
    const target = tempDir();
    expect(() => scaffoldCloudflareCache(target, { workerName: "Bad_Name!" })).toThrow(/Invalid worker name/);
    expect(() => scaffoldCloudflareCache(target, { bucketName: "-leading-hyphen" })).toThrow(/Invalid bucket name/);
    expect(() => scaffoldCloudflareCache(target, { team: "../escape" })).toThrow(/Invalid team slug/);
  });
});

describe("Cloudflare Worker + R2 Turborepo Remote Cache", () => {
  const TOKEN = "super-secret-turbo-token-9f8e7d6c";

  test("serves /health without auth and enforces constant-time Bearer auth on /v8/artifacts*", async () => {
    const { bucket } = createMemoryR2();
    const env: WorkerEnv = { CACHE_BUCKET: bucket, TURBO_TOKEN: TOKEN };

    const health = await worker.fetch(new Request("https://cache.test/health"), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const noAuth = await worker.fetch(new Request("https://cache.test/v8/artifacts/status"), env);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toBe("Bearer");

    const badAuth = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/status", { headers: { authorization: "Bearer wrong-token" } }),
      env,
    );
    expect(badAuth.status).toBe(401);

    const misconfigured = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/status", { headers: { authorization: `Bearer ${TOKEN}` } }),
      { CACHE_BUCKET: bucket },
    );
    expect(misconfigured.status).toBe(500);

    const ok = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/status?teamId=acme", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: "enabled" });

    const events = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/events?teamId=acme", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify([{ sessionId: "s1", source: "LOCAL", event: "HIT", hash: "abc123", duration: 12 }]),
      }),
      env,
    );
    expect(events.status).toBe(200);
  });

  test("handles PUT/HEAD/GET/DELETE with metadata preservation, team isolation, and batch queries", async () => {
    const { bucket, store } = createMemoryR2();
    const env: WorkerEnv = { CACHE_BUCKET: bucket, TURBO_TOKEN: TOKEN };
    const auth = { authorization: `Bearer ${TOKEN}` };
    const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);

    // PUT artifact for team-a with x-artifact-duration and x-artifact-tag.
    const put = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/deadbeef01?teamId=team-a", {
        method: "PUT",
        headers: {
          ...auth,
          "content-type": "application/octet-stream",
          "content-length": String(payload.byteLength),
          "x-artifact-duration": "4321",
          "x-artifact-tag": "hmac-sig-tag-1",
        },
        body: payload,
      }),
      env,
    );
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ urls: ["/v8/artifacts/deadbeef01"] });
    expect(store.has("artifacts/team-a/deadbeef01")).toBe(true);

    // HEAD returns size and metadata headers.
    const head = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/deadbeef01?teamId=team-a", { method: "HEAD", headers: auth }),
      env,
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(head.headers.get("x-artifact-duration")).toBe("4321");
    expect(head.headers.get("x-artifact-tag")).toBe("hmac-sig-tag-1");

    // GET streams exact bytes and preserves headers.
    const get = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/deadbeef01?slug=team-a", { method: "GET", headers: auth }),
      env,
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("x-artifact-duration")).toBe("4321");
    expect(get.headers.get("x-artifact-tag")).toBe("hmac-sig-tag-1");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(payload);

    // Team isolation: team-b cannot see team-a's artifact.
    const crossTeam = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/deadbeef01?teamId=team-b", { method: "GET", headers: auth }),
      env,
    );
    expect(crossTeam.status).toBe(404);

    // Batch query POST /v8/artifacts.
    const batch = await worker.fetch(
      new Request("https://cache.test/v8/artifacts?teamId=team-a", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ hashes: ["deadbeef01", "missing02"] }),
      }),
      env,
    );
    expect(batch.status).toBe(200);
    expect(await batch.json()).toEqual({
      deadbeef01: { size: payload.byteLength, taskDurationMs: 4321, tag: "hmac-sig-tag-1" },
      missing02: null,
    });

    // Batch query for team-b returns null for team-a's hash.
    const batchB = await worker.fetch(
      new Request("https://cache.test/v8/artifacts?slug=team-b", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ hashes: ["deadbeef01"] }),
      }),
      env,
    );
    expect(batchB.status).toBe(200);
    expect(await batchB.json()).toEqual({ deadbeef01: null });

    // DELETE removes artifact.
    const del = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/deadbeef01?teamId=team-a", { method: "DELETE", headers: auth }),
      env,
    );
    expect(del.status).toBe(204);
    expect(store.has("artifacts/team-a/deadbeef01")).toBe(false);
  });

  test("enforces ALLOWED_TEAMS and READ_ONLY modes", async () => {
    const { bucket } = createMemoryR2();
    const auth = { authorization: `Bearer ${TOKEN}` };

    const restrictedEnv: WorkerEnv = {
      CACHE_BUCKET: bucket,
      TURBO_TOKEN: TOKEN,
      ALLOWED_TEAMS: "alpha, beta",
    };

    const allowedPut = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/hash1?teamId=beta", {
        method: "PUT",
        headers: { ...auth, "content-length": "2" },
        body: "ok",
      }),
      restrictedEnv,
    );
    expect(allowedPut.status).toBe(200);

    const forbidden = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/status?teamId=gamma", { headers: auth }),
      restrictedEnv,
    );
    expect(forbidden.status).toBe(403);

    const readOnlyEnv: WorkerEnv = {
      CACHE_BUCKET: bucket,
      TURBO_TOKEN: TOKEN,
      ALLOWED_TEAMS: "alpha, beta",
      READ_ONLY: "true",
    };

    const roGet = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/hash1?teamId=beta", { method: "GET", headers: auth }),
      readOnlyEnv,
    );
    expect(roGet.status).toBe(200);
    expect(await roGet.text()).toBe("ok");

    const roPut = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/hash2?teamId=beta", {
        method: "PUT",
        headers: { ...auth, "content-length": "2" },
        body: "no",
      }),
      readOnlyEnv,
    );
    expect(roPut.status).toBe(403);

    const roDel = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/hash1?teamId=beta", { method: "DELETE", headers: auth }),
      readOnlyEnv,
    );
    expect(roDel.status).toBe(403);
  });

  test("rejects payloads larger than 100 MiB via Content-Length and streaming guard", async () => {
    const { bucket } = createMemoryR2();
    const env: WorkerEnv = { CACHE_BUCKET: bucket, TURBO_TOKEN: TOKEN };
    const auth = { authorization: `Bearer ${TOKEN}` };

    // 1. Rejected immediately via Content-Length header.
    const tooBigHeader = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/toobig1?teamId=acme", {
        method: "PUT",
        headers: { ...auth, "content-length": String(MAX_ARTIFACT_BYTES + 1) },
        body: "x",
      }),
      env,
    );
    expect(tooBigHeader.status).toBe(413);

    // 2. Rejected while streaming when Content-Length is omitted (reuses one 1 MiB chunk 101 times).
    const oneMiB = new Uint8Array(1024 * 1024);
    let sentChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentChunks >= 101) {
          controller.close();
          return;
        }
        sentChunks++;
        controller.enqueue(oneMiB);
      },
    });
    const tooBigStream = await worker.fetch(
      new Request("https://cache.test/v8/artifacts/toobig2?teamId=acme", {
        method: "PUT",
        headers: auth,
        body: stream,
      }),
      env,
    );
    expect(tooBigStream.status).toBe(413);
  });

  test("probeCache({ roundtrip: true }) succeeds end-to-end against the Worker and cleans up the probe artifact", async () => {
    const { bucket, store } = createMemoryR2();
    const env: WorkerEnv = { CACHE_BUCKET: bucket, TURBO_TOKEN: TOKEN };
    const workerFetch = makeWorkerFetch(env);

    const res = await probeCache(
      { url: "https://cache.test/", team: "acme", token: TOKEN },
      { roundtrip: true, fetch: workerFetch },
    );

    expect(res.ok).toBe(true);
    expect(res.url).toBe("https://cache.test");
    expect(res.team).toBe("acme");
    expect(res.authenticated).toBe(true);
    expect(res.status).toBe("enabled");
    expect(res.httpStatus).toBe(200);
    expect(res.roundtrip?.ok).toBe(true);
    expect(res.roundtrip?.deleted).toBe(true);
    // Probe artifact was deleted from R2 after verification.
    expect(store.size).toBe(0);

    // Wrong token fails cleanly without leaking the token.
    const bad = await probeCache(
      { url: "https://cache.test", team: "acme", token: "CANARY_BAD_TOKEN_999" },
      { roundtrip: true, fetch: workerFetch },
    );
    expect(bad.ok).toBe(false);
    expect(bad.httpStatus).toBe(401);
    expect(JSON.stringify(bad)).not.toContain("CANARY_BAD_TOKEN_999");
  });
});

describe("CLI cache commands", () => {
  test("agenthaul cache init works without agenthaul.config.ts or a git repo", async () => {
    const emptyDir = tempDir();
    const targetRel = "my-cf-cache";
    const res = await captureCli(
      ["cache", "init", targetRel, "--name", "demo-cache", "--bucket", "demo-r2", "--team", "demo-team"],
      emptyDir,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(join(emptyDir, targetRel, "wrangler.toml"));
    expect(res.stderr).toContain("Scaffolded Cloudflare Workers + R2");
    expect(existsSync(join(emptyDir, targetRel, "src/index.ts"))).toBe(true);

    const wrangler = readFileSync(join(emptyDir, targetRel, "wrangler.toml"), "utf8");
    expect(wrangler).toContain('name = "demo-cache"');
    expect(wrangler).toContain('bucket_name = "demo-r2"');
    expect(wrangler).toContain('ALLOWED_TEAMS = "demo-team"');
  });

  test("agenthaul cache status [--probe] [--json] separates stdout/stderr and never prints secrets", async () => {
    const { bucket, store } = createMemoryR2();
    const CANARY_TOKEN = "CANARY_SECRET_TOKEN_777";
    const CANARY_SIG = "CANARY_SECRET_SIG_888";
    const env: WorkerEnv = { CACHE_BUCKET: bucket, TURBO_TOKEN: CANARY_TOKEN };

    const server = Bun.serve({
      port: 0,
      fetch: (req) => worker.fetch(req, env),
    });

    try {
      const repo = gitRepo({ "README.md": "hi" });
      const cfgPath = join(repo, "agenthaul.config.mjs");
      mkdirSync(repo, { recursive: true });
      writeFileSync(
        cfgPath,
        `export default {
  cache: {
    url: ${JSON.stringify(server.url.origin)},
    team: "ci-team",
    token: ${JSON.stringify(CANARY_TOKEN)},
    signatureKey: ${JSON.stringify(CANARY_SIG)},
  },
};
`,
      );

      // Human-readable status check.
      const statusRes = await captureCli(["--config", cfgPath, "cache", "status"]);
      expect(statusRes.code).toBe(0);
      expect(statusRes.stdout).toContain(server.url.origin);
      expect(statusRes.stdout).toContain("ci-team");
      expect(statusRes.stdout).toContain("enabled");
      expect(statusRes.stderr).toContain("Checking remote cache");
      expect(statusRes.stdout).not.toContain(CANARY_TOKEN);
      expect(statusRes.stderr).not.toContain(CANARY_TOKEN);
      expect(statusRes.stdout).not.toContain(CANARY_SIG);
      expect(statusRes.stderr).not.toContain(CANARY_SIG);

      // JSON probe with full roundtrip.
      const probeRes = await captureCli(["--config", cfgPath, "cache", "status", "--probe", "--json"]);
      expect(probeRes.code).toBe(0);
      expect(probeRes.stderr).toContain("Probing remote cache");
      expect(probeRes.stdout).not.toContain(CANARY_TOKEN);
      expect(probeRes.stderr).not.toContain(CANARY_TOKEN);
      expect(probeRes.stdout).not.toContain(CANARY_SIG);
      expect(probeRes.stderr).not.toContain(CANARY_SIG);

      const parsed = JSON.parse(probeRes.stdout) as {
        ok: boolean;
        url: string;
        team: string;
        authenticated: boolean;
        signed: boolean;
        envEnabled: boolean;
        roundtrip?: { ok: boolean; deleted?: boolean };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.url).toBe(server.url.origin);
      expect(parsed.team).toBe("ci-team");
      expect(parsed.authenticated).toBe(true);
      expect(parsed.signed).toBe(true);
      expect(parsed.envEnabled).toBe(true);
      expect(parsed.roundtrip?.ok).toBe(true);
      expect(parsed.roundtrip?.deleted).toBe(true);
      expect(store.size).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
