import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { AwsClient } from "aws4fetch";
import { z } from "zod";
import { GitHub, GitHubHttpError, type GitHubOptions } from "../core/github.js";
import type { PrArtifactType, PrReport, PrReportResult, Sink, SinkPutContext } from "./types.js";

export type { PrArtifactType, PrReport, PrReportResult, Sink, SinkPutContext } from "./types.js";

/** A folder on this machine. The URL is the absolute file path. */
export function localSink(options: { dir: string }): Sink {
  return {
    name: "local",
    async put(path, data) {
      const file = resolve(options.dir, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
      return { url: file };
    },
  };
}

const GitShaSchema = z.object({ sha: z.string() });

/**
 * A branch of a GitHub repository that shares no history with the default branch, so images never
 * bloat it. On a private repository, the images show only to people who can read the repository.
 */
export function githubBranchSink(options: GitHubOptions & { branch?: string } = {}): Sink {
  const branch = options.branch ?? "agenthaul-artifacts";
  let gh: GitHub | undefined;
  let ready = false;
  const client = () => (gh ??= new GitHub(options));

  async function ensureBranch() {
    if (ready) return;
    const g = client();
    const existing = await g.request("GET", `/repos/{repo}/branches/${encodeURIComponent(branch)}`, undefined, { allow404: true });
    if (!existing) {
      const tree = await g.request(
        "POST",
        "/repos/{repo}/git/trees",
        {
          tree: [{ path: "README.md", mode: "100644", type: "blob", content: "Artifacts posted to pull requests by agenthaul.\n" }],
        },
        { schema: GitShaSchema },
      );
      if (!tree) throw new Error("GitHub returned no tree SHA when creating artifacts branch.");
      const commit = await g.request(
        "POST",
        "/repos/{repo}/git/commits",
        {
          message: "Start artifacts branch",
          tree: tree.sha,
          parents: [],
        },
        { schema: GitShaSchema },
      );
      if (!commit) throw new Error("GitHub returned no commit SHA when creating artifacts branch.");
      await g.request("POST", "/repos/{repo}/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
    }
    ready = true;
  }

  return {
    name: "github-branch",
    async put(path, data) {
      await ensureBranch();
      const g = client();
      await g.request("PUT", `/repos/{repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, {
        message: `agenthaul: ${path}`,
        branch,
        content: Buffer.from(data).toString("base64"),
      });
      return { url: `https://github.com/${g.repo}/blob/${encodeURIComponent(branch)}/${path}?raw=true` };
    },
  };
}

const PR_ARTIFACT_MAX_FILES = 50;
const PR_ARTIFACT_MAX_NAME_LENGTH = 231;
const PR_ARTIFACT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PR_ARTIFACT_MAX_VIDEO_BYTES = 100 * 1024 * 1024;

const PR_ARTIFACT_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

const PR_ARTIFACT_VIDEO_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

const PullInfoSchema = z.object({
  head: z.object({ sha: z.string().min(1) }),
  base: z.object({ repo: z.object({ id: z.number().int().positive() }) }),
});

const AttachmentGrantSchema = z.object({
  upload_token: z.string().min(1),
});

const AttachmentUploadSchema = z.object({
  url: z.string().min(1),
});

const PrArtifactResponseSchema = z.object({
  id: z.number().optional(),
  number: z.number().int().positive(),
  name: z.string().optional(),
  type: z.string().optional(),
  html_url: z.string().optional(),
});

/**
 * Clean a title into a valid GitHub PR artifact name:
 * letters, numbers, combining marks, spaces, `.`, `-`, `_`, starting and ending with a letter or number,
 * max 231 characters, and never pure ASCII digits (reserved for artifact numbers).
 */
export function sanitizePrArtifactName(raw: string): string {
  const cleaned = raw
    .replace(/[^\p{L}\p{N}\p{M} ._-]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .slice(0, PR_ARTIFACT_MAX_NAME_LENGTH)
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!cleaned) return "Screenshots";
  if (/^[0-9]+$/.test(cleaned)) return `artifact-${cleaned}`;
  return cleaned;
}

function validatePrArtifactAttachment(filename: string, data: Uint8Array, contentType: string): void {
  if (data.byteLength === 0) {
    throw new Error(`Cannot attach empty file ${filename} to a GitHub PR artifact.`);
  }
  const normalizedType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (PR_ARTIFACT_IMAGE_TYPES.has(normalizedType)) {
    if (data.byteLength > PR_ARTIFACT_MAX_IMAGE_BYTES) {
      throw new Error(`PR artifact image ${filename} exceeds the 10 MiB limit (${data.byteLength} bytes).`);
    }
    return;
  }
  if (PR_ARTIFACT_VIDEO_TYPES.has(normalizedType)) {
    if (data.byteLength > PR_ARTIFACT_MAX_VIDEO_BYTES) {
      throw new Error(`PR artifact video ${filename} exceeds the 100 MiB limit (${data.byteLength} bytes).`);
    }
    return;
  }
  throw new Error(
    `PR artifact attachments only support images (png, jpg, jpeg, gif, webp, svg) and videos (mp4, mov, webm); got ${contentType} for ${filename}. Use githubBranchSink or s3Sink for other files.`,
  );
}

function wrapPrArtifactError(action: string, error: unknown): never {
  if (error instanceof GitHubHttpError) {
    if (error.status === 404) {
      throw new GitHubHttpError(
        `${action} failed (404): verify the PR exists, your token has contents:write and pull-requests:write, and Pull Request Artifacts is enabled on this repository.`,
        error.status,
        error.body,
        error.headers,
      );
    }
    if (error.status === 429) {
      const retryAfter = error.headers?.get("retry-after");
      const wait = retryAfter ? ` Retry after ${/^\d+$/.test(retryAfter) ? `${retryAfter} seconds` : retryAfter}.` : "";
      throw new GitHubHttpError(
        `${action} was rate limited (429).${wait}`,
        error.status,
        error.body,
        error.headers,
      );
    }
  }
  throw error;
}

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

/**
 * Publishes screenshots/videos as native GitHub PR artifact attachments and posts the gallery or
 * Markdown/HTML report to the pull request's Artifacts tab (public preview).
 *
 * Requires a GitHub token with `contents:write` + `pull-requests:write` in Actions (or `gh auth`
 * locally). Viewers must enable Pull Request Artifacts in GitHub Feature Preview; keep
 * `githubBranchSink` or `s3Sink` as fallback when inline PR comments are needed for everyone.
 */
export function githubPrArtifactSink(options: GitHubPrArtifactOptions = {}): Sink {
  let gh: GitHub | undefined;
  const client = () => (gh ??= new GitHub(options));
  const pullCache = new Map<number, Promise<{ repositoryId: number; headSha: string }>>();

  function getPull(pr: number): Promise<{ repositoryId: number; headSha: string }> {
    const cached = pullCache.get(pr);
    if (cached) return cached;
    const pending = (async () => {
      const g = client();
      const info = await g.request("GET", `/repos/{repo}/pulls/${pr}`, undefined, { schema: PullInfoSchema });
      if (!info) throw new Error(`GitHub returned no pull request payload for PR #${pr}.`);
      return { repositoryId: info.base.repo.id, headSha: info.head.sha };
    })();
    pullCache.set(pr, pending);
    pending.catch(() => {
      if (pullCache.get(pr) === pending) pullCache.delete(pr);
    });
    return pending;
  }

  return {
    name: "github-pr-artifact",
    maxFiles: PR_ARTIFACT_MAX_FILES,
    async put(path: string, data: Uint8Array, contentType: string, context?: SinkPutContext): Promise<{ url: string }> {
      const pr = context?.pr;
      if (pr === undefined || !Number.isInteger(pr) || pr <= 0) {
        throw new Error("githubPrArtifactSink requires a pull request number (pass --pr <n> or pr).");
      }
      const filename = basename(path) || "attachment";
      const normalizedType = contentType.split(";")[0]?.trim().toLowerCase() || contentType;
      validatePrArtifactAttachment(filename, data, normalizedType);

      const g = client();
      const { repositoryId } = await getPull(pr);

      let uploadToken: string;
      try {
        const grant = await g.request(
          "POST",
          `/repositories/${repositoryId}/pulls/${pr}/artifacts/attachment-uploads`,
          { name: filename, size: data.byteLength, content_type: normalizedType },
          { schema: AttachmentGrantSchema },
        );
        if (!grant) throw new Error(`GitHub returned no upload token for ${filename} on PR #${pr}.`);
        uploadToken = grant.upload_token;
      } catch (error) {
        wrapPrArtifactError(`Reserving PR artifact attachment ${filename} on PR #${pr}`, error);
      }

      const uploadBase = (options.uploadUrl ?? g.uploadBaseUrl()).replace(/\/$/, "");
      const uploadUrl = new URL(`${uploadBase}/user-attachments/assets`);
      uploadUrl.searchParams.set("name", filename);
      uploadUrl.searchParams.set("content_type", normalizedType);
      uploadUrl.searchParams.set("repository_id", String(repositoryId));
      uploadUrl.searchParams.set("upload_token", uploadToken);

      try {
        const uploaded = await g.uploadBinary(uploadUrl.toString(), data, { schema: AttachmentUploadSchema });
        return { url: uploaded.url };
      } catch (error) {
        wrapPrArtifactError(`Uploading PR artifact attachment ${filename} on PR #${pr}`, error);
      }
    },
    async publishPr(report: PrReport): Promise<PrReportResult> {
      const g = client();
      const type = report.type ?? options.type ?? "generic";
      const name = sanitizePrArtifactName(report.title ?? options.name ?? "Screenshots");
      const explicitCommit = report.commitOid !== undefined ? report.commitOid : options.commitOid;
      const commitOid = explicitCommit !== undefined ? explicitCommit : (await getPull(report.pr)).headSha;

      try {
        const { status, data } = await g.requestWithStatus(
          "PUT",
          `/repos/{repo}/pulls/${report.pr}/artifacts/${encodeURIComponent(name)}`,
          {
            type,
            body: report.body,
            ...(commitOid ? { commit_oid: commitOid } : {}),
          },
          { schema: PrArtifactResponseSchema },
        );
        if (!data) throw new Error(`GitHub returned no artifact payload for PR #${report.pr}.`);
        const url = data.html_url || `${g.webBaseUrl()}/${g.repo}/pull/${report.pr}/artifacts/${data.number}`;
        return {
          url,
          kind: "artifact",
          number: data.number,
          name: data.name ?? name,
          created: status === 201,
        };
      } catch (error) {
        wrapPrArtifactError(`Publishing PR artifact "${name}" on PR #${report.pr}`, error);
      }
    },
  };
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

/** Any S3-compatible bucket: Cloudflare R2, AWS S3, Backblaze B2, Tigris, Supabase Storage, MinIO. */
export function s3Sink(options: S3Options): Sink {
  const aws = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    region: options.region ?? "auto",
    service: "s3",
  });
  const doFetch = options.fetch ?? fetch;
  return {
    name: "s3",
    async put(path, data, contentType) {
      const key = [options.prefix, path].filter(Boolean).join("/");
      const encoded = key.split("/").map(encodeURIComponent).join("/");
      const url = `${options.endpoint.replace(/\/$/, "")}/${options.bucket}/${encoded}`;
      const req = await aws.sign(url, { method: "PUT", body: data, headers: { "Content-Type": contentType } });
      const res = await doFetch(req);
      if (!res.ok) throw new Error(`S3 upload of ${key} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      return { url: options.publicUrl ? `${options.publicUrl.replace(/\/$/, "")}/${encoded}` : url };
    },
  };
}
