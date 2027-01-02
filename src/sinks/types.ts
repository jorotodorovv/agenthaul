import type { PrArtifactType } from "../shared/sdk/integrations.js";

export type { PrArtifactType } from "../shared/sdk/integrations.js";

export interface SinkPutContext {
  /** Pull request number when publishing for a PR (required by PR-scoped sinks). */
  pr?: number;
}

export interface PrReport {
  /** Pull request number. */
  pr: number;
  /** Markdown (or HTML when `type` is `"embedded_html"`) report body. */
  body: string;
  /** Report title / artifact name (defaults to the sink's configured name or `"Screenshots"`). */
  title?: string;
  /** Artifact format when publishing to a PR artifact sink. Default `"generic"` (Markdown). */
  type?: PrArtifactType;
  /** Commit SHA to pin the artifact to (defaults to PR head commit; `""` for unassociated). */
  commitOid?: string;
  /** Update an existing PR comment in place when falling back to comment reporting. */
  update?: boolean;
  /** HTML comment marker embedded when updating a PR comment. */
  marker?: string;
}

export interface PrReportResult {
  /** Web URL of the published PR artifact or PR comment. */
  url: string;
  /** Whether the report was published to the PR Artifacts tab or as a PR comment. */
  kind: "artifact" | "comment";
  /** Artifact number on the pull request, when `kind === "artifact"`. */
  number?: number;
  /** Artifact name on the pull request, when `kind === "artifact"`. */
  name?: string;
  /** Whether a new PR artifact was created (`true`) or an existing one updated in place (`false`). */
  created?: boolean;
}

/** Where artifacts (screenshots, recordings, reports) are stored. */
export interface Sink {
  readonly name: string;
  /** Optional upper bound on files uploaded in a single `upload()` call. */
  readonly maxFiles?: number;
  /** Store `data` at `path` (forward slashes, no leading slash) and return a URL to it. */
  put(path: string, data: Uint8Array, contentType: string, context?: SinkPutContext): Promise<{ url: string }>;
  /**
   * Optional PR-native report destination (such as GitHub Pull Request Artifacts).
   * When present, `publish` and `phone verify` send the report here instead of posting a PR comment.
   */
  publishPr?(report: PrReport): Promise<PrReportResult>;
}

export function contentTypeOf(file: string): string {
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  return (
    {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      mp4: "video/mp4",
      mov: "video/quicktime",
      webm: "video/webm",
      json: "application/json",
      txt: "text/plain; charset=utf-8",
      log: "text/plain; charset=utf-8",
      html: "text/html; charset=utf-8",
      xml: "application/xml",
      apk: "application/vnd.android.package-archive",
    } as Record<string, string>
  )[ext] ?? "application/octet-stream";
}

/** Paths are joined with slashes and stripped of anything that could climb out of the prefix. */
export function safePath(...parts: string[]): string {
  return parts
    .flatMap((p) => p.split("/"))
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => s.replace(/[^A-Za-z0-9._@+-]/g, "_"))
    .join("/");
}
