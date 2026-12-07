import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { AwsClient } from "aws4fetch";
import { GitHub } from "../core/github.js";
export { contentTypeOf, safePath } from "./types.js";
/** A folder on this machine. The URL is the absolute file path. */
export function localSink(options) {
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
/**
 * A branch of a GitHub repository that shares no history with the default branch, so images never
 * bloat it. On a private repository, the images show only to people who can read the repository.
 */
export function githubBranchSink(options = {}) {
    const branch = options.branch ?? "agenthaul-artifacts";
    let gh;
    let ready = false;
    const client = () => (gh ??= new GitHub(options));
    async function ensureBranch() {
        if (ready)
            return;
        const g = client();
        const existing = await g.request("GET", `/repos/{repo}/branches/${encodeURIComponent(branch)}`, undefined, { allow404: true });
        if (!existing) {
            const tree = await g.request("POST", "/repos/{repo}/git/trees", {
                tree: [{ path: "README.md", mode: "100644", type: "blob", content: "Artifacts posted to pull requests by agenthaul.\n" }],
            });
            const commit = await g.request("POST", "/repos/{repo}/git/commits", {
                message: "Start artifacts branch",
                tree: tree.sha,
                parents: [],
            });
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
/** Any S3-compatible bucket: Cloudflare R2, AWS S3, Backblaze B2, Tigris, Supabase Storage, MinIO. */
export function s3Sink(options) {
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
            if (!res.ok)
                throw new Error(`S3 upload of ${key} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
            return { url: options.publicUrl ? `${options.publicUrl.replace(/\/$/, "")}/${encoded}` : url };
        },
    };
}
//# sourceMappingURL=index.js.map