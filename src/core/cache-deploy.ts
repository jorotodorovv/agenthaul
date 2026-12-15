import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  CLOUDFLARE_NAME_RE,
  DEFAULT_WORKER_NAME,
  normalizeCacheUrl,
  probeCache,
  TEAM_RE,
  validateCloudflareName,
  type CacheProbeResult,
} from "./cache.js";
import { errorMessage, tryParseJson } from "./json.js";
import { log, sleep } from "./log.js";
import { runLocal, type LocalResult } from "./proc.js";

const DEFAULT_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const DEFAULT_EXPIRE_DAYS = 14;
const LIFECYCLE_RULE_ID = "expire-turbo-cache";
const LIFECYCLE_PREFIX = "artifacts/";
const WORKER_MAIN_MODULE = "index.mjs";
const WORKER_COMPATIBILITY_DATE = "2025-05-01";
const DEFAULT_API_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_RETRIES = 3;
const DEFAULT_PROBE_RETRY_DELAY_MS = 1_500;

const BUNDLED_WORKER_CANDIDATES = [
  fileURLToPath(new URL("../workers/cloudflare-turbo-cache.mjs", import.meta.url)),
  fileURLToPath(new URL("../../dist/workers/cloudflare-turbo-cache.mjs", import.meta.url)),
] as const;

const WORKER_SOURCE_PATH = fileURLToPath(new URL("../../assets/cloudflare-turbo-cache/src/index.ts", import.meta.url));

export type CacheDeployMethod = "api" | "wrangler";
export type CacheDeployTokenAction = "updated" | "generated" | "preserved";

export type WranglerRunner = (
  args: readonly string[],
  options?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv },
) => LocalResult;

export interface DeployCloudflareCacheOptions {
  /** Cloudflare Worker script name. Defaults to the subdomain prefix of `url` (if `*.workers.dev`), else `"agenthaul-turbo-cache"`. */
  workerName?: string | undefined;
  /** Cloudflare R2 bucket name. Defaults to `workerName`. */
  bucketName?: string | undefined;
  /** Allowed `TURBO_TEAM` slugs (comma-separated string or array) set as `ALLOWED_TEAMS`. */
  teams?: string | readonly string[] | undefined;
  /** R2 lifecycle expiry in days for `artifacts/`. Default `14`. */
  expireDays?: number | undefined;
  /** Bearer token stored as `TURBO_TOKEN`. If omitted, preserves an existing Worker secret or generates a 32-byte hex token on first deploy. */
  token?: string | undefined;
  /** Deploy the Worker with `READ_ONLY = "true"`. Default `false`. */
  readOnly?: boolean | undefined;
  /** Cloudflare API token (enables zero-Wrangler direct REST API provisioning). */
  apiToken?: string | undefined;
  /** Cloudflare Account ID (auto-discovered via `/accounts` when omitted in API mode). */
  accountId?: string | undefined;
  /** Optional known cache URL (e.g. from `agenthaul.config.ts`) used to infer worker name or as fallback URL. */
  url?: string | undefined;
  /** Run end-of-deploy `probeCache` verification. Default `true`. */
  probe?: boolean | undefined;
  /** Custom Cloudflare API base URL (for tests). Default `"https://api.cloudflare.com/client/v4"`. */
  apiBaseUrl?: string | undefined;
  /** Custom fetch implementation (for tests). Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch | undefined;
  /** Custom Wrangler CLI runner (for tests). */
  runWrangler?: WranglerRunner | undefined;
  /** Custom bundled Worker ES module source (for tests). */
  workerScript?: string | undefined;
  /** Custom logger for progress messages (defaults to `log` on stderr). */
  log?: ((message: string) => void) | undefined;
  /** Maximum post-deploy probe attempts to allow edge propagation. Default `3`. */
  probeRetries?: number | undefined;
  /** Delay between post-deploy probe retries in milliseconds. Default `1500`. */
  probeRetryDelayMs?: number | undefined;
}

export interface DeployCloudflareCacheResult {
  ok: boolean;
  method: CacheDeployMethod;
  url: string;
  workerName: string;
  bucketName: string;
  bucketCreated: boolean;
  expireDays: number;
  teams: string[];
  readOnly: boolean;
  tokenAction: CacheDeployTokenAction;
  /** Present ONLY when a fresh token was generated on first deploy. Never set for provided or preserved tokens. */
  generatedToken?: string | undefined;
  accountId?: string | undefined;
  probe?: CacheProbeResult | undefined;
  healthOk?: boolean | undefined;
  error?: string | undefined;
}

const CfErrorItemSchema = z.object({
  code: z.number().optional(),
  message: z.string().optional(),
});

const CfEnvelopeSchema = z.object({
  success: z.boolean().optional(),
  result: z.unknown().optional(),
  errors: z.array(CfErrorItemSchema).optional(),
});

const CfAccountsResultSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string().optional(),
  }),
);

const CfLifecycleResultSchema = z.object({
  rules: z.array(z.record(z.string(), z.unknown())).optional(),
});

const CfSecretsResultSchema = z.array(
  z.object({
    name: z.string(),
    type: z.string().optional(),
  }),
);

const CfSubdomainResultSchema = z.object({
  subdomain: z.string().min(1),
});

interface WorkerBinding {
  type: "r2_bucket" | "plain_text" | "secret_text";
  name: string;
  bucket_name?: string;
  text?: string;
}

interface BunTranspilerLike {
  transformSync(code: string): string;
}

/** Infer the Cloudflare Worker name from a `https://<worker>.<subdomain>.workers.dev` URL. */
export function inferWorkerNameFromUrl(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const parts = parsed.hostname.toLowerCase().split(".");
  if (parts.length === 4 && parts[2] === "workers" && parts[3] === "dev") {
    const candidate = parts[0];
    if (candidate && CLOUDFLARE_NAME_RE.test(candidate)) return candidate;
  }
  return undefined;
}

/** Parse and validate one or more team slugs (comma-separated strings or arrays). */
export function parseTeamsList(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return [];
  const items = typeof raw === "string" ? [raw] : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of items) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!TEAM_RE.test(trimmed)) {
        throw new Error(`Invalid team slug "${trimmed}": use 1–64 letters, digits, dots, underscores, or hyphens.`);
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Load the compiled standalone ES module for `assets/cloudflare-turbo-cache/src/index.ts`.
 * Uses the prebuilt `dist/workers/cloudflare-turbo-cache.mjs` artifact in built/published packages,
 * falling back to in-memory Bun transpilation when running directly from `src/` during development.
 */
export function loadBundledWorkerScript(): string {
  for (const candidate of BUNDLED_WORKER_CANDIDATES) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  const bunGlobal = (globalThis as { Bun?: { Transpiler?: new (opts: { loader: string }) => BunTranspilerLike } }).Bun;
  if (bunGlobal?.Transpiler && existsSync(WORKER_SOURCE_PATH)) {
    const transpiler = new bunGlobal.Transpiler({ loader: "ts" });
    return transpiler.transformSync(readFileSync(WORKER_SOURCE_PATH, "utf8"));
  }
  throw new Error(
    "Bundled Cloudflare Worker script not found (expected dist/workers/cloudflare-turbo-cache.mjs). Run `bun run build` first.",
  );
}

/** Write or update `TURBO_TOKEN` in `<dir>/.env.local` with 0600 permissions without printing the secret. */
export function writeTokenToEnvLocal(dir: string, token: string): string {
  const filePath = join(resolve(dir), ".env.local");
  const line = `TURBO_TOKEN=${token}`;
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, "utf8");
    const replaced = /^(?:export\s+)?TURBO_TOKEN\s*=.*$/m.test(existing)
      ? existing.replace(/^(?:export\s+)?TURBO_TOKEN\s*=.*$/m, line)
      : `${existing}${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}${line}\n`;
    writeFileSync(filePath, replaced);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on platforms/filesystems without POSIX chmod.
    }
  } else {
    writeFileSync(filePath, `${line}\n`, { mode: 0o600 });
  }
  return filePath;
}

function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function formatCfErrors(rawBody: string, status: number, secrets: readonly (string | undefined)[]): string {
  const parsed = tryParseJson(rawBody, CfEnvelopeSchema);
  const parts = (parsed?.errors ?? [])
    .map((e) => (e.code !== undefined && e.message ? `[${e.code}] ${e.message}` : (e.message ?? "")))
    .filter((s) => s.length > 0);
  const detail = parts.length > 0 ? parts.join("; ") : rawBody.trim().slice(0, 300) || `HTTP ${status}`;
  return redactSecrets(`HTTP ${status}: ${detail}`, secrets);
}

function buildLifecycleRule(expireDays: number): Record<string, unknown> {
  return {
    id: LIFECYCLE_RULE_ID,
    enabled: true,
    conditions: { prefix: LIFECYCLE_PREFIX },
    deleteObjectsTransition: {
      condition: {
        type: "Age",
        maxAge: expireDays * 86_400,
      },
    },
  };
}

function renderWranglerToml(input: {
  workerName: string;
  bucketName: string;
  teams: readonly string[];
  readOnly: boolean;
  accountId?: string | undefined;
}): string {
  const lines = [
    `name = ${JSON.stringify(input.workerName)}`,
    `main = ${JSON.stringify(WORKER_MAIN_MODULE)}`,
    `compatibility_date = ${JSON.stringify(WORKER_COMPATIBILITY_DATE)}`,
    "workers_dev = true",
  ];
  if (input.accountId) {
    lines.push(`account_id = ${JSON.stringify(input.accountId)}`);
  }
  lines.push(
    "",
    "[[r2_buckets]]",
    'binding = "CACHE_BUCKET"',
    `bucket_name = ${JSON.stringify(input.bucketName)}`,
  );
  if (input.teams.length > 0 || input.readOnly) {
    lines.push("", "[vars]");
    if (input.teams.length > 0) {
      lines.push(`ALLOWED_TEAMS = ${JSON.stringify(input.teams.join(","))}`);
    }
    if (input.readOnly) {
      lines.push('READ_ONLY = "true"');
    }
  }
  return `${lines.join("\n")}\n`;
}

function resolveDefaultWrangler(): WranglerRunner | undefined {
  const localBin = join(process.cwd(), "node_modules", ".bin", "wrangler");
  const candidates = existsSync(localBin) ? [localBin, "wrangler"] : ["wrangler"];
  for (const bin of candidates) {
    try {
      const check = runLocal(bin, ["--version"]);
      if (check.code === 0) {
        return (args, options) => runLocal(bin, args, options);
      }
    } catch {
      // Binary not present; try next candidate.
    }
  }
  return undefined;
}

function extractWorkersDevUrl(output: string, workerName: string): string | undefined {
  const escaped = workerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exact = output.match(new RegExp(`https://${escaped}\\.[a-z0-9-]+\\.workers\\.dev`, "i"));
  if (exact?.[0]) return normalizeCacheUrl(exact[0]);
  const generic = output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
  if (generic?.[0]) return normalizeCacheUrl(generic[0]);
  return undefined;
}

function isRetryableProbeFailure(res: CacheProbeResult): boolean {
  if (res.ok) return false;
  if (res.httpStatus === undefined) return true;
  return res.httpStatus === 404 || res.httpStatus >= 500;
}

async function probeHealth(
  url: string,
  fetchImpl: typeof fetch,
  retries: number,
  retryDelayMs: number,
): Promise<{ ok: boolean; error?: string }> {
  let lastError = "Health check failed";
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(`${url}/health`, {
        method: "GET",
        headers: { "user-agent": "agenthaul" },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return { ok: true };
      lastError = `Health check returned HTTP ${res.status}`;
      if (res.status !== 404 && res.status < 500) break;
    } catch (error) {
      lastError = `Health request failed: ${errorMessage(error)}`;
    }
    if (attempt < retries && retryDelayMs > 0) await sleep(retryDelayMs);
  }
  return { ok: false, error: lastError };
}

interface DeployOutcomeInternal {
  method: CacheDeployMethod;
  url: string;
  bucketCreated: boolean;
  tokenAction: CacheDeployTokenAction;
  tokenForProbe?: string | undefined;
  generatedToken?: string | undefined;
  accountId?: string | undefined;
}

async function deployViaCloudflareApi(input: {
  apiToken: string;
  apiBaseUrl: string;
  accountId?: string | undefined;
  workerName: string;
  bucketName: string;
  teams: readonly string[];
  expireDays: number;
  explicitToken?: string | undefined;
  readOnly: boolean;
  fallbackUrl?: string | undefined;
  workerSource: string;
  fetchImpl: typeof fetch;
  writeLog: (msg: string) => void;
}): Promise<DeployOutcomeInternal> {
  const baseUrl = input.apiBaseUrl.replace(/\/+$/, "");
  const secrets = [input.apiToken, input.explicitToken];

  const cfRequest = async (
    path: string,
    init: { method?: string; json?: unknown; body?: RequestInit["body"]; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; ok: boolean; raw: string; envelope: z.infer<typeof CfEnvelopeSchema> | undefined }> => {
    const headers = new Headers({
      authorization: `Bearer ${input.apiToken}`,
      "user-agent": "agenthaul",
      ...init.headers,
    });
    let body = init.body;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    let res: Response;
    try {
      res = await input.fetchImpl(`${baseUrl}${path}`, {
        method: init.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(DEFAULT_API_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        redactSecrets(`Cloudflare API request ${init.method ?? "GET"} ${path} failed: ${errorMessage(error)}`, secrets),
        { cause: error },
      );
    }
    const raw = await res.text().catch(() => "");
    const envelope = tryParseJson(raw, CfEnvelopeSchema);
    const ok = res.ok && envelope?.success !== false;
    return { status: res.status, ok, raw, envelope };
  };

  // 1. Discover Account ID if not provided.
  let accountId = input.accountId;
  if (!accountId) {
    const res = await cfRequest("/accounts?per_page=50");
    if (!res.ok) {
      throw new Error(
        `Failed to list Cloudflare accounts (${formatCfErrors(res.raw, res.status, secrets)}). Pass --account-id or set CLOUDFLARE_ACCOUNT_ID.`,
      );
    }
    const parsed = CfAccountsResultSchema.safeParse(res.envelope?.result);
    if (!parsed.success || parsed.data.length === 0) {
      throw new Error(
        "No Cloudflare accounts accessible with CLOUDFLARE_API_TOKEN. Grant Account Settings: Read or set CLOUDFLARE_ACCOUNT_ID / --account-id.",
      );
    }
    if (parsed.data.length > 1) {
      const choices = parsed.data.map((a) => (a.name ? `${a.name} (${a.id})` : a.id)).join(", ");
      throw new Error(`Multiple Cloudflare accounts found: ${choices}. Pass --account-id <id> or set CLOUDFLARE_ACCOUNT_ID.`);
    }
    accountId = parsed.data[0]?.id;
    if (!accountId) {
      throw new Error("Could not determine Cloudflare account ID. Pass --account-id or set CLOUDFLARE_ACCOUNT_ID.");
    }
  }

  const encodedBucket = encodeURIComponent(input.bucketName);
  const encodedWorker = encodeURIComponent(input.workerName);

  // 2. Ensure R2 bucket exists.
  let bucketCreated = false;
  const bucketCheck = await cfRequest(`/accounts/${accountId}/r2/buckets/${encodedBucket}`);
  if (bucketCheck.ok) {
    input.writeLog(`R2 bucket "${input.bucketName}" already exists.`);
  } else if (bucketCheck.status === 404) {
    const createRes = await cfRequest(`/accounts/${accountId}/r2/buckets`, {
      method: "POST",
      json: { name: input.bucketName },
    });
    const alreadyExists =
      createRes.status === 409 ||
      Boolean(createRes.envelope?.errors?.some((e) => e.code === 10004 || /already exists/i.test(e.message ?? "")));
    if (createRes.ok) {
      bucketCreated = true;
      input.writeLog(`Created R2 bucket "${input.bucketName}".`);
    } else if (alreadyExists) {
      input.writeLog(`R2 bucket "${input.bucketName}" already exists.`);
    } else {
      throw new Error(`Failed to create R2 bucket "${input.bucketName}" (${formatCfErrors(createRes.raw, createRes.status, secrets)}).`);
    }
  } else {
    throw new Error(`Failed to inspect R2 bucket "${input.bucketName}" (${formatCfErrors(bucketCheck.raw, bucketCheck.status, secrets)}).`);
  }

  // 3. Configure artifacts/ lifecycle expiry rule idempotently while preserving unrelated rules.
  const lifecycleGet = await cfRequest(`/accounts/${accountId}/r2/buckets/${encodedBucket}/lifecycle`);
  let existingRules: Record<string, unknown>[] = [];
  if (lifecycleGet.ok) {
    const parsed = CfLifecycleResultSchema.safeParse(lifecycleGet.envelope?.result);
    if (parsed.success && parsed.data.rules) {
      existingRules = parsed.data.rules.filter((r) => r.id !== LIFECYCLE_RULE_ID);
    }
  } else if (lifecycleGet.status !== 404) {
    throw new Error(
      `Failed to read R2 lifecycle rules for "${input.bucketName}" (${formatCfErrors(lifecycleGet.raw, lifecycleGet.status, secrets)}).`,
    );
  }
  const rules = [...existingRules, buildLifecycleRule(input.expireDays)];
  const lifecyclePut = await cfRequest(`/accounts/${accountId}/r2/buckets/${encodedBucket}/lifecycle`, {
    method: "PUT",
    json: { rules },
  });
  if (!lifecyclePut.ok) {
    throw new Error(
      `Failed to configure R2 lifecycle rule on "${input.bucketName}" (${formatCfErrors(lifecyclePut.raw, lifecyclePut.status, secrets)}).`,
    );
  }
  input.writeLog(`Configured R2 lifecycle rule "${LIFECYCLE_RULE_ID}" (${LIFECYCLE_PREFIX} expires after ${input.expireDays}d).`);

  // 4. Resolve TURBO_TOKEN secret (explicit -> update; existing on Worker -> preserve; else generate on first deploy).
  let tokenAction: CacheDeployTokenAction;
  let tokenToSet: string | undefined;
  let generatedToken: string | undefined;

  if (input.explicitToken) {
    tokenAction = "updated";
    tokenToSet = input.explicitToken;
  } else {
    const secretsRes = await cfRequest(`/accounts/${accountId}/workers/scripts/${encodedWorker}/secrets`);
    let hasRemoteToken = false;
    if (secretsRes.ok) {
      const parsed = CfSecretsResultSchema.safeParse(secretsRes.envelope?.result);
      hasRemoteToken = Boolean(parsed.success && parsed.data.some((s) => s.name === "TURBO_TOKEN"));
    } else if (secretsRes.status !== 404) {
      throw new Error(
        `Failed to inspect secrets for Worker "${input.workerName}" (${formatCfErrors(secretsRes.raw, secretsRes.status, secrets)}).`,
      );
    }
    if (hasRemoteToken) {
      tokenAction = "preserved";
      input.writeLog(`Preserving existing TURBO_TOKEN secret on Worker "${input.workerName}".`);
    } else {
      tokenAction = "generated";
      generatedToken = randomBytes(32).toString("hex");
      tokenToSet = generatedToken;
    }
  }

  // 5. Upload bundled ES module Worker with R2 binding, vars, and secret.
  const bindings: WorkerBinding[] = [
    { type: "r2_bucket", name: "CACHE_BUCKET", bucket_name: input.bucketName },
  ];
  if (input.teams.length > 0) {
    bindings.push({ type: "plain_text", name: "ALLOWED_TEAMS", text: input.teams.join(",") });
  }
  if (input.readOnly) {
    bindings.push({ type: "plain_text", name: "READ_ONLY", text: "true" });
  }
  if (tokenToSet) {
    bindings.push({ type: "secret_text", name: "TURBO_TOKEN", text: tokenToSet });
  }

  const metadata = {
    main_module: WORKER_MAIN_MODULE,
    compatibility_date: WORKER_COMPATIBILITY_DATE,
    bindings,
    keep_bindings: ["secret_text"],
  };

  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata.json");
  form.append(
    WORKER_MAIN_MODULE,
    new Blob([input.workerSource], { type: "application/javascript+module" }),
    WORKER_MAIN_MODULE,
  );

  const uploadRes = await cfRequest(`/accounts/${accountId}/workers/scripts/${encodedWorker}`, {
    method: "PUT",
    body: form,
  });
  if (!uploadRes.ok) {
    throw new Error(
      `Failed to deploy Worker "${input.workerName}" (${formatCfErrors(uploadRes.raw, uploadRes.status, [...secrets, generatedToken])}).`,
    );
  }
  input.writeLog(`Deployed Worker "${input.workerName}" (R2 binding CACHE_BUCKET -> "${input.bucketName}").`);

  // 6. Enable workers.dev subdomain route & discover Worker URL.
  const enableSub = await cfRequest(`/accounts/${accountId}/workers/scripts/${encodedWorker}/subdomain`, {
    method: "POST",
    json: { enabled: true },
  });
  if (!enableSub.ok) {
    throw new Error(
      `Failed to enable workers.dev route for Worker "${input.workerName}" (${formatCfErrors(enableSub.raw, enableSub.status, secrets)}).`,
    );
  }

  let url: string | undefined;
  const subRes = await cfRequest(`/accounts/${accountId}/workers/subdomain`);
  if (subRes.ok) {
    const parsed = CfSubdomainResultSchema.safeParse(subRes.envelope?.result);
    if (parsed.success) {
      url = `https://${input.workerName}.${parsed.data.subdomain}.workers.dev`;
    }
  }
  if (!url && input.fallbackUrl) {
    url = normalizeCacheUrl(input.fallbackUrl);
  }
  if (!url) {
    throw new Error(
      `Could not determine workers.dev subdomain (${formatCfErrors(subRes.raw, subRes.status, secrets)}). Register a workers.dev subdomain in the Cloudflare Dashboard and retry.`,
    );
  }

  return {
    method: "api",
    url,
    bucketCreated,
    tokenAction,
    ...(tokenToSet !== undefined ? { tokenForProbe: tokenToSet } : {}),
    ...(generatedToken !== undefined ? { generatedToken } : {}),
    accountId,
  };
}

async function deployViaWrangler(input: {
  runWrangler: WranglerRunner;
  accountId?: string | undefined;
  workerName: string;
  bucketName: string;
  teams: readonly string[];
  expireDays: number;
  explicitToken?: string | undefined;
  readOnly: boolean;
  fallbackUrl?: string | undefined;
  workerSource: string;
  writeLog: (msg: string) => void;
}): Promise<DeployOutcomeInternal> {
  const secrets = [input.explicitToken];
  const tempDir = mkdtempSync(join(tmpdir(), "agenthaul-cache-deploy-"));
  const tomlPath = join(tempDir, "wrangler.toml");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(input.accountId ? { CLOUDFLARE_ACCOUNT_ID: input.accountId } : {}),
  };

  try {
    writeFileSync(join(tempDir, WORKER_MAIN_MODULE), input.workerSource);
    writeFileSync(
      tomlPath,
      renderWranglerToml({
        workerName: input.workerName,
        bucketName: input.bucketName,
        teams: input.teams,
        readOnly: input.readOnly,
        accountId: input.accountId,
      }),
    );

    const execWrangler = (args: readonly string[], stdin?: string): LocalResult =>
      input.runWrangler(args, { cwd: tempDir, env, ...(stdin !== undefined ? { input: stdin } : {}) });

    const outputOf = (r: LocalResult): string => `${r.stdout.toString()}\n${r.stderr}`.trim();

    // 1. Ensure R2 bucket exists.
    let bucketCreated = false;
    const createRes = execWrangler(["r2", "bucket", "create", input.bucketName]);
    const createOut = outputOf(createRes);
    if (createRes.code === 0) {
      bucketCreated = true;
      input.writeLog(`Created R2 bucket "${input.bucketName}".`);
    } else if (/already exists|10004/i.test(createOut)) {
      input.writeLog(`R2 bucket "${input.bucketName}" already exists.`);
    } else {
      throw new Error(`wrangler r2 bucket create failed: ${redactSecrets(createOut, secrets)}`);
    }

    // 2. Configure artifacts/ lifecycle expiry rule idempotently.
    const lifecycleAddArgs = [
      "r2",
      "bucket",
      "lifecycle",
      "add",
      input.bucketName,
      "--id",
      LIFECYCLE_RULE_ID,
      "--prefix",
      LIFECYCLE_PREFIX,
      "--expire-days",
      String(input.expireDays),
      "--force",
    ];
    let lifecycleRes = execWrangler(lifecycleAddArgs);
    if (lifecycleRes.code !== 0) {
      const lifecycleOut = outputOf(lifecycleRes);
      if (/already exists|duplicate|conflict|same id|unique/i.test(lifecycleOut)) {
        const rmRes = execWrangler(["r2", "bucket", "lifecycle", "remove", input.bucketName, "--id", LIFECYCLE_RULE_ID]);
        if (rmRes.code !== 0) {
          throw new Error(`wrangler r2 bucket lifecycle remove failed: ${redactSecrets(outputOf(rmRes), secrets)}`);
        }
        lifecycleRes = execWrangler(lifecycleAddArgs);
      }
    }
    if (lifecycleRes.code !== 0) {
      throw new Error(`wrangler r2 bucket lifecycle add failed: ${redactSecrets(outputOf(lifecycleRes), secrets)}`);
    }
    input.writeLog(`Configured R2 lifecycle rule "${LIFECYCLE_RULE_ID}" (${LIFECYCLE_PREFIX} expires after ${input.expireDays}d).`);

    // 3. Deploy bundled Worker (Wrangler preserves existing secrets automatically).
    const deployRes = execWrangler(["deploy", "--config", tomlPath]);
    const deployOut = outputOf(deployRes);
    if (deployRes.code !== 0) {
      throw new Error(`wrangler deploy failed: ${redactSecrets(deployOut, secrets)}`);
    }
    input.writeLog(`Deployed Worker "${input.workerName}" via Wrangler.`);

    const url = extractWorkersDevUrl(deployOut, input.workerName) ?? (input.fallbackUrl ? normalizeCacheUrl(input.fallbackUrl) : undefined);
    if (!url) {
      throw new Error(
        "Deployed Worker via Wrangler, but could not determine its URL from Wrangler output. Configure `cache.url` in agenthaul.config.ts or check `wrangler deploy` output.",
      );
    }

    // 4. Set, preserve, or generate TURBO_TOKEN secret via stdin (never CLI args).
    let tokenAction: CacheDeployTokenAction;
    let tokenToSet: string | undefined;
    let generatedToken: string | undefined;

    if (input.explicitToken) {
      tokenAction = "updated";
      tokenToSet = input.explicitToken;
    } else {
      let listRes = execWrangler(["secret", "list", "--name", input.workerName, "--config", tomlPath, "--format", "json"]);
      if (listRes.code !== 0) {
        listRes = execWrangler(["secret", "list", "--name", input.workerName, "--config", tomlPath]);
      }
      const listed = listRes.code === 0 ? tryParseJson(listRes.stdout.toString().trim(), CfSecretsResultSchema) : undefined;
      if (listed?.some((s) => s.name === "TURBO_TOKEN")) {
        tokenAction = "preserved";
        input.writeLog(`Preserving existing TURBO_TOKEN secret on Worker "${input.workerName}".`);
      } else {
        tokenAction = "generated";
        generatedToken = randomBytes(32).toString("hex");
        tokenToSet = generatedToken;
      }
    }

    if (tokenToSet) {
      const putRes = execWrangler(["secret", "put", "TURBO_TOKEN", "--name", input.workerName, "--config", tomlPath], tokenToSet);
      if (putRes.code !== 0) {
        throw new Error(
          `wrangler secret put TURBO_TOKEN failed: ${redactSecrets(outputOf(putRes), [...secrets, generatedToken])}`,
        );
      }
    }

    return {
      method: "wrangler",
      url,
      bucketCreated,
      tokenAction,
      ...(tokenToSet !== undefined ? { tokenForProbe: tokenToSet } : {}),
      ...(generatedToken !== undefined ? { generatedToken } : {}),
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Provision the Cloudflare R2 bucket + lifecycle expiry rule and deploy the bundled Turborepo
 * Remote Cache Worker idempotently, then verify end-to-end auth and R2 read/write with `probeCache`.
 *
 * Uses direct Cloudflare REST API calls when `apiToken` (`CLOUDFLARE_API_TOKEN`) is available,
 * and falls back cleanly to Wrangler with a temporary `wrangler.toml` (removed in `finally`).
 */
export async function deployCloudflareCache(
  options: DeployCloudflareCacheOptions = {},
): Promise<DeployCloudflareCacheResult> {
  const inferredName = inferWorkerNameFromUrl(options.url);
  const workerName = validateCloudflareName(options.workerName ?? inferredName ?? DEFAULT_WORKER_NAME, "worker name");
  const bucketName = validateCloudflareName(options.bucketName ?? workerName, "bucket name");
  const teams = parseTeamsList(options.teams);
  const expireDays = options.expireDays ?? DEFAULT_EXPIRE_DAYS;
  if (!Number.isInteger(expireDays) || expireDays <= 0) {
    throw new Error(`Invalid expireDays "${String(options.expireDays)}": expected a positive integer.`);
  }
  const readOnly = Boolean(options.readOnly);
  const explicitToken = options.token?.trim() || undefined;
  const apiToken = options.apiToken?.trim() || undefined;
  const accountId = options.accountId?.trim() || undefined;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const writeLog = options.log ?? log;
  const shouldProbe = options.probe ?? true;
  const probeRetries = Math.max(1, options.probeRetries ?? DEFAULT_PROBE_RETRIES);
  const probeRetryDelayMs = Math.max(0, options.probeRetryDelayMs ?? DEFAULT_PROBE_RETRY_DELAY_MS);
  const workerSource = options.workerScript ?? loadBundledWorkerScript();

  let outcome: DeployOutcomeInternal;
  if (apiToken) {
    writeLog(`Deploying Turborepo remote cache "${workerName}" via Cloudflare REST API...`);
    outcome = await deployViaCloudflareApi({
      apiToken,
      apiBaseUrl: options.apiBaseUrl ?? process.env.CLOUDFLARE_API_URL ?? DEFAULT_API_BASE_URL,
      accountId,
      workerName,
      bucketName,
      teams,
      expireDays,
      explicitToken,
      readOnly,
      fallbackUrl: options.url,
      workerSource,
      fetchImpl,
      writeLog,
    });
  } else {
    const wrangler = options.runWrangler ?? resolveDefaultWrangler();
    if (!wrangler) {
      throw new Error(
        "No Cloudflare credentials: set CLOUDFLARE_API_TOKEN (in environment or .env.local) for zero-dependency API deploy, or install Wrangler and run `wrangler login`.",
      );
    }
    writeLog(`Deploying Turborepo remote cache "${workerName}" via Wrangler...`);
    outcome = await deployViaWrangler({
      runWrangler: wrangler,
      accountId,
      workerName,
      bucketName,
      teams,
      expireDays,
      explicitToken,
      readOnly,
      fallbackUrl: options.url,
      workerSource,
      writeLog,
    });
  }

  const baseResult: DeployCloudflareCacheResult = {
    ok: true,
    method: outcome.method,
    url: outcome.url,
    workerName,
    bucketName,
    bucketCreated: outcome.bucketCreated,
    expireDays,
    teams,
    readOnly,
    tokenAction: outcome.tokenAction,
    ...(outcome.generatedToken !== undefined ? { generatedToken: outcome.generatedToken } : {}),
    ...(outcome.accountId !== undefined ? { accountId: outcome.accountId } : {}),
  };

  if (!shouldProbe) {
    return baseResult;
  }

  const probeTeam = teams[0] ?? "default";
  if (outcome.tokenForProbe) {
    writeLog(
      `Probing ${outcome.url} (team ${probeTeam}${readOnly ? ", status-only because read-only" : ", full R2 roundtrip"})...`,
    );
    let lastProbe: CacheProbeResult | undefined;
    for (let attempt = 1; attempt <= probeRetries; attempt++) {
      const res = await probeCache(
        { url: outcome.url, team: probeTeam, token: outcome.tokenForProbe },
        { roundtrip: !readOnly, fetch: fetchImpl },
      );
      lastProbe = res;
      if (res.ok || !isRetryableProbeFailure(res)) break;
      if (attempt < probeRetries && probeRetryDelayMs > 0) await sleep(probeRetryDelayMs);
    }
    if (!lastProbe) {
      return { ...baseResult, ok: false, error: "Probe did not run" };
    }
    return {
      ...baseResult,
      ok: lastProbe.ok,
      probe: lastProbe,
      ...(!lastProbe.ok && lastProbe.error ? { error: lastProbe.error } : {}),
    };
  }

  writeLog(`Checking ${outcome.url}/health (existing TURBO_TOKEN secret was preserved; set TURBO_TOKEN locally for authenticated roundtrip probe)...`);
  const health = await probeHealth(outcome.url, fetchImpl, probeRetries, probeRetryDelayMs);
  return {
    ...baseResult,
    ok: health.ok,
    healthOk: health.ok,
    ...(!health.ok && health.error ? { error: health.error } : {}),
  };
}
