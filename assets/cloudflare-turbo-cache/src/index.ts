/**
 * Zero-dependency Turborepo Remote Cache (v8 API) on Cloudflare Workers + R2.
 *
 * Endpoints:
 *   GET    /health                  - unauthenticated liveness check
 *   GET    /v8/artifacts/status     - cache status check (Bearer auth)
 *   POST   /v8/artifacts/events     - Turborepo analytics events (Bearer auth)
 *   POST   /v8/artifacts            - batch artifact existence check (Bearer auth)
 *   HEAD   /v8/artifacts/:hash      - artifact metadata / existence check (Bearer auth)
 *   GET    /v8/artifacts/:hash      - stream artifact from R2 (Bearer auth)
 *   PUT    /v8/artifacts/:hash      - stream artifact to R2 (Bearer auth, <= 100 MiB)
 *   DELETE /v8/artifacts/:hash      - delete artifact from R2 (Bearer auth)
 */

export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024; // 100 MiB

const MAX_BATCH_HASHES = 1000;
const HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TEAM_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface R2ObjectLike {
  readonly size: number;
  readonly httpEtag?: string;
  readonly customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
}

export interface R2PutOptionsLike {
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

export interface Env {
  CACHE_BUCKET: R2BucketLike;
  TURBO_TOKEN?: string;
  ALLOWED_TEAMS?: string;
  READ_ONLY?: string;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Artifact exceeds maximum size of ${MAX_ARTIFACT_BYTES} bytes (100 MiB)`);
    this.name = "PayloadTooLargeError";
  }
}

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function isReadOnly(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

function parseAllowedTeams(raw: string | undefined): Set<string> | undefined {
  if (!raw) return undefined;
  const teams = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return teams.length > 0 ? new Set(teams) : undefined;
}

/** Constant-time string comparison via SHA-256 digests (also hides length differences). */
async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function authenticate(request: Request, env: Env): Promise<Response | undefined> {
  const expected = env.TURBO_TOKEN?.trim();
  if (!expected) {
    return json({ error: "Server misconfigured: TURBO_TOKEN secret is not set" }, 500);
  }
  const auth = request.headers.get("authorization");
  const match = auth?.match(/^Bearer\s+(.+)$/i);
  const provided = match?.[1]?.trim();
  if (!provided || !(await timingSafeEqual(provided, expected))) {
    return json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
  }
  return undefined;
}

function resolveTeam(url: URL, env: Env): { team: string } | { response: Response } {
  const raw = (url.searchParams.get("teamId") ?? url.searchParams.get("slug") ?? "default").trim();
  if (!TEAM_RE.test(raw)) {
    return { response: json({ error: "Invalid teamId/slug" }, 400) };
  }
  const allowed = parseAllowedTeams(env.ALLOWED_TEAMS);
  if (allowed && !allowed.has(raw)) {
    return { response: json({ error: "Forbidden team" }, 403) };
  }
  return { team: raw };
}

function objectKey(team: string, hash: string): string {
  return `artifacts/${team}/${hash}`;
}

function artifactHeaders(obj: R2ObjectLike): Headers {
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "content-length": String(obj.size),
  });
  if (obj.httpEtag) headers.set("etag", obj.httpEtag);
  const duration = obj.customMetadata?.duration;
  if (duration) headers.set("x-artifact-duration", duration);
  const tag = obj.customMetadata?.tag;
  if (tag) headers.set("x-artifact-tag", tag);
  return headers;
}

function parseDurationMs(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function limitStreamBytes(stream: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          controller.error(new PayloadTooLargeError());
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

async function handleBatchQuery(request: Request, env: Env, team: string): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("hashes" in parsed) ||
    !Array.isArray((parsed as { hashes: unknown }).hashes)
  ) {
    return json({ error: "Body must contain a `hashes` array" }, 400);
  }
  const rawHashes = (parsed as { hashes: unknown[] }).hashes;
  if (rawHashes.length > MAX_BATCH_HASHES) {
    return json({ error: `Too many hashes (max ${MAX_BATCH_HASHES})` }, 400);
  }

  const uniqueHashes: string[] = [];
  const seen = new Set<string>();
  for (const item of rawHashes) {
    if (typeof item !== "string" || !HASH_RE.test(item)) {
      return json({ error: "All hashes must be valid artifact identifiers" }, 400);
    }
    if (!seen.has(item)) {
      seen.add(item);
      uniqueHashes.push(item);
    }
  }

  const entries = await Promise.all(
    uniqueHashes.map(async (hash) => {
      const obj = await env.CACHE_BUCKET.head(objectKey(team, hash));
      if (!obj) return [hash, null] as const;
      const tag = obj.customMetadata?.tag;
      return [
        hash,
        {
          size: obj.size,
          taskDurationMs: parseDurationMs(obj.customMetadata?.duration),
          ...(tag ? { tag } : {}),
        },
      ] as const;
    }),
  );

  return json(Object.fromEntries(entries), 200);
}

async function handlePutArtifact(request: Request, env: Env, team: string, hash: string): Promise<Response> {
  if (isReadOnly(env.READ_ONLY)) {
    return json({ error: "Cache is read-only" }, 403);
  }

  const contentLengthRaw = request.headers.get("content-length");
  let hasContentLength = false;
  if (contentLengthRaw !== null) {
    if (!/^\d+$/.test(contentLengthRaw.trim())) {
      return json({ error: "Invalid Content-Length header" }, 400);
    }
    const contentLength = Number(contentLengthRaw.trim());
    if (!Number.isSafeInteger(contentLength) || contentLength > MAX_ARTIFACT_BYTES) {
      return json({ error: "Artifact exceeds maximum size of 100 MiB" }, 413);
    }
    hasContentLength = true;
  }

  const customMetadata: Record<string, string> = {};
  const duration = request.headers.get("x-artifact-duration")?.trim();
  if (duration) customMetadata.duration = duration;
  const tag = request.headers.get("x-artifact-tag")?.trim();
  if (tag) customMetadata.tag = tag;

  const key = objectKey(team, hash);
  const putOptions: R2PutOptionsLike = {
    httpMetadata: { contentType: "application/octet-stream" },
    ...(Object.keys(customMetadata).length > 0 ? { customMetadata } : {}),
  };

  try {
    // Stream directly to R2 without buffering in Worker memory.
    const body =
      request.body === null
        ? new Uint8Array(0)
        : hasContentLength
          ? request.body
          : limitStreamBytes(request.body, MAX_ARTIFACT_BYTES);
    await env.CACHE_BUCKET.put(key, body, putOptions);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return json({ error: "Artifact exceeds maximum size of 100 MiB" }, 413);
    }
    throw error;
  }

  return json({ urls: [`/v8/artifacts/${hash}`] }, 200);
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (pathname === "/health") {
      if (method !== "GET" && method !== "HEAD") return json({ error: "Method not allowed" }, 405);
      return method === "HEAD" ? new Response(null, { status: 200 }) : json({ ok: true }, 200);
    }

    if (!pathname.startsWith("/v8/artifacts")) {
      return json({ error: "Not found" }, 404);
    }

    const authFailure = await authenticate(request, env);
    if (authFailure) return authFailure;

    const teamResult = resolveTeam(url, env);
    if ("response" in teamResult) return teamResult.response;
    const { team } = teamResult;

    if (pathname === "/v8/artifacts/status") {
      if (method !== "GET") return json({ error: "Method not allowed" }, 405);
      return json({ status: "enabled" }, 200);
    }

    if (pathname === "/v8/artifacts/events") {
      if (method !== "POST") return json({ error: "Method not allowed" }, 405);
      return json({}, 200);
    }

    if (pathname === "/v8/artifacts") {
      if (method !== "POST") return json({ error: "Method not allowed" }, 405);
      return handleBatchQuery(request, env, team);
    }

    if (pathname.startsWith("/v8/artifacts/")) {
      const rawHash = pathname.slice("/v8/artifacts/".length);
      let hash: string;
      try {
        hash = decodeURIComponent(rawHash);
      } catch {
        return json({ error: "Invalid artifact hash" }, 400);
      }
      if (!HASH_RE.test(hash)) {
        return json({ error: "Invalid artifact hash" }, 400);
      }

      const key = objectKey(team, hash);
      switch (method) {
        case "HEAD": {
          const obj = await env.CACHE_BUCKET.head(key);
          if (!obj) return new Response(null, { status: 404 });
          return new Response(null, { status: 200, headers: artifactHeaders(obj) });
        }
        case "GET": {
          const obj = await env.CACHE_BUCKET.get(key);
          if (!obj) return json({ error: "Artifact not found" }, 404);
          return new Response(obj.body, { status: 200, headers: artifactHeaders(obj) });
        }
        case "PUT":
          return handlePutArtifact(request, env, team, hash);
        case "DELETE": {
          if (isReadOnly(env.READ_ONLY)) {
            return json({ error: "Cache is read-only" }, 403);
          }
          await env.CACHE_BUCKET.delete(key);
          return new Response(null, { status: 204 });
        }
        default:
          return json({ error: "Method not allowed" }, 405);
      }
    }

    return json({ error: "Not found" }, 404);
  },
};

export default worker;
