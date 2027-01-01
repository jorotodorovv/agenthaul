// Codemagic (https://codemagic.io) batch CI runner through its REST API v3.
// Focused on free Apple Silicon iOS Simulator runs (500 free Mac mini M2 min/mo) as well as
// build/lint/test checks on macOS (`mac_mini_m2`) or Linux (`linux_x2`). Zero extra packages.
import { z } from "zod";
import { errorMessage, parseJson, tryParseJson } from "../core/json.js";
import { recordCredentialPresence } from "../core/provider.js";
import {
  RunnerError,
  type BatchRunner,
  type RunStatus,
  type RunnerArtifact,
  type RunnerErrorCode,
  type RunnerStatus,
  type WorkflowTemplate,
} from "../core/runner.js";

export interface CodemagicOptions {
  /** Codemagic application id. Default: `CODEMAGIC_APP_ID` from the environment. */
  appId?: string | undefined;
  /** Codemagic API token (`x-auth-token`). Default: `CODEMAGIC_API_TOKEN` (supports `fromEnv("CODEMAGIC_API_TOKEN")`). */
  apiToken?: string | undefined;
  /** Workflow id defined in `codemagic.yaml`. Default: `"agenthaul-ios"`. */
  workflow?: string | undefined;
  /** Codemagic machine instance type (e.g. `"mac_mini_m2"`, `"linux_x2"`). Default: `"mac_mini_m2"`. */
  instanceType?: string | undefined;
  /** Codemagic REST API base URL. Default: `"https://codemagic.io"`. */
  apiUrl?: string | undefined;
  /** For tests. */
  fetch?: typeof fetch | undefined;
}

const NAME = "codemagic";
const DEFAULT_WORKFLOW = "agenthaul-ios";
const DEFAULT_INSTANCE_TYPE = "mac_mini_m2";
const DEFAULT_API_URL = "https://codemagic.io";
const API_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const TRIGGER_NOT_FOUND_GRACE_MS = 60_000;
const MAX_LOG_ACTIONS = 5;
const GET_RETRY_DELAYS_MS = [250, 750] as const;

const fail = (message: string, code: RunnerErrorCode, cause?: unknown) =>
  new RunnerError(message, code, NAME, cause !== undefined ? { cause } : undefined);

function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

function buildWebUrl(appId: string, buildId: string): string {
  return `https://codemagic.io/app/${encodeURIComponent(appId)}/build/${encodeURIComponent(buildId)}`;
}

const TriggerFieldsSchema = z
  .object({
    build_id: z.string().min(1).optional(),
    buildId: z.string().min(1).optional(),
    _id: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    web_url: z.string().min(1).optional(),
    build_url: z.string().min(1).optional(),
  })
  .refine((d) => Boolean(d.build_id ?? d.buildId ?? d["_id"] ?? d.id), "missing build id");

const TriggerResponseSchema = z.union([
  TriggerFieldsSchema,
  z.object({ build: TriggerFieldsSchema }),
  z.object({ data: TriggerFieldsSchema }),
]);

const ArtifactItemSchema = z
  .object({
    id: z.string().min(1).optional(),
    artifact_id: z.string().min(1).optional(),
    _id: z.string().min(1).optional(),
    name: z.string().min(1),
    size: z.number().nonnegative().optional(),
    size_bytes: z.number().nonnegative().optional(),
    sizeBytes: z.number().nonnegative().optional(),
    size_in_bytes: z.number().nonnegative().optional(),
    short_lived_download_url: z
      .string()
      .refine((u) => /^https?:\/\//i.test(u), "expected http(s) URL")
      .optional(),
  })
  .refine(
    (a) => Boolean(a.id ?? a.artifact_id ?? a["_id"] ?? a.short_lived_download_url),
    "missing artifact id or download url",
  );

const BuildObjectSchema = z.object({
  id: z.string().min(1).optional(),
  _id: z.string().min(1).optional(),
  build_id: z.string().min(1).optional(),
  app_id: z.string().min(1).optional(),
  appId: z.string().min(1).optional(),
  status: z.string().min(1),
  message: z.string().nullish(),
  failure_message: z.string().nullish(),
  url: z.string().min(1).optional(),
  web_url: z.string().min(1).optional(),
  build_url: z.string().min(1).optional(),
  artifacts: z.array(ArtifactItemSchema).optional(),
});
type BuildObject = z.infer<typeof BuildObjectSchema>;

const BuildResponseSchema = z.union([
  BuildObjectSchema,
  z.object({ build: BuildObjectSchema }),
  z.object({ data: BuildObjectSchema }),
]);

const ActionItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().optional(),
  status: z.string().nullish(),
});

const ActionsResponseSchema = z.union([
  z.array(ActionItemSchema),
  z.object({ data: z.array(ActionItemSchema) }),
]);

const ActionLogObjectSchema = z.object({
  state: z.string().min(1),
  text: z.string().nullish(),
});

const ActionLogResponseSchema = z.union([
  ActionLogObjectSchema,
  z.object({ data: ActionLogObjectSchema }),
]);

const DownloadUrlResponseSchema = z.object({
  url: z.string().refine((u) => /^https?:\/\//i.test(u), "expected http(s) URL"),
});

const ErrorBodySchema = z.object({
  error: z
    .union([
      z.string(),
      z.object({
        message: z.string().optional(),
        code: z.string().optional(),
      }),
    ])
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string().optional(),
        detail: z.string().optional(),
      }),
    )
    .optional(),
  message: z.string().optional(),
  detail: z.string().optional(),
});

/** Map Codemagic build statuses to the shared `RunnerStatus` lifecycle. */
export function mapCodemagicStatus(raw: string): RunnerStatus {
  switch (raw.trim().toLowerCase()) {
    case "initializing":
    case "queued":
    case "waiting":
    case "preparing":
    case "fetching":
    case "publishing_wait":
      return "queued";
    case "building":
    case "running":
    case "testing":
    case "publishing":
    case "finishing":
      return "running";
    case "finished":
    case "succeeded":
      return "succeeded";
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "timeout":
    case "timed_out":
      return "timed_out";
    case "skipped":
    case "failed":
    case "warning":
    default:
      return "failed";
  }
}

function errorCodeForStatus(status: number): RunnerErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 402 || status === 429) return "quota";
  if (status === 400 || status === 422) return "invalid";
  return "provider";
}

function errorOf(status: number, body: string, secret: string): RunnerError {
  const parsed = tryParseJson(body, ErrorBodySchema);
  const firstError = parsed?.errors?.[0];
  const rawDetail =
    (typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message) ??
    firstError?.message ??
    firstError?.detail ??
    parsed?.message ??
    parsed?.detail ??
    "";
  const detail = redact(rawDetail, secret).trim().slice(0, 300);
  const code = errorCodeForStatus(status);
  return fail(`Codemagic answered ${status}${detail ? `: ${detail}` : ""}`, code);
}

function unwrapEnvelope<T extends object>(data: T | { build: T } | { data: T }): T {
  if ("data" in data && data.data && typeof data.data === "object") return data.data;
  if ("build" in data && data.build && typeof data.build === "object") return data.build;
  return data as T;
}

function renderWorkflowTemplate(workflow: string, instanceType: string): WorkflowTemplate {
  const isLinux = instanceType.toLowerCase().startsWith("linux");
  const envLines = [
    "    environment:",
    ...(isLinux ? [] : ["      xcode: latest"]),
    "      vars:",
    "        AGENTHAUL_OUT: agenthaul-artifacts",
  ];
  const content = [
    "# Generated by `agenthaul ios init` for Codemagic.",
    "# Free tier includes 500 Mac mini M2 minutes/month (plus Linux checks via `linux_x2`).",
    "workflows:",
    `  ${workflow}:`,
    `    name: agenthaul (${workflow})`,
    `    instance_type: ${instanceType}`,
    "    max_build_duration: 60",
    ...envLines,
    "    scripts:",
    "      - name: Run agenthaul",
    "        script: |",
    "          set -euo pipefail",
    "          for candidate in \\",
    "            ./assets/ios-sim.sh \\",
    "            ./node_modules/agenthaul/assets/ios-sim.sh \\",
    "            ./node_modules/@jorotodorovv/agenthaul/assets/ios-sim.sh; do",
    '            if [ -f "$candidate" ]; then',
    '              exec bash "$candidate"',
    "            fi",
    "          done",
    '          echo "agenthaul assets/ios-sim.sh not found. Install agenthaul or commit assets/ios-sim.sh." >&2',
    "          exit 1",
    "    artifacts:",
    "      - agenthaul-artifacts/**",
    "",
  ].join("\n");
  return { path: "codemagic.yaml", content };
}

interface ApiRequest {
  method: "GET" | "POST";
  path: string;
  json?: unknown;
  allowStatuses?: readonly number[];
  timeoutMs?: number;
}

export function codemagic(options: CodemagicOptions = {}): BatchRunner {
  const apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const defaultWorkflow = options.workflow ?? DEFAULT_WORKFLOW;
  const instanceType = options.instanceType ?? DEFAULT_INSTANCE_TYPE;
  const doFetch = options.fetch ?? fetch;
  const recentlyTriggered = new Map<string, number>();
  const downloadUrls = new Map<string, string>();

  const optionalAppId = () => (options.appId ?? process.env.CODEMAGIC_APP_ID)?.trim() || undefined;

  const requireAppId = (): string => {
    const id = optionalAppId();
    if (!id) throw fail("Missing Codemagic app ID: set CODEMAGIC_APP_ID or pass appId.", "invalid");
    return id;
  };

  const requireApiToken = (): string => {
    const token = (options.apiToken ?? process.env.CODEMAGIC_API_TOKEN)?.trim();
    if (!token) throw fail("Missing Codemagic API token: set CODEMAGIC_API_TOKEN or pass apiToken.", "auth");
    return token;
  };

  async function send(req: ApiRequest): Promise<Response> {
    const token = requireApiToken();
    const url = new URL(apiUrl + req.path);
    const headers = new Headers({
      "x-auth-token": token,
      Accept: "application/json",
      "User-Agent": "agenthaul",
    });
    let body: string | undefined;
    if (req.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(req.json);
    }
    const maxAttempts = req.method === "GET" ? GET_RETRY_DELAYS_MS.length + 1 : 1;
    let res!: Response;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const timeout = AbortSignal.timeout(req.timeoutMs ?? API_TIMEOUT_MS);
      try {
        res = await doFetch(url, {
          method: req.method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: timeout,
        });
        break;
      } catch (error) {
        const isAbort = timeout.aborted || (error instanceof Error && error.name === "AbortError");
        if (!isAbort && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, GET_RETRY_DELAYS_MS[attempt]));
          continue;
        }
        const rawMsg = errorMessage(error);
        const safeCause = rawMsg.includes(token) ? undefined : error;
        throw fail(
          `Codemagic ${req.method} ${req.path} failed: ${redact(rawMsg, token)}`,
          timeout.aborted ? "timeout" : "provider",
          safeCause,
        );
      }
    }
    if (res.ok || req.allowStatuses?.includes(res.status)) return res;
    const text = await res.text().catch(() => "");
    throw errorOf(res.status, text, token);
  }

  async function json<T>(req: ApiRequest, schema: z.ZodType<T>): Promise<T> {
    const token = requireApiToken();
    const text = await (await send(req)).text();
    if (!text) throw fail(`Codemagic ${req.method} ${req.path} returned an empty response`, "provider");
    try {
      return parseJson(text, schema, `Codemagic ${req.method} ${req.path} response`);
    } catch (error) {
      const rawMsg = errorMessage(error);
      const safeCause = rawMsg.includes(token) ? undefined : error;
      throw fail(redact(rawMsg, token), "provider", safeCause);
    }
  }

  async function fetchBuild(id: string): Promise<BuildObject> {
    const data = await json({ method: "GET", path: `/api/v3/builds/${encodeURIComponent(id)}` }, BuildResponseSchema);
    return unwrapEnvelope(data);
  }

  const runner: BatchRunner = {
    name: NAME,
    defaultWorkflow,

    async trigger(input) {
      const appId = requireAppId();
      const variables = input.secretEnv ? { ...input.env, ...input.secretEnv } : input.env;
      const data = await json(
        {
          method: "POST",
          path: `/api/v3/apps/${encodeURIComponent(appId)}/builds`,
          json: {
            workflow_id: input.workflow,
            branch: input.ref,
            instance_type: input.machine ?? instanceType,
            environment: {
              variables,
            },
          },
        },
        TriggerResponseSchema,
      );
      const fields = unwrapEnvelope(data);
      const id = fields.build_id ?? fields.buildId ?? fields["_id"] ?? fields.id;
      if (!id) throw fail("Codemagic trigger response missing build id", "provider");
      recentlyTriggered.set(id, Date.now());
      const url = fields.url ?? fields.web_url ?? fields.build_url ?? buildWebUrl(appId, id);
      return { id, url };
    },

    async status(id): Promise<RunStatus> {
      let build: BuildObject;
      try {
        build = await fetchBuild(id);
        recentlyTriggered.delete(id);
      } catch (error) {
        const triggeredAt = recentlyTriggered.get(id);
        if (
          error instanceof RunnerError &&
          error.code === "not_found" &&
          triggeredAt !== undefined &&
          Date.now() - triggeredAt < TRIGGER_NOT_FOUND_GRACE_MS
        ) {
          const appId = optionalAppId();
          return {
            id,
            status: "queued",
            ...(appId ? { url: buildWebUrl(appId, id) } : {}),
          };
        }
        throw error;
      }
      const buildId = build.id ?? build["_id"] ?? build.build_id ?? id;
      const appId = build.app_id ?? build.appId ?? optionalAppId();
      const url = build.url ?? build.web_url ?? build.build_url ?? (appId ? buildWebUrl(appId, buildId) : undefined);
      const message = build.failure_message ?? build.message;
      return {
        id: buildId,
        status: mapCodemagicStatus(build.status),
        ...(url ? { url } : {}),
        ...(message ? { message } : {}),
      };
    },

    async cancel(id): Promise<void> {
      await send({
        method: "POST",
        path: `/api/v3/builds/${encodeURIComponent(id)}/cancel`,
        allowStatuses: [404, 409],
      });
    },

    async artifacts(id): Promise<RunnerArtifact[]> {
      const build = await fetchBuild(id);
      return (build.artifacts ?? []).flatMap((a) => {
        const artifactId = a.id ?? a.artifact_id ?? a["_id"] ?? a.short_lived_download_url;
        if (!artifactId) return [];
        if (a.short_lived_download_url) {
          downloadUrls.set(artifactId, a.short_lived_download_url);
        }
        const sizeBytes = a.size_in_bytes ?? a.size ?? a.size_bytes ?? a.sizeBytes;
        return [
          {
            id: artifactId,
            name: a.name,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          },
        ];
      });
    },

    async downloadArtifact(_runId, artifact): Promise<Uint8Array> {
      const token = requireApiToken();
      let downloadUrl =
        downloadUrls.get(artifact.id) ?? (/^https?:\/\//i.test(artifact.id) ? artifact.id : undefined);
      if (!downloadUrl) {
        const legacy = await json(
          {
            method: "GET",
            path: `/api/v3/artifacts/${encodeURIComponent(artifact.id)}/download-url`,
          },
          DownloadUrlResponseSchema,
        );
        downloadUrl = legacy.url;
      }
      const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
      let res: Response;
      try {
        // Never send `x-auth-token` to the signed artifact storage URL.
        res = await doFetch(downloadUrl, { method: "GET", signal: timeout });
      } catch (error) {
        const rawMsg = errorMessage(error);
        const safeCause = rawMsg.includes(token) ? undefined : error;
        throw fail(
          `Codemagic artifact download failed for ${artifact.name}: ${redact(rawMsg, token)}`,
          timeout.aborted ? "timeout" : "provider",
          safeCause,
        );
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw errorOf(res.status, text, token);
      }
      return new Uint8Array(await res.arrayBuffer());
    },

    async logs(id): Promise<string> {
      const token = requireApiToken();
      const rawActions = await json(
        {
          method: "GET",
          path: `/api/v3/builds/${encodeURIComponent(id)}/actions`,
        },
        ActionsResponseSchema,
      );
      const actions = Array.isArray(rawActions) ? rawActions : rawActions.data;
      const failed = actions.filter((a) => a.status === "failed");
      const selected = (failed.length ? failed : actions.filter((a) => a.type === "script")).slice(-MAX_LOG_ACTIONS);
      const sections: string[] = [];
      for (const action of selected) {
        const rawLog = await json(
          {
            method: "GET",
            path: `/api/v3/builds/${encodeURIComponent(id)}/actions/${encodeURIComponent(action.id)}/log`,
          },
          ActionLogResponseSchema,
        );
        const entry = "data" in rawLog ? rawLog.data : rawLog;
        if (entry.state !== "available" || !entry.text) continue;
        const statusLabel = action.status ? ` (${action.status})` : "";
        sections.push(`=== ${action.name}${statusLabel} ===\n${redact(entry.text, token)}`);
      }
      return sections.join("\n\n");
    },

    workflowTemplate(opts) {
      return renderWorkflowTemplate(opts?.workflow ?? defaultWorkflow, opts?.machine ?? instanceType);
    },
  };
  return recordCredentialPresence(
    runner,
    {
      explicit: {
        CODEMAGIC_APP_ID: Boolean(options.appId?.trim()),
        CODEMAGIC_API_TOKEN: Boolean(options.apiToken?.trim()),
      },
    },
    [options.apiToken],
  );
}
