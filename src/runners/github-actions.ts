// GitHub Actions batch CI runner (`agenthaul/github-actions`).
// Dispatches a `workflow_dispatch` workflow (defaulting to free Apple Silicon `macos-latest` for
// iOS Simulator + Maestro, or `ubuntu-latest` for Linux checks), polls the run via the GitHub REST
// API, and downloads uploaded artifacts without forwarding GitHub auth headers across redirects.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { GitHub, GitHubHttpError } from "../core/github.js";
import { errorMessage } from "../core/json.js";
import { log, sleep } from "../core/log.js";
import { recordCredentialPresence } from "../core/provider.js";
import { scanContent } from "../core/secrets.js";
import {
  RunnerError,
  type BatchRunner,
  type RunStatus,
  type RunnerArtifact,
  type RunnerErrorCode,
  type RunnerStatus,
  type TriggerInput,
  type WorkflowTemplate,
} from "../core/runner.js";

export interface GitHubActionsOptions {
  /** `owner/name`. Default: GITHUB_REPOSITORY or the `origin` remote of the current repository. */
  repo?: string | undefined;
  /** Default: GITHUB_TOKEN, else GH_TOKEN, else `gh auth token`. */
  token?: string | undefined;
  /** Workflow filename or id in `.github/workflows/`. Default `"agenthaul-ios.yml"`. */
  workflow?: string | undefined;
  /** Default GitHub-hosted runner label (e.g. `"macos-latest"`, `"macos-15"`, `"ubuntu-latest"`). Default `"macos-latest"`. */
  machine?: string | undefined;
  /** Default: https://api.github.com (or GITHUB_API_URL). */
  apiUrl?: string | undefined;
  /** Injectable fetch implementation (primarily for tests). */
  fetch?: typeof fetch | undefined;
  /** Poll interval in milliseconds while discovering a newly dispatched run. Default 1500. */
  pollIntervalMs?: number | undefined;
  /** Maximum time in milliseconds to wait for a dispatched run to appear in GitHub's run list. Default 60000. */
  discoverTimeoutMs?: number | undefined;
  /**
   * When `true`, secret env vars are expected to be configured as GitHub Actions Secrets
   * (`gh secret set <NAME>`) and injected via `${{ secrets.<NAME> }}` in the workflow file.
   * `secretEnv` is omitted from `workflow_dispatch` inputs. Default `false`.
   */
  workflowSecrets?: boolean | undefined;
  /**
   * Explicit opt-in to send `secretEnv` via masked `workflow_dispatch` inputs on verified private
   * repositories only. Always refused on public repositories or when visibility cannot be verified.
   * Default `false`.
   */
  allowDispatchSecrets?: boolean | undefined;
}

const NAME = "github-actions";
const DEFAULT_WORKFLOW = "agenthaul-ios.yml";
const DEFAULT_MACHINE = "macos-latest";
/** GitHub Actions caps total `workflow_dispatch` inputs at 65,535 bytes; keep `payload` comfortably under that. */
const MAX_PAYLOAD_BYTES = 48 * 1024;
const CLOCK_SKEW_MS = 5_000;
const MACHINE_LABEL_RE = /^[A-Za-z0-9._-]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AGENTHAUL_UUID_RE = /\bagenthaul\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

const RepoVisibilitySchema = z.object({
  private: z.boolean(),
});

const WorkflowRunSchema = z.object({
  id: z.number().int(),
  html_url: z.string().optional(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  created_at: z.string().optional(),
  name: z.string().nullish(),
  display_title: z.string().nullish(),
  head_branch: z.string().nullish(),
  event: z.string().nullish(),
});
type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

const WorkflowRunsResponseSchema = z.object({
  workflow_runs: z.array(WorkflowRunSchema),
});

const ArtifactSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  size_in_bytes: z.number().int().nonnegative().optional(),
  expired: z.boolean().optional(),
});

const ArtifactsResponseSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  artifacts: z.array(ArtifactSchema),
});

function fail(message: string, code: RunnerErrorCode, cause?: unknown): RunnerError {
  return new RunnerError(message, code, NAME, cause !== undefined ? { cause } : undefined);
}

function mapRunStatus(status: string | null | undefined, conclusion: string | null | undefined): RunnerStatus {
  switch (status) {
    case "queued":
    case "waiting":
    case "pending":
    case "requested":
      return "queued";
    case "in_progress":
      return "running";
    case "completed":
      if (conclusion === "success") return "succeeded";
      if (conclusion === "cancelled") return "cancelled";
      if (conclusion === "timed_out") return "timed_out";
      return "failed";
    default:
      if (conclusion === "success") return "succeeded";
      if (conclusion === "cancelled") return "cancelled";
      if (conclusion === "timed_out") return "timed_out";
      return "failed";
  }
}

function classifyHttpError(error: GitHubHttpError): RunnerErrorCode {
  if (error.status === 401) return "auth";
  if (error.status === 429) return "quota";
  if (error.status === 403) {
    const remaining = error.headers?.get("x-ratelimit-remaining");
    const retryAfter = error.headers?.get("retry-after");
    if (remaining === "0" || retryAfter !== null || /rate limit|secondary rate|quota|billing|spending limit/i.test(error.body)) {
      return "quota";
    }
    return "auth";
  }
  if (error.status === 404 || error.status === 410) return "not_found";
  if (error.status === 400 || error.status === 422) return "invalid";
  return "provider";
}

function findDispatchedRun(runs: readonly WorkflowRun[], runId: string, branch: string, minCreatedMs: number): WorkflowRun | undefined {
  // 1. Exact correlation via `run-name: "agenthaul ${{ inputs.run_id }}"` (exposed as `display_title` / `name`).
  const exact = runs.find(
    (r) => r.display_title?.includes(runId) || r.name?.includes(runId),
  );
  if (exact) return exact;

  // 2. Fallback for custom workflows without `run-name`: match dispatch runs created at or after dispatch time.
  return runs.find((r) => {
    if (r.event && r.event !== "workflow_dispatch") return false;
    if (r.head_branch && r.head_branch !== branch) return false;
    const title = r.display_title ?? r.name ?? "";
    const otherUuid = AGENTHAUL_UUID_RE.exec(title);
    if (otherUuid && otherUuid[1]?.toLowerCase() !== runId.toLowerCase()) return false;
    if (!r.created_at) return false;
    const createdMs = Date.parse(r.created_at);
    return Number.isFinite(createdMs) && createdMs >= minCreatedMs;
  });
}

function scanEnvEntry(key: string, value: string): boolean {
  if (!value) return false;
  return scanContent(`env:${key}`, `${key}=${value}\n${key}=${JSON.stringify(value)}`).length > 0;
}

function scanMaestroEnvB64(b64: string): boolean {
  if (!b64) return false;
  const decoded = Buffer.from(b64, "base64").toString("utf8");
  if (scanContent("env:AGENTHAUL_MAESTRO_ENV_B64", decoded).length > 0) return true;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>).some(
        ([k, v]) => typeof v === "string" && scanEnvEntry(k, v),
      );
    }
  } catch {
    // Non-JSON payload was already scanned as raw text above.
  }
  return false;
}

function detectLeakedEnvKeys(env: Record<string, string>): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    const hit =
      key === "AGENTHAUL_MAESTRO_ENV_B64"
        ? scanMaestroEnvB64(value)
        : scanEnvEntry(key, value);
    if (hit) keys.push(key);
  }
  return keys;
}

function validateSecretNames(secretNames: readonly string[] | undefined): string[] {
  if (!secretNames?.length) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const name of secretNames) {
    if (!ENV_NAME_RE.test(name)) {
      throw fail(`Invalid GitHub Actions secret name: "${name}"`, "invalid");
    }
    if (name === "AGENTHAUL_OUT") {
      throw fail('Invalid GitHub Actions secret name: "AGENTHAUL_OUT" is reserved by agenthaul.', "invalid");
    }
    if (!seen.has(name)) {
      seen.add(name);
      valid.push(name);
    }
  }
  return valid;
}

function renderWorkflowYaml(machine: string, secretNames: readonly string[] = []): string {
  return [
    "name: agenthaul-ios",
    'run-name: "agenthaul ${{ inputs.run_id || github.run_id }}"',
    "",
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      run_id:",
    '        description: "Correlation id generated by agenthaul"',
    "        required: false",
    "        type: string",
    '        default: ""',
    "      machine:",
    '        description: "GitHub-hosted runner label (e.g. macos-latest, macos-15, ubuntu-latest)"',
    "        required: false",
    "        type: string",
    `        default: "${machine}"`,
    "      payload:",
    '        description: "Base64-encoded JSON map of environment variables for agenthaul"',
    "        required: false",
    "        type: string",
    '        default: ""',
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  run:",
    `    runs-on: \${{ inputs.machine || '${machine}' }}`,
    "    timeout-minutes: 45",
    "    steps:",
    "      - name: Checkout",
    "        uses: actions/checkout@v4",
    "",
    "      - name: Load agenthaul payload",
    "        shell: bash",
    "        env:",
    "          AGENTHAUL_PAYLOAD: ${{ inputs.payload }}",
    "        run: |",
    "          set -euo pipefail",
    '          [ -n "${AGENTHAUL_PAYLOAD:-}" ] || exit 0',
    "          if command -v python3 >/dev/null 2>&1; then",
    "            python3 - <<'PY'",
    "          import base64, json, os, re, uuid",
    '          raw = os.environ.get("AGENTHAUL_PAYLOAD", "")',
    "          if not raw:",
    "              raise SystemExit(0)",
    '          data = json.loads(base64.b64decode(raw).decode("utf-8"))',
    "          if not isinstance(data, dict):",
    '              raise SystemExit("agenthaul payload must decode to a JSON object")',
    '          secret_keys = {k.strip() for k in str(data.get("AGENTHAUL_SECRET_KEYS") or "").split(",") if k.strip()}',
    '          mask = os.environ.get("GITHUB_ACTIONS") == "true"',
    "          def emit_mask(text):",
    "              if not mask or not text:",
    "                  return",
    '              for line in text.replace("\\r", "\\n").split("\\n"):',
    "                  if line:",
    '                      print(f"::add-mask::{line}", flush=True)',
    '          env_file = os.environ["GITHUB_ENV"]',
    '          with open(env_file, "a", encoding="utf-8") as out:',
    "              for key, value in data.items():",
    '                  if not isinstance(key, str) or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key):',
    '                      raise SystemExit(f"Invalid env variable name in agenthaul payload: {key!r}")',
    '                  text = "" if value is None else str(value)',
    "                  if key in secret_keys:",
    "                      emit_mask(text)",
    '                      if key == "AGENTHAUL_MAESTRO_ENV_B64" and text:',
    "                          try:",
    '                              nested = json.loads(base64.b64decode(text).decode("utf-8"))',
    "                              if isinstance(nested, dict):",
    "                                  for nv in nested.values():",
    "                                      if nv is not None:",
    "                                          emit_mask(str(nv))",
    "                          except Exception:",
    "                              pass",
    '                  delim = f"AGENTHAUL_EOF_{uuid.uuid4().hex}"',
    "                  while delim in text:",
    '                      delim = f"AGENTHAUL_EOF_{uuid.uuid4().hex}"',
    '                  out.write(f"{key}<<{delim}\\n{text}\\n{delim}\\n")',
    "          PY",
    "          else",
    "            node - <<'JS'",
    '          const { appendFileSync } = require("node:fs");',
    '          const { randomUUID } = require("node:crypto");',
    '          const raw = process.env.AGENTHAUL_PAYLOAD || "";',
    "          if (!raw) process.exit(0);",
    '          const data = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));',
    '          if (!data || typeof data !== "object" || Array.isArray(data)) {',
    '            throw new Error("agenthaul payload must decode to a JSON object");',
    "          }",
    '          const secretKeys = new Set(String(data.AGENTHAUL_SECRET_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean));',
    '          const mask = process.env.GITHUB_ACTIONS === "true";',
    "          const emitMask = (text) => {",
    "            if (!mask || !text) return;",
    '            for (const line of text.replace(/\\r/g, "\\n").split("\\n")) {',
    '              if (line) process.stdout.write(`::add-mask::${line}\\n`);',
    "            }",
    "          };",
    "          for (const [key, value] of Object.entries(data)) {",
    "            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {",
    "              throw new Error(`Invalid env variable name in agenthaul payload: ${key}`);",
    "            }",
    '            const text = value == null ? "" : String(value);',
    "            if (secretKeys.has(key)) {",
    "              emitMask(text);",
    '              if (key === "AGENTHAUL_MAESTRO_ENV_B64" && text) {',
    "                try {",
    '                  const nested = JSON.parse(Buffer.from(text, "base64").toString("utf8"));',
    '                  if (nested && typeof nested === "object" && !Array.isArray(nested)) {',
    "                    for (const nv of Object.values(nested)) {",
    "                      if (nv != null) emitMask(String(nv));",
    "                    }",
    "                  }",
    "                } catch {}",
    "              }",
    "            }",
    '            let delim = `AGENTHAUL_EOF_${randomUUID().replace(/-/g, "")}`;',
    '            while (text.includes(delim)) delim = `AGENTHAUL_EOF_${randomUUID().replace(/-/g, "")}`;',
    "            appendFileSync(process.env.GITHUB_ENV, `${key}<<${delim}\\n${text}\\n${delim}\\n`);",
    "          }",
    "          JS",
    "          fi",
    "",
    "      - name: Run agenthaul",
    "        shell: bash",
    "        env:",
    "          AGENTHAUL_OUT: agenthaul-artifacts",
    ...secretNames.map((name) => `          ${name}: \${{ secrets.${name} }}`),
    "        run: |",
    "          set -euo pipefail",
    '          SCRIPT=""',
    "          for candidate in \\",
    '            "./assets/ios-sim.sh" \\',
    '            "./node_modules/agenthaul/assets/ios-sim.sh" \\',
    '            "./node_modules/@jorotodorovv/agenthaul/assets/ios-sim.sh"; do',
    '            if [ -f "$candidate" ]; then',
    '              SCRIPT="$candidate"',
    "              break",
    "            fi",
    "          done",
    '          if [ -z "$SCRIPT" ]; then',
    '            echo "Could not find agenthaul assets/ios-sim.sh in repo or node_modules." >&2',
    "            exit 1",
    "          fi",
    '          bash "$SCRIPT"',
    "",
    "      - name: Upload agenthaul artifacts",
    "        if: always()",
    "        uses: actions/upload-artifact@v4",
    "        with:",
    "          name: agenthaul-artifacts",
    "          path: agenthaul-artifacts/",
    "          if-no-files-found: ignore",
    "          retention-days: 7",
    "",
  ].join("\n");
}

/** Billing multiplier for a GitHub-hosted runner label (macOS 10x, Windows 2x, Linux/other 1x). */
export function githubActionsBillingMultiplier(machine?: string): number {
  const label = machine?.trim() || DEFAULT_MACHINE;
  if (/^macos/i.test(label)) return 10;
  if (/^windows/i.test(label)) return 2;
  return 1;
}

/** GitHub Actions batch CI runner for Apple Silicon iOS Simulators (`macos-latest`) and Linux checks (`ubuntu-latest`). */
export function githubActions(options: GitHubActionsOptions = {}): BatchRunner {
  const defaultWorkflow = options.workflow ?? DEFAULT_WORKFLOW;
  const defaultMachine = options.machine ?? DEFAULT_MACHINE;
  const pollIntervalMs = options.pollIntervalMs ?? 1_500;
  const discoverTimeoutMs = options.discoverTimeoutMs ?? 60_000;

  let cachedClient: GitHub | undefined;
  let cachedRepoPrivate: boolean | undefined;
  const client = (): GitHub => {
    if (!cachedClient) {
      cachedClient = new GitHub({
        ...(options.repo !== undefined ? { repo: options.repo } : {}),
        ...(options.token !== undefined ? { token: options.token } : {}),
        ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      });
    }
    return cachedClient;
  };

  const redact = (text: string): string => {
    const secrets = [options.token?.trim(), process.env.GITHUB_TOKEN?.trim(), process.env.GH_TOKEN?.trim()].filter(
      (s): s is string => Boolean(s),
    );
    let safe = text;
    for (const secret of secrets) safe = safe.split(secret).join("[REDACTED]");
    return safe;
  };

  const repoLabel = (): string => {
    try {
      return client().repo;
    } catch {
      return options.repo ?? "repository";
    }
  };

  const lookupRepoPrivate = async (): Promise<{ private: boolean | undefined; reason?: string }> => {
    if (cachedRepoPrivate !== undefined) return { private: cachedRepoPrivate };
    try {
      const repo = await client().request("GET", "/repos/{repo}", undefined, { schema: RepoVisibilitySchema });
      if (!repo) return { private: undefined, reason: "empty repository response" };
      cachedRepoPrivate = repo.private;
      return { private: cachedRepoPrivate };
    } catch (error) {
      return { private: undefined, reason: redact(errorMessage(error)) };
    }
  };

  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RunnerError) throw error;
      if (error instanceof GitHubHttpError) {
        throw fail(redact(error.message), classifyHttpError(error), error);
      }
      const msg = redact(errorMessage(error));
      if (/No GitHub token/i.test(msg)) throw fail(msg, "auth", error);
      if (/Could not tell the GitHub repository/i.test(msg)) throw fail(msg, "invalid", error);
      throw fail(msg, "provider", error);
    }
  };

  const runner: BatchRunner = {
    name: NAME,
    defaultWorkflow,

    billingMultiplier(machine?: string): number {
      return githubActionsBillingMultiplier(machine ?? defaultMachine);
    },

    async trigger(input: TriggerInput): Promise<{ id: string; url?: string }> {
      return wrap(async () => {
        const workflow = input.workflow.trim();
        if (!workflow) throw fail("Workflow name cannot be empty.", "invalid");
        const ref = input.ref.trim();
        if (!ref) throw fail("Git ref cannot be empty.", "invalid");

        const secretEnv = input.secretEnv ?? {};
        const secretEnvKeys = Object.keys(secretEnv);
        const leakedEnvKeys = detectLeakedEnvKeys(input.env);
        const allSecretKeys = [...new Set([...secretEnvKeys, ...leakedEnvKeys])];

        let payloadEnv: Record<string, string> = input.env;
        if (allSecretKeys.length > 0) {
          const keyList = allSecretKeys.join(", ");
          if (options.workflowSecrets === true) {
            if (leakedEnvKeys.length > 0) {
              throw fail(
                `Refusing to send secret-bearing env var(s) (${leakedEnvKeys.join(", ")}) in GitHub Actions workflow_dispatch inputs even with workflowSecrets: true. Move them to GitHub Actions Secrets or forwardEnv instead.`,
                "invalid",
              );
            }
            payloadEnv = input.env;
          } else {
            const visibility = await lookupRepoPrivate();
            const repo = repoLabel();
            if (visibility.private === false) {
              throw fail(
                `Refusing to send secret-bearing env var(s) (${keyList}) via workflow_dispatch inputs to public repository "${repo}". Public workflow_dispatch inputs are unmasked and exposed in run metadata. Use GitHub Actions Secrets instead: set each secret with \`gh secret set <NAME>\`, run \`agenthaul ios init\`, and configure \`githubActions({ workflowSecrets: true })\`.`,
                "invalid",
              );
            }
            if (options.allowDispatchSecrets !== true) {
              throw fail(
                `Refusing to send secret-bearing env var(s) (${keyList}) via unmasked GitHub Actions workflow_dispatch inputs. Set each secret with \`gh secret set <NAME>\`, run \`agenthaul ios init\`, and configure \`githubActions({ workflowSecrets: true })\`. Only on a verified private repo, you may explicitly opt in with \`allowDispatchSecrets: true\`.`,
                "invalid",
              );
            }
            if (visibility.private !== true) {
              throw fail(
                `Refusing to send secret-bearing env var(s) (${keyList}) via workflow_dispatch inputs because repository visibility for "${repo}" could not be verified as private${visibility.reason ? `: ${visibility.reason}` : ""}. Use \`workflowSecrets: true\` with GitHub Actions Secrets instead.`,
                "invalid",
              );
            }
            log(
              `WARNING: Sending secret-bearing env var(s) (${keyList}) via workflow_dispatch inputs to verified private repository "${repo}" because allowDispatchSecrets is enabled. Prefer GitHub Actions Secrets (\`gh secret set\`, \`agenthaul ios init\`, \`workflowSecrets: true\`); values will be masked in logs with ::add-mask::.`,
            );
            payloadEnv = {
              ...input.env,
              ...secretEnv,
              AGENTHAUL_SECRET_KEYS: allSecretKeys.join(","),
            };
          }
        }

        const payload = Buffer.from(JSON.stringify(payloadEnv), "utf8").toString("base64");
        const payloadBytes = Buffer.byteLength(payload, "utf8");
        if (payloadBytes > MAX_PAYLOAD_BYTES) {
          throw fail(
            `GitHub Actions workflow_dispatch payload is ${payloadBytes} bytes (max ${MAX_PAYLOAD_BYTES}); reduce forwarded env or command size.`,
            "invalid",
          );
        }

        const runId = randomUUID();
        const machine = input.machine ?? defaultMachine;
        const inputs = { run_id: runId, machine, payload };
        const encodedWorkflow = encodeURIComponent(workflow);
        const branch = ref.replace(/^refs\/heads\//, "");

        const dispatchedAtMs = Date.now();
        await client().request("POST", `/repos/{repo}/actions/workflows/${encodedWorkflow}/dispatches`, {
          ref,
          inputs,
        });

        const minCreatedMs = dispatchedAtMs - CLOCK_SKEW_MS;
        const deadline = Date.now() + discoverTimeoutMs;
        for (;;) {
          const query = new URLSearchParams({
            event: "workflow_dispatch",
            branch,
            per_page: "10",
          });
          const data = await client().request(
            "GET",
            `/repos/{repo}/actions/workflows/${encodedWorkflow}/runs?${query.toString()}`,
            undefined,
            { schema: WorkflowRunsResponseSchema },
          );
          const found = findDispatchedRun(data?.workflow_runs ?? [], runId, branch, minCreatedMs);
          if (found) {
            return {
              id: String(found.id),
              ...(found.html_url ? { url: found.html_url } : {}),
            };
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw fail(
              `Timed out waiting for GitHub Actions run to appear for workflow "${workflow}" on ref "${ref}".`,
              "timeout",
            );
          }
          await sleep(Math.min(pollIntervalMs, remaining));
        }
      });
    },

    async status(id: string): Promise<RunStatus> {
      return wrap(async () => {
        const run = await client().request("GET", `/repos/{repo}/actions/runs/${encodeURIComponent(id)}`, undefined, {
          schema: WorkflowRunSchema,
        });
        if (!run) throw fail(`GitHub Actions run ${id} not found.`, "not_found");
        const mapped = mapRunStatus(run.status, run.conclusion);
        const message =
          run.status === "completed" && run.conclusion && run.conclusion !== "success"
            ? `GitHub Actions run concluded with ${run.conclusion}`
            : undefined;
        return {
          id: String(run.id),
          status: mapped,
          ...(run.html_url ? { url: run.html_url } : {}),
          ...(message ? { message } : {}),
        };
      });
    },

    async cancel(id: string): Promise<void> {
      return wrap(async () => {
        const res = await client().raw("POST", `/repos/{repo}/actions/runs/${encodeURIComponent(id)}/cancel`);
        if (res.status === 404 || res.status === 409) return;
        if (!res.ok) {
          const body = redact(await res.text().catch(() => ""));
          throw new GitHubHttpError(
            `GitHub POST /repos/${client().repo}/actions/runs/${id}/cancel failed (${res.status}): ${body.slice(0, 300)}`,
            res.status,
            body,
            res.headers,
          );
        }
      });
    },

    async artifacts(id: string): Promise<RunnerArtifact[]> {
      return wrap(async () => {
        const collected: RunnerArtifact[] = [];
        for (let page = 1; ; page++) {
          const data = await client().request(
            "GET",
            `/repos/{repo}/actions/runs/${encodeURIComponent(id)}/artifacts?per_page=100&page=${page}`,
            undefined,
            { schema: ArtifactsResponseSchema },
          );
          const list = data?.artifacts ?? [];
          for (const item of list) {
            if (item.expired) continue;
            collected.push({
              id: String(item.id),
              name: item.name,
              ...(item.size_in_bytes !== undefined ? { sizeBytes: item.size_in_bytes } : {}),
            });
          }
          const total = data?.total_count ?? list.length;
          if (list.length < 100 || page * 100 >= total) break;
        }
        return collected;
      });
    },

    async downloadArtifact(_runId: string, artifact: RunnerArtifact): Promise<Uint8Array> {
      return wrap(async () => {
        return client().download(`/repos/{repo}/actions/artifacts/${encodeURIComponent(artifact.id)}/zip`);
      });
    },

    workflowTemplate(opts?: { workflow?: string; machine?: string; secretNames?: readonly string[] }): WorkflowTemplate {
      const workflow = (opts?.workflow ?? defaultWorkflow).trim();
      if (!workflow) throw fail("Workflow name cannot be empty.", "invalid");
      const machine = (opts?.machine ?? defaultMachine).trim();
      if (!MACHINE_LABEL_RE.test(machine)) {
        throw fail(`Invalid GitHub Actions runner machine label: "${machine}"`, "invalid");
      }
      const secretNames = validateSecretNames(opts?.secretNames);
      const path = workflow.startsWith(".github/workflows/") ? workflow : `.github/workflows/${workflow}`;
      return { path, content: renderWorkflowYaml(machine, secretNames) };
    },
  };
  return recordCredentialPresence(
    runner,
    { explicit: { GITHUB_TOKEN: Boolean(options.token?.trim()) } },
    [options.token],
  );
}
