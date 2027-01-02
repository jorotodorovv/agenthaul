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

export interface GitHubOptions {
  /** `owner/name`. Default: the `origin` remote of the current repository. */
  repo?: string | undefined;
  /** Default: GITHUB_TOKEN, else GH_TOKEN, else `gh auth token`. */
  token?: string | undefined;
  /** Default: https://api.github.com (or GITHUB_API_URL). */
  apiUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

export type PrArtifactType = "generic" | "embedded_html";

export interface GitHubPrArtifactOptions extends GitHubOptions {
  /** Default artifact name on the PR (updated in place on re-publish). Default `"Screenshots"`. */
  name?: string;
  /** Default artifact format (`"generic"` Markdown or `"embedded_html"`). Default `"generic"`. */
  type?: PrArtifactType;
  /** Override commit SHA to pin artifact versions to (default: PR head commit; `""` for unassociated). */
  commitOid?: string;
  /** Override upload origin for attachments (default: derived from `apiUrl`, e.g. `https://uploads.github.com`). */
  uploadUrl?: string;
}

export interface S3Options {
  /** e.g. https://<account>.r2.cloudflarestorage.com, https://s3.<region>.amazonaws.com, https://s3.<region>.backblazeb2.com */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Default `auto` (R2); use the bucket's region elsewhere. */
  region?: string;
  /** Key prefix inside the bucket. */
  prefix?: string;
  /**
   * Public base URL for links (an R2 custom domain, a CDN). Without it the link is the plain
   * endpoint URL, which only works for public buckets; agenthaul never makes objects public itself.
   */
  publicUrl?: string;
  fetch?: typeof fetch;
}
