import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { AwsClient } from "aws4fetch";
import { z } from "zod";
import { GitHub, type GitHubOptions } from "../core/github.js";
import type { Sink } from "./types.js";

export type { Sink } from "./types.js";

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
