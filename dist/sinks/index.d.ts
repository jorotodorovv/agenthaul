import { type GitHubOptions } from "../core/github.js";
import type { Sink } from "./types.js";
export type { Sink } from "./types.js";
export { contentTypeOf, safePath } from "./types.js";
/** A folder on this machine. The URL is the absolute file path. */
export declare function localSink(options: {
    dir: string;
}): Sink;
/**
 * A branch of a GitHub repository that shares no history with the default branch, so images never
 * bloat it. On a private repository, the images show only to people who can read the repository.
 */
export declare function githubBranchSink(options?: GitHubOptions & {
    branch?: string;
}): Sink;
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
export declare function s3Sink(options: S3Options): Sink;
