import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { errorMessage, tryParseJson } from "./json.js";
import { log } from "./log.js";

const DEFAULT_TEAM = "default";
export const DEFAULT_WORKER_NAME = "agenthaul-turbo-cache";
const DEFAULT_BUCKET_NAME = "agenthaul-turbo-cache";
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export const CLOUDFLARE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const TEAM_RE = /^[A-Za-z0-9._-]{1,64}$/;

const TEMPLATE_DIR = fileURLToPath(new URL("../../assets/cloudflare-turbo-cache/", import.meta.url));
const TEMPLATE_FILES = ["src/index.ts", "wrangler.toml", "package.json", "tsconfig.json", "README.md"] as const;

const StatusResponseSchema = z.object({
  status: z.string(),
});

export interface TurboCacheConfig {
  /** Base URL of the Turborepo Remote Cache server (e.g. `https://turbo-cache.you.workers.dev`). */
  url: string;
  /** Team slug/id passed as `TURBO_TEAM`. Defaults to `"default"`. */
  team?: string | undefined;
  /** Bearer token passed as `TURBO_TOKEN`. When omitted, defaults to `TURBO_TOKEN` from the environment or `.env.local`. */
  token?: string | undefined;
  /** Optional HMAC artifact signing key passed as `TURBO_REMOTE_CACHE_SIGNATURE_KEY`. When omitted, defaults to `TURBO_REMOTE_CACHE_SIGNATURE_KEY` from the environment or `.env.local`. */
  signatureKey?: string | undefined;
  /** Request timeout in seconds (`TURBO_REMOTE_CACHE_TIMEOUT`). */
  timeoutSeconds?: number | undefined;
  /** Upload timeout in seconds (`TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT`). */
  uploadTimeoutSeconds?: number | undefined;
  /** Allow injecting `TURBO_API`/`TURBO_TEAM` without a `token` (for trusted private networks). Default false. */
  allowAnonymous?: boolean | undefined;
}

export interface ResolveCacheEnvOptions {
  /** Suppress the stderr notice when `token` is unset and `allowAnonymous` is false. */
  silent?: boolean | undefined;
  /** Custom notice logger (defaults to `log` on stderr). */
  log?: ((message: string) => void) | undefined;
  /** Optional env lookup (e.g. `ctx.env`) used to default omitted `token` / `signatureKey` from `TURBO_TOKEN` / `TURBO_REMOTE_CACHE_SIGNATURE_KEY`. */
  env?: ((name: string) => string | undefined) | undefined;
}

export interface ProbeCacheOptions {
  /** Run a PUT -> HEAD -> GET -> best-effort DELETE verification on a synthetic probe hash. Default false. */
  roundtrip?: boolean;
  /** Per-request timeout in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Custom fetch implementation (for tests). Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
}

export interface CacheProbeRoundtrip {
  ok: boolean;
  hash: string;
  putMs?: number;
  headMs?: number;
  getMs?: number;
  deleted?: boolean;
  error?: string;
}

export interface CacheProbeResult {
  ok: boolean;
  url: string;
  team: string;
  authenticated: boolean;
  status?: string;
  httpStatus?: number;
  latencyMs: number;
  roundtrip?: CacheProbeRoundtrip;
  error?: string;
}

export interface ScaffoldCloudflareCacheOptions {
  /** Cloudflare Worker name in `wrangler.toml` and `package.json`. Default `"agenthaul-turbo-cache"`. */
  workerName?: string;
  /** Cloudflare R2 bucket name in `wrangler.toml`. Default `"agenthaul-turbo-cache"`. */
  bucketName?: string;
  /** Optional default `ALLOWED_TEAMS` / `TURBO_TEAM` slug. */
  team?: string;
  /** Overwrite existing files. Default false. */
  force?: boolean;
}

export interface ScaffoldResult {
  dir: string;
  written: string[];
  skipped: string[];
}

/** Validate a Turborepo Remote Cache base URL (`http://` or `https://`) and strip trailing slashes. */
export function normalizeCacheUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Invalid Turbo cache URL: URL cannot be empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new Error(`Invalid Turbo cache URL "${raw}": ${errorMessage(error)}`, { cause: error });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid Turbo cache URL "${raw}": protocol must be http:// or https://.`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid Turbo cache URL "${raw}": missing hostname.`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid Turbo cache URL "${raw}": base URL must not include a query string or fragment.`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function resolveTeam(team: string | undefined): string {
  const trimmed = team?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_TEAM;
}

/**
 * Fill in omitted `token` (`TURBO_TOKEN`) and `signatureKey` (`TURBO_REMOTE_CACHE_SIGNATURE_KEY`)
 * from an environment lookup (e.g. `ctx.env`). Explicit properties (including `token: fromEnv("...")`
 * or `token: ""`) are preserved verbatim without fallback.
 */
export function resolveCacheConfig(
  cache: TurboCacheConfig,
  env?: (name: string) => string | undefined,
): TurboCacheConfig {
  if (!env) return cache;
  const token = Object.hasOwn(cache, "token") ? cache.token : env("TURBO_TOKEN");
  const signatureKey = Object.hasOwn(cache, "signatureKey")
    ? cache.signatureKey
    : env("TURBO_REMOTE_CACHE_SIGNATURE_KEY");
  return {
    ...cache,
    ...(token !== undefined ? { token } : {}),
    ...(signatureKey !== undefined ? { signatureKey } : {}),
  };
}

/**
 * Resolve Turborepo remote cache environment variables from config.
 * When `token` is unset and `allowAnonymous` is false, logs a notice to stderr and returns `{}`
 * so forks and unauthenticated checkouts continue to work without failing. Never logs secrets.
 */
export function resolveCacheEnv(
  cache: TurboCacheConfig | undefined,
  options: ResolveCacheEnvOptions = {},
): Record<string, string> {
  if (!cache) return {};

  const resolved = resolveCacheConfig(cache, options.env);
  const url = normalizeCacheUrl(resolved.url);
  const token = resolved.token?.trim();
  if (!token && !resolved.allowAnonymous) {
    if (!options.silent) {
      const write = options.log ?? log;
      write(
        `Turbo remote cache (${url}) skipped: no token configured (set token or allowAnonymous: true to enable).`,
      );
    }
    return {};
  }

  const env: Record<string, string> = {
    TURBO_API: url,
    TURBO_TEAM: resolveTeam(resolved.team),
  };

  if (token) env.TURBO_TOKEN = token;

  const signatureKey = resolved.signatureKey?.trim();
  if (signatureKey) env.TURBO_REMOTE_CACHE_SIGNATURE_KEY = signatureKey;

  if (resolved.timeoutSeconds !== undefined) {
    env.TURBO_REMOTE_CACHE_TIMEOUT = String(resolved.timeoutSeconds);
  }
  if (resolved.uploadTimeoutSeconds !== undefined) {
    env.TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT = String(resolved.uploadTimeoutSeconds);
  }

  return env;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function authHeaders(token: string | undefined, extra?: Record<string, string>): Headers {
  const headers = new Headers({ "user-agent": "agenthaul", ...extra });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return headers;
}

/**
 * Probe a Turborepo Remote Cache endpoint (`GET /v8/artifacts/status`) and optionally run a
 * `PUT -> HEAD -> GET -> best-effort DELETE` roundtrip on a synthetic probe artifact.
 */
export async function probeCache(
  cache: TurboCacheConfig,
  options: ProbeCacheOptions = {},
): Promise<CacheProbeResult> {
  const url = normalizeCacheUrl(cache.url);
  const team = resolveTeam(cache.team);
  const token = cache.token?.trim();
  const authenticated = Boolean(token);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const teamQuery = `teamId=${encodeURIComponent(team)}`;

  const statusStart = Date.now();
  let statusRes: Response;
  try {
    statusRes = await fetchImpl(`${url}/v8/artifacts/status?${teamQuery}`, {
      method: "GET",
      headers: authHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      url,
      team,
      authenticated,
      latencyMs: Date.now() - statusStart,
      error: `Status request failed: ${errorMessage(error)}`,
    };
  }
  const latencyMs = Date.now() - statusStart;
  const statusText = await statusRes.text().catch(() => "");
  const parsedStatus = tryParseJson(statusText, StatusResponseSchema)?.status;

  if (!statusRes.ok) {
    return {
      ok: false,
      url,
      team,
      authenticated,
      httpStatus: statusRes.status,
      ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
      latencyMs,
      error: `Status check returned HTTP ${statusRes.status}`,
    };
  }

  if (parsedStatus !== undefined && parsedStatus !== "enabled") {
    return {
      ok: false,
      url,
      team,
      authenticated,
      httpStatus: statusRes.status,
      status: parsedStatus,
      latencyMs,
      error: `Remote cache status is "${parsedStatus}"`,
    };
  }

  if (!options.roundtrip) {
    return {
      ok: true,
      url,
      team,
      authenticated,
      httpStatus: statusRes.status,
      ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
      latencyMs,
    };
  }

  const hash = createHash("sha256")
    .update(`agenthaul-probe-${Date.now()}-${randomBytes(8).toString("hex")}`)
    .digest("hex");
  const artifactUrl = `${url}/v8/artifacts/${hash}?${teamQuery}`;
  const payload = new TextEncoder().encode(`agenthaul-cache-probe:${hash}`);

  const roundtrip: CacheProbeRoundtrip = { ok: false, hash };
  let uploaded = false;

  try {
    const putStart = Date.now();
    const putRes = await fetchImpl(artifactUrl, {
      method: "PUT",
      headers: authHeaders(token, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.byteLength),
        "x-artifact-duration": "1",
        "x-artifact-tag": "agenthaul-probe",
      }),
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    roundtrip.putMs = Date.now() - putStart;
    if (!putRes.ok) {
      roundtrip.error = `PUT probe artifact failed with HTTP ${putRes.status}`;
      return {
        ok: false,
        url,
        team,
        authenticated,
        httpStatus: statusRes.status,
        ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
        latencyMs,
        roundtrip,
        error: roundtrip.error,
      };
    }
    uploaded = true;

    const headStart = Date.now();
    const headRes = await fetchImpl(artifactUrl, {
      method: "HEAD",
      headers: authHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    roundtrip.headMs = Date.now() - headStart;
    if (!headRes.ok) {
      roundtrip.error = `HEAD probe artifact failed with HTTP ${headRes.status}`;
      return {
        ok: false,
        url,
        team,
        authenticated,
        httpStatus: statusRes.status,
        ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
        latencyMs,
        roundtrip,
        error: roundtrip.error,
      };
    }

    const getStart = Date.now();
    const getRes = await fetchImpl(artifactUrl, {
      method: "GET",
      headers: authHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const received = getRes.ok ? new Uint8Array(await getRes.arrayBuffer()) : undefined;
    roundtrip.getMs = Date.now() - getStart;
    if (!getRes.ok || !received) {
      roundtrip.error = `GET probe artifact failed with HTTP ${getRes.status}`;
      return {
        ok: false,
        url,
        team,
        authenticated,
        httpStatus: statusRes.status,
        ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
        latencyMs,
        roundtrip,
        error: roundtrip.error,
      };
    }

    if (!bytesEqual(received, payload)) {
      roundtrip.error = `GET probe artifact returned unexpected payload (${received.byteLength} bytes vs ${payload.byteLength} expected)`;
      return {
        ok: false,
        url,
        team,
        authenticated,
        httpStatus: statusRes.status,
        ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
        latencyMs,
        roundtrip,
        error: roundtrip.error,
      };
    }

    roundtrip.ok = true;
    return {
      ok: true,
      url,
      team,
      authenticated,
      httpStatus: statusRes.status,
      ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
      latencyMs,
      roundtrip,
    };
  } catch (error) {
    roundtrip.error = `Roundtrip probe failed: ${errorMessage(error)}`;
    return {
      ok: false,
      url,
      team,
      authenticated,
      httpStatus: statusRes.status,
      ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
      latencyMs,
      roundtrip,
      error: roundtrip.error,
    };
  } finally {
    if (uploaded) {
      try {
        const delRes = await fetchImpl(artifactUrl, {
          method: "DELETE",
          headers: authHeaders(token),
          signal: AbortSignal.timeout(timeoutMs),
        });
        roundtrip.deleted = delRes.ok;
      } catch {
        roundtrip.deleted = false;
      }
    }
  }
}

export function validateCloudflareName(value: string, label: string): string {
  const trimmed = value.trim();
  if (!CLOUDFLARE_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} "${value}": must be 1–63 lowercase letters, digits, or hyphens (starting with a letter or digit).`);
  }
  return trimmed;
}

function customizeTemplateFile(
  relPath: string,
  content: string,
  workerName: string,
  bucketName: string,
  team: string | undefined,
): string {
  if (relPath === "wrangler.toml") {
    let out = content
      .replace(`name = "${DEFAULT_WORKER_NAME}"`, `name = "${workerName}"`)
      .replace(`bucket_name = "${DEFAULT_BUCKET_NAME}"`, `bucket_name = "${bucketName}"`);
    if (team) {
      out = out.replace('# ALLOWED_TEAMS = "default"', `ALLOWED_TEAMS = "${team}"`);
    }
    return out;
  }
  if (relPath === "package.json") {
    return content.replace(`"name": "${DEFAULT_WORKER_NAME}"`, `"name": "${workerName}"`);
  }
  if (relPath === "README.md") {
    let out = content
      .replaceAll(`https://${DEFAULT_WORKER_NAME}.`, `https://${workerName}.`)
      .replaceAll(DEFAULT_BUCKET_NAME, bucketName);
    if (team) {
      out = out
        .replaceAll('team: "default"', `team: "${team}"`)
        .replaceAll('TURBO_TEAM="default"', `TURBO_TEAM="${team}"`)
        .replaceAll("TURBO_TEAM: default", `TURBO_TEAM: ${team}`);
    }
    return out;
  }
  return content;
}

/**
 * Scaffold a standalone, zero-dependency Cloudflare Workers + R2 Turborepo Remote Cache project
 * from `assets/cloudflare-turbo-cache/`.
 */
export function scaffoldCloudflareCache(
  targetDir: string,
  options: ScaffoldCloudflareCacheOptions = {},
): ScaffoldResult {
  const workerName = validateCloudflareName(options.workerName ?? DEFAULT_WORKER_NAME, "worker name");
  const bucketName = validateCloudflareName(options.bucketName ?? DEFAULT_BUCKET_NAME, "bucket name");
  const team = options.team?.trim();
  if (team !== undefined && team.length > 0 && !TEAM_RE.test(team)) {
    throw new Error(`Invalid team slug "${options.team}": use 1–64 letters, digits, dots, underscores, or hyphens.`);
  }
  const effectiveTeam = team && team.length > 0 ? team : undefined;
  const force = options.force ?? false;

  const dir = resolve(targetDir);
  mkdirSync(dir, { recursive: true });

  const written: string[] = [];
  const skipped: string[] = [];

  for (const relPath of TEMPLATE_FILES) {
    const srcPath = join(TEMPLATE_DIR, relPath);
    const destPath = join(dir, relPath);
    if (existsSync(destPath) && !force) {
      skipped.push(relPath);
      continue;
    }
    const raw = readFileSync(srcPath, "utf8");
    const customized = customizeTemplateFile(relPath, raw, workerName, bucketName, effectiveTeam);
    mkdirSync(dirname(destPath), { recursive: true });
    writeFileSync(destPath, customized);
    written.push(relPath);
  }

  return { dir, written, skipped };
}
