import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { main } from "../src/cli.js";
import {
  githubBranchSink,
  githubPrArtifactSink,
  localSink,
  s3Sink,
  sanitizePrArtifactName,
} from "../src/sinks/index.js";
import { contentTypeOf, safePath, type Sink } from "../src/sinks/types.js";
import {
  collectPublishArtifacts,
  commentOnPr,
  markdownTable,
  parseArtifactArg,
  publishPrArtifact,
  publishPrReport,
  upload,
} from "../src/reporters/index.js";
import { SecretScanError } from "../src/core/secrets.js";
import { repoFromRemote } from "../src/core/github.js";
import { tempDir } from "./helpers.js";

const SYNTHETIC_ANTHROPIC = ["sk", "ant", "api03", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("-");
const SYNTHETIC_GITHUB = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
const SYNTHETIC_OPENSSH = ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" ");

type Call = { url: string; method: string; body?: unknown; rawBytes?: Uint8Array; headers: Headers };

function fakeFetch(respond: (call: Call) => { status: number; body?: unknown; headers?: Record<string, string> }): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const f = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const rawBytes = req.method === "GET" ? undefined : new Uint8Array(await req.clone().arrayBuffer());
    const text = rawBytes ? new TextDecoder().decode(rawBytes) : "";
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // Not JSON (e.g. an S3 or binary attachment upload).
    }
    const call: Call = { url: req.url, method: req.method, body, ...(rawBytes ? { rawBytes } : {}), headers: req.headers };
    calls.push(call);
    const r = respond(call);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      ...(r.headers ? { headers: r.headers } : {}),
    });
  };
  return { fetch: f as typeof fetch, calls };
}

describe("paths and types", () => {
  test("safePath cannot climb out", () => {
    expect(safePath("pr-1", "../../etc/passwd")).toBe("pr-1/etc/passwd");
    expect(safePath("a b", "c|d.png")).toBe("a_b/c_d.png");
  });
  test("content types", () => {
    expect(contentTypeOf("x.PNG")).toBe("image/png");
    expect(contentTypeOf("x.svg")).toBe("image/svg+xml");
    expect(contentTypeOf("x.mp4")).toBe("video/mp4");
    expect(contentTypeOf("x.mov")).toBe("video/quicktime");
    expect(contentTypeOf("x.bin")).toBe("application/octet-stream");
  });
  test("sanitizePrArtifactName follows GitHub artifact name rules", () => {
    expect(sanitizePrArtifactName("Screenshots")).toBe("Screenshots");
    expect(sanitizePrArtifactName("Visual Diff (before/after)!")).toBe("Visual Diff beforeafter");
    expect(sanitizePrArtifactName("  _draft (1).md_  ")).toBe("draft 1.md");
    expect(sanitizePrArtifactName("12345")).toBe("artifact-12345");
    expect(sanitizePrArtifactName("!!!")).toBe("Screenshots");
    expect(sanitizePrArtifactName("a".repeat(300))).toHaveLength(231);
  });
  test("repo from remote URLs", () => {
    expect(repoFromRemote("git@github.com:me/app.git")).toBe("me/app");
    expect(repoFromRemote("https://github.com/me/app")).toBe("me/app");
    expect(repoFromRemote("https://gitlab.com/me/app")).toBeUndefined();
  });
});

describe("reporters", () => {
  test("captions and tables escape Markdown", () => {
    expect(parseArtifactArg("a.png::Dark | mode\nnew")).toEqual({ file: "a.png", description: "Dark | mode\nnew" });
    expect(parseArtifactArg("a.png")).toEqual({ file: "a.png" });
    const md = markdownTable([
      { file: "/x/discover.png", description: "Dark | mode\nnew", url: "https://u/1.png" },
      { file: "/x/report.html", url: "https://u/r.html" },
    ]);
    expect(md).toContain('| **discover**<br>Dark \\| mode<br>new | <img src="https://u/1.png" width="260"> |');
    expect(md).toContain("[report.html](https://u/r.html)");
  });
  test("markdownTable renders bare playable URL paragraphs for videos", () => {
    const md = markdownTable([
      { file: "/x/home.png", url: "https://github.com/user-attachments/assets/img1" },
      { file: "/x/walkthrough.mp4", description: "Checkout flow", url: "https://github.com/user-attachments/assets/vid1" },
    ]);
    expect(md).toContain("[walkthrough.mp4](https://github.com/user-attachments/assets/vid1)");
    expect(md).toContain("#### walkthrough\nCheckout flow\n\nhttps://github.com/user-attachments/assets/vid1\n");
  });
  test("before and after screenshots with the same name get distinct URLs", async () => {
    const files = ["before", "after"].map((state) => {
      const file = join(tempDir(), "home.png");
      writeFileSync(file, state);
      return { file };
    });
    const shots = await upload(localSink({ dir: tempDir() }), files, "preview");
    expect(shots.map(({ url }) => readFileSync(url, "utf8"))).toEqual(["before", "after"]);
  });
  test("upload puts each file under a timestamped prefix", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.png"), "png");
    const puts: string[] = [];
    const sink: Sink = { name: "fake", put: async (path, _data, type) => (puts.push(`${path} ${type}`), { url: `u/${path}` }) };
    const out = await upload(sink, [{ file: join(dir, "a.png"), description: "d" }], "pr-7");
    expect(puts[0]).toMatch(/^pr-7\/\d{8}-\d{6}-a\.png image\/png$/);
    expect(out[0]!.url).toStartWith("u/pr-7/");
  });
  test("commentOnPr creates or updates a tagged PR comment when update is true", async () => {
    const comments: Array<{ id: number; body: string }> = [];
    const { fetch, calls } = fakeFetch((c) => {
      if (c.method === "GET" && c.url.includes("/issues/9/comments")) {
        return { status: 200, body: comments };
      }
      if (c.method === "POST" && c.url.endsWith("/issues/9/comments")) {
        const id = comments.length + 100;
        const body = (c.body as { body: string }).body;
        comments.push({ id, body });
        return { status: 201, body: { html_url: `https://github.com/me/app/pull/9#issuecomment-${id}` } };
      }
      if (c.method === "PATCH" && c.url.includes("/issues/comments/")) {
        const id = Number(c.url.split("/").at(-1));
        const target = comments.find((item) => item.id === id);
        if (target) target.body = (c.body as { body: string }).body;
        return { status: 200, body: { html_url: `https://github.com/me/app/pull/9#issuecomment-${id}` } };
      }
      return { status: 500 };
    });

    const first = await commentOnPr(9, "### Shots\nv1", { repo: "me/app", token: "t", fetch, update: true, marker: "<!-- tag -->" });
    expect(first).toBe("https://github.com/me/app/pull/9#issuecomment-100");
    expect(comments[0]!.body).toContain("<!-- tag -->");

    const second = await commentOnPr(9, "### Shots\nv2", { repo: "me/app", token: "t", fetch, update: true, marker: "<!-- tag -->" });
    expect(second).toBe("https://github.com/me/app/pull/9#issuecomment-100");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("v2");
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/issues/comments/100"))).toBe(true);
  });

  test("commentOnPr paginates across all comment pages and updates the newest matching comment", async () => {
    const pages: Record<number, Array<{ id: number; body: string }>> = {
      1: [
        { id: 10, body: "first match\n<!-- tag -->" },
        ...Array.from({ length: 99 }, (_, i) => ({ id: i + 11, body: `noise ${i}` })),
      ],
      2: [
        ...Array.from({ length: 99 }, (_, i) => ({ id: i + 110, body: `more noise ${i}` })),
        { id: 209, body: "latest match\n<!-- tag -->" },
      ],
      3: [],
    };
    const { fetch, calls } = fakeFetch((c) => {
      if (c.method === "GET" && c.url.includes("/issues/9/comments")) {
        const page = Number(new URL(c.url).searchParams.get("page") ?? "1");
        return { status: 200, body: pages[page] ?? [] };
      }
      if (c.method === "PATCH" && c.url.endsWith("/issues/comments/209")) {
        return { status: 200, body: { html_url: "https://github.com/me/app/pull/9#issuecomment-209" } };
      }
      return { status: 500 };
    });

    const url = await commentOnPr(9, "### Shots\nv3", { repo: "me/app", token: "t", fetch, update: true, marker: "<!-- tag -->" });
    expect(url).toBe("https://github.com/me/app/pull/9#issuecomment-209");
    const getPages = calls
      .filter((c) => c.method === "GET")
      .map((c) => Number(new URL(c.url).searchParams.get("page")));
    expect(getPages).toEqual([1, 2, 3]);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("sinks", () => {
  test("local", async () => {
    const dir = tempDir();
    const r = await localSink({ dir }).put("a/b.txt", new TextEncoder().encode("hi"), "text/plain");
    expect(readFileSync(r.url, "utf8")).toBe("hi");
  });

  test("github branch: creates an orphan branch once, then uploads", async () => {
    let branchExists = false;
    const { fetch, calls } = fakeFetch((c) => {
      if (c.method === "GET" && c.url.includes("/branches/")) return branchExists ? { status: 200, body: {} } : { status: 404, body: {} };
      if (c.url.endsWith("/git/trees")) return { status: 201, body: { sha: "tree1" } };
      if (c.url.endsWith("/git/commits")) return { status: 201, body: { sha: "commit1" } };
      if (c.url.endsWith("/git/refs")) return (branchExists = true), { status: 201, body: {} };
      if (c.method === "PUT") return { status: 201, body: {} };
      return { status: 500 };
    });
    const sink = githubBranchSink({ repo: "me/app", token: "t", fetch, branch: "shots" });
    const r = await sink.put("pr-1/a b.png", new Uint8Array([1, 2]), "image/png");
    await sink.put("pr-1/c.png", new Uint8Array([3]), "image/png");
    expect(r.url).toBe("https://github.com/me/app/blob/shots/pr-1/a b.png?raw=true");
    expect(calls.filter((c) => c.url.includes("/branches/")).length).toBe(1);
    const commit = calls.find((c) => c.url.endsWith("/git/commits"))!;
    expect(commit.body).toMatchObject({ parents: [], tree: "tree1" });
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("https://api.github.com/repos/me/app/contents/pr-1/a%20b.png");
    expect(put.body).toMatchObject({ branch: "shots", content: "AQI=" });
    expect(put.headers.get("authorization")).toBe("Bearer t");
  });

  test("s3: signed PUT to bucket/key, public URL when given", async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200 }));
    const sink = s3Sink({
      endpoint: "https://acct.r2.cloudflarestorage.com/",
      bucket: "shots",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      prefix: "agenthaul",
      publicUrl: "https://cdn.example.com",
      fetch,
    });
    const r = await sink.put("pr-1/a.png", new Uint8Array([1]), "image/png");
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe("https://acct.r2.cloudflarestorage.com/shots/agenthaul/pr-1/a.png");
    expect(calls[0]!.headers.get("authorization")).toStartWith("AWS4-HMAC-SHA256 Credential=AK/");
    expect(r.url).toBe("https://cdn.example.com/agenthaul/pr-1/a.png");
  });

  test("s3 errors surface the status", async () => {
    const { fetch } = fakeFetch(() => ({ status: 403, body: "denied" }));
    const sink = s3Sink({ endpoint: "https://e", bucket: "b", accessKeyId: "a", secretAccessKey: "s", fetch });
    await expect(sink.put("x.png", new Uint8Array(), "image/png")).rejects.toThrow(/403/);
  });

  test("github pr artifact: reserves and uploads attachments, caches PR metadata, and publishes/updates artifact", async () => {
    let assetSeq = 0;
    let artifactPublished = 0;
    const { fetch, calls } = fakeFetch((c) => {
      if (c.method === "GET" && c.url === "https://api.github.com/repos/me/app/pulls/17") {
        return { status: 200, body: { head: { sha: "abc123def456" }, base: { repo: { id: 9001 } } } };
      }
      if (c.method === "POST" && c.url === "https://api.github.com/repositories/9001/pulls/17/artifacts/attachment-uploads") {
        return { status: 201, body: { upload_token: `tok-${assetSeq + 1}` } };
      }
      if (c.method === "POST" && c.url.startsWith("https://uploads.github.com/user-attachments/assets?")) {
        assetSeq++;
        return { status: 201, body: { url: `https://github.com/user-attachments/assets/uuid-${assetSeq}` } };
      }
      if (c.method === "PUT" && c.url.startsWith("https://api.github.com/repos/me/app/pulls/17/artifacts/")) {
        artifactPublished++;
        return {
          status: artifactPublished === 1 ? 201 : 200,
          body: { id: 55, number: 3, name: decodeURIComponent(c.url.split("/").at(-1)!), type: (c.body as { type: string }).type },
        };
      }
      return { status: 500 };
    });

    const sink = githubPrArtifactSink({ repo: "me/app", token: "secret-tok", fetch });
    const img = await sink.put("pr-17/20261220-home.png", new Uint8Array([1, 2, 3]), "image/png", { pr: 17 });
    const vid = await sink.put("pr-17/20261220-demo.mp4", new Uint8Array([4, 5]), "video/mp4", { pr: 17 });
    expect(img.url).toBe("https://github.com/user-attachments/assets/uuid-1");
    expect(vid.url).toBe("https://github.com/user-attachments/assets/uuid-2");

    // PR metadata was fetched only once across both uploads and publishes.
    const first = await publishPrReport(sink, { pr: 17, body: "### Screenshots\nv1" });
    expect(first).toEqual({
      url: "https://github.com/me/app/pull/17/artifacts/3",
      kind: "artifact",
      number: 3,
      name: "Screenshots",
      created: true,
    });

    const second = await publishPrReport(sink, { pr: 17, body: "### Screenshots\nv2", title: "Screenshots" });
    expect(second.created).toBe(false);
    expect(second.url).toBe("https://github.com/me/app/pull/17/artifacts/3");

    expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/pulls/17"))).toHaveLength(1);
    const reserveCall = calls.find((c) => c.url.endsWith("/attachment-uploads"))!;
    expect(reserveCall.body).toEqual({ name: "20261220-home.png", size: 3, content_type: "image/png" });
    const uploadCall = calls.find((c) => c.url.startsWith("https://uploads.github.com/"))!;
    const uploadUrl = new URL(uploadCall.url);
    expect(uploadUrl.searchParams.get("name")).toBe("20261220-home.png");
    expect(uploadUrl.searchParams.get("content_type")).toBe("image/png");
    expect(uploadUrl.searchParams.get("repository_id")).toBe("9001");
    expect(uploadUrl.searchParams.get("upload_token")).toBe("tok-1");
    expect(uploadCall.headers.get("content-type")).toBe("application/octet-stream");
    expect(uploadCall.headers.get("authorization")).toBe("Bearer secret-tok");
    expect(uploadCall.rawBytes).toEqual(new Uint8Array([1, 2, 3]));

    const putCall = calls.find((c) => c.method === "PUT")!;
    expect(putCall.url).toBe("https://api.github.com/repos/me/app/pulls/17/artifacts/Screenshots");
    expect(putCall.body).toEqual({ type: "generic", body: "### Screenshots\nv1", commit_oid: "abc123def456" });
  });

  test("github pr artifact: supports custom name, embedded_html, explicit commitOid, and tenant apiUrl", async () => {
    const { fetch, calls } = fakeFetch((c) => {
      if (c.method === "PUT") {
        return {
          status: 201,
          body: { number: 7, name: "Visual Diff", type: "embedded_html" },
        };
      }
      return { status: 500 };
    });

    const res = await publishPrArtifact(12, "<html><body>diff</body></html>", {
      repo: "acme/web",
      token: "t",
      apiUrl: "https://api.acme.ghe.com",
      title: "Visual Diff!",
      type: "embedded_html",
      commitOid: "",
      fetch,
    });
    expect(res).toEqual({
      url: "https://acme.ghe.com/acme/web/pull/12/artifacts/7",
      kind: "artifact",
      number: 7,
      name: "Visual Diff",
      created: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.acme.ghe.com/repos/acme/web/pulls/12/artifacts/Visual%20Diff");
    expect(calls[0]!.body).toEqual({ type: "embedded_html", body: "<html><body>diff</body></html>" });
  });

  test("github pr artifact: validates PR number, file types, sizes, empty files, and 50-file cap before network calls", async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 500 }));
    const sink = githubPrArtifactSink({ repo: "me/app", token: "t", fetch });

    await expect(sink.put("a.png", new Uint8Array([1]), "image/png")).rejects.toThrow(/requires a pull request number/);
    await expect(sink.put("a.png", new Uint8Array(), "image/png", { pr: 1 })).rejects.toThrow(/empty file/);
    await expect(sink.put("app.apk", new Uint8Array([1]), "application/vnd.android.package-archive", { pr: 1 })).rejects.toThrow(
      /githubBranchSink or s3Sink/,
    );
    await expect(sink.put("huge.png", new Uint8Array(10 * 1024 * 1024 + 1), "image/png", { pr: 1 })).rejects.toThrow(/10 MiB/);

    const dir = tempDir();
    const imgPath = join(dir, "shot.png");
    writeFileSync(imgPath, new Uint8Array([1]));
    const fiftyOne = Array.from({ length: 51 }, () => ({ file: imgPath }));
    await expect(upload(sink, fiftyOne, "pr-1", { pr: 1 })).rejects.toThrow(/at most 50 files/);
    expect(calls).toHaveLength(0);
  });

  test("github pr artifact: surfaces clear 404/429 errors and redacts tokens", async () => {
    const { fetch: fetch404 } = fakeFetch((c) => {
      if (c.method === "GET") return { status: 200, body: { head: { sha: "sha1" }, base: { repo: { id: 1 } } } };
      return { status: 404, body: { message: "Not Found for secret-xyz" } };
    });
    const sink404 = githubPrArtifactSink({ repo: "me/app", token: "secret-xyz", fetch: fetch404 });
    await expect(sink404.put("a.png", new Uint8Array([1]), "image/png", { pr: 5 })).rejects.toThrow(/contents:write and pull-requests:write/);

    const { fetch: fetch429 } = fakeFetch((c) => {
      if (c.method === "GET") return { status: 200, body: { head: { sha: "sha1" }, base: { repo: { id: 1 } } } };
      if (c.url.endsWith("/attachment-uploads")) return { status: 201, body: { upload_token: "grant-secret" } };
      return { status: 429, body: { message: "slow down secret-xyz" }, headers: { "Retry-After": "30" } };
    });
    const sink429 = githubPrArtifactSink({ repo: "me/app", token: "secret-xyz", fetch: fetch429 });
    let errMsg = "";
    try {
      await sink429.put("a.png", new Uint8Array([1]), "image/png", { pr: 5 });
    } catch (err) {
      errMsg = (err as Error).message;
    }
    expect(errMsg).toContain("Retry after 30 seconds");
    expect(errMsg).not.toContain("secret-xyz");
    expect(errMsg).not.toContain("grant-secret");
  });

  test("CLI publish supports --upload-only and --markdown-file (.md and .html) with githubPrArtifactSink", async () => {
    const dir = tempDir("agenthaul-cli-pr-artifact-");
    const shotPath = join(dir, "home.png");
    const mdPath = join(dir, "review.md");
    const htmlPath = join(dir, "diff.html");
    const logPath = join(dir, "calls.json");
    writeFileSync(shotPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(mdPath, "# Review\n\n![](https://github.com/user-attachments/assets/cli-1)\n");
    writeFileSync(htmlPath, "<html><body>diff</body></html>");

    const indexUrl = pathToFileURL(join(process.cwd(), "src/index.ts")).href;
    const configPath = join(dir, "agenthaul.config.ts");
    writeFileSync(
      configPath,
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { githubPrArtifactSink } from ${JSON.stringify(indexUrl)};

const logFile = ${JSON.stringify(logPath)};
const record = (entry: unknown) => {
  const prev = existsSync(logFile) ? JSON.parse(readFileSync(logFile, "utf8")) : [];
  prev.push(entry);
  writeFileSync(logFile, JSON.stringify(prev));
};

const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(String(input), init);
  if (req.method === "GET" && req.url.endsWith("/pulls/33")) {
    return new Response(JSON.stringify({ head: { sha: "cafebabe" }, base: { repo: { id: 404 } } }), { status: 200 });
  }
  if (req.method === "POST" && req.url.endsWith("/attachment-uploads")) {
    return new Response(JSON.stringify({ upload_token: "cli-grant" }), { status: 201 });
  }
  if (req.method === "POST" && req.url.startsWith("https://uploads.github.com/user-attachments/assets?")) {
    record({ op: "upload", url: req.url });
    return new Response(JSON.stringify({ url: "https://github.com/user-attachments/assets/cli-1" }), { status: 201 });
  }
  if (req.method === "PUT" && req.url.includes("/pulls/33/artifacts/")) {
    const body = await req.json();
    const name = decodeURIComponent(req.url.split("/").at(-1)!);
    record({ op: "publish", name, body });
    return new Response(JSON.stringify({ number: 9, name, type: body.type }), { status: 201 });
  }
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;

export default {
  sinks: {
    artifacts: githubPrArtifactSink({ repo: "me/app", token: "t", fetch: fakeFetch }),
  },
};
`,
    );

    const stdout: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      expect(await main(["--config", configPath, "publish", "--sink", "artifacts", "--pr", "33", "--upload-only", shotPath])).toBe(0);
      expect(await main(["--config", configPath, "publish", "--sink", "artifacts", "--pr", "33", "--title", "UI Review", "--markdown-file", mdPath])).toBe(0);
      expect(await main(["--config", configPath, "publish", "--sink", "artifacts", "--pr", "33", "--title", "Visual Diff", "--markdown-file", htmlPath])).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(stdout.join("").trim()).toBe("https://github.com/user-attachments/assets/cli-1");
    const recorded = JSON.parse(readFileSync(logPath, "utf8")) as Array<{ op: string; name?: string; body?: { type: string; body: string } }>;
    expect(recorded.map((r) => r.op)).toEqual(["upload", "publish", "publish"]);
    expect(recorded[1]).toMatchObject({ op: "publish", name: "UI Review", body: { type: "generic" } });
    expect(recorded[2]).toMatchObject({ op: "publish", name: "Visual Diff", body: { type: "embedded_html" } });
  });

  test("collectPublishArtifacts enforces containment, rejects symlinks and secret paths, and honors allowlists", () => {
    const base = tempDir("agenthaul-collect-");
    const root = join(base, "ws");
    const prefixSibling = join(base, "ws-evil");
    const allowedOutside = join(base, "shared");
    const allowedTemp = join(base, "session-tmp");
    const otherTemp = join(base, "other-tmp");
    for (const d of [root, prefixSibling, allowedOutside, allowedTemp, otherTemp, join(root, "shots"), join(root, ".claude")]) {
      mkdirSync(d, { recursive: true });
    }

    writeFileSync(join(root, "shots/ok.png"), "png");
    writeFileSync(join(root, ".env.local"), "SECRET=1\n");
    writeFileSync(join(root, "id_ed25519"), "key\n");
    writeFileSync(join(root, ".claude/settings.local.json"), "{}\n");
    writeFileSync(join(root, "shots/server.pem"), "pem\n");
    writeFileSync(join(prefixSibling, "evil.png"), "evil");
    writeFileSync(join(allowedOutside, "ok.png"), "shared-png");
    writeFileSync(join(allowedOutside, "id_rsa"), "secret-rsa");
    writeFileSync(join(allowedTemp, "shot.png"), "temp-png");
    writeFileSync(join(otherTemp, "shot.png"), "other-png");
    symlinkSync(join(prefixSibling, "evil.png"), join(root, "escape-file.png"));
    symlinkSync(prefixSibling, join(root, "escape-dir"));
    symlinkSync(join(root, ".env.local"), join(root, "link-env.png"));

    // Valid file inside workspace works.
    expect(collectPublishArtifacts(root, ["shots/ok.png"], undefined, { enforceContainment: true })).toEqual([
      { file: join(root, "shots/ok.png") },
    ]);

    // Absolute outside path, ../ traversal, prefix sibling, symlink file/dir outside all fail.
    for (const bad of [
      join(prefixSibling, "evil.png"),
      "../ws-evil/evil.png",
      "escape-file.png",
      "escape-dir/evil.png",
    ]) {
      expect(() => collectPublishArtifacts(root, [bad], undefined, { enforceContainment: true })).toThrow(/outside workspace/);
    }
    expect(() => collectPublishArtifacts(root, undefined, "escape-dir", { enforceContainment: true })).toThrow(/outside workspace/);

    // Secret files and symlinks to secret files are always rejected (even inside workspace or allowlisted dir).
    for (const secretPath of [".env.local", "id_ed25519", ".claude/settings.local.json", "link-env.png"]) {
      expect(() => collectPublishArtifacts(root, [secretPath], undefined, { enforceContainment: true })).toThrow(
        /excluded secret file/,
      );
      expect(() => collectPublishArtifacts(root, [secretPath], undefined, { enforceContainment: false })).toThrow(
        /excluded secret file/,
      );
    }
    expect(() => collectPublishArtifacts(root, undefined, "shots", { enforceContainment: true })).toThrow(/excluded secret file/);

    // allowOutsidePaths permits only configured dir (ignoring non-existent entries) while still blocking secret filenames.
    const opts = {
      enforceContainment: true,
      allowOutsidePaths: [allowedOutside, join(base, "does-not-exist")],
      allowedTempDirs: [allowedTemp],
    };
    expect(collectPublishArtifacts(root, [join(allowedOutside, "ok.png"), join(allowedTemp, "shot.png")], undefined, opts)).toEqual([
      { file: join(allowedOutside, "ok.png") },
      { file: join(allowedTemp, "shot.png") },
    ]);
    expect(() => collectPublishArtifacts(root, [join(allowedOutside, "id_rsa")], undefined, opts)).toThrow(/excluded secret file/);
    expect(() => collectPublishArtifacts(root, [join(otherTemp, "shot.png")], undefined, opts)).toThrow(/outside workspace/);
  });

  test("upload rejects secret filenames, symlinks to secrets, and secret content before any sink.put call", async () => {
    const dir = tempDir("agenthaul-upload-guard-");
    const clean = join(dir, "clean.txt");
    const envFile = join(dir, ".env.local");
    const sshKey = join(dir, "id_ed25519");
    const envLink = join(dir, "innocent.png");
    const secretText = join(dir, "notes.txt");
    writeFileSync(clean, "safe notes\n");
    writeFileSync(envFile, "API_KEY=secret\n");
    writeFileSync(sshKey, `${SYNTHETIC_OPENSSH}\n`);
    symlinkSync(envFile, envLink);
    writeFileSync(secretText, `token=${SYNTHETIC_ANTHROPIC}\n`);

    const puts: string[] = [];
    const sink: Sink = { name: "spy", put: async (p) => (puts.push(p), { url: `u/${p}` }) };

    for (const bad of [envFile, sshKey, envLink]) {
      await expect(upload(sink, [{ file: clean }, { file: bad }], "pr-1")).rejects.toThrow(/excluded secret file/);
      expect(puts).toHaveLength(0);
    }

    let scanErr: unknown;
    try {
      await upload(sink, [{ file: clean }, { file: secretText }], "pr-1", undefined, { sync: { secretScan: { gitleaks: "never" } } });
    } catch (e) {
      scanErr = e;
    }
    expect(scanErr).toBeInstanceOf(SecretScanError);
    expect((scanErr as Error).message).not.toContain(SYNTHETIC_ANTHROPIC);
    expect(puts).toHaveLength(0);

    // Explicitly disabling secretScan skips content scan (but still blocks secret filenames).
    const ok = await upload(sink, [{ file: secretText }], "pr-1", undefined, { sync: { secretScan: false } });
    expect(ok).toHaveLength(1);
    expect(puts).toHaveLength(1);
    await expect(upload(sink, [{ file: envFile }], "pr-1", undefined, { sync: { secretScan: false } })).rejects.toThrow(
      /excluded secret file/,
    );
  });

  test("CLI publish blocks secret files, secret contents, and secret --markdown-file while still allowing clean outside paths", async () => {
    const dir = tempDir("agenthaul-cli-publish-sec-");
    const repo = join(dir, "repo");
    const outside = join(dir, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const cleanOutside = join(outside, "shot.png");
    const secretContent = join(outside, "notes.txt");
    const envFile = join(outside, ".env.local");
    const envMdLink = join(outside, "report.md");
    const secretMd = join(outside, "secret-report.md");
    writeFileSync(cleanOutside, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(secretContent, `gh=${SYNTHETIC_GITHUB}\n`);
    writeFileSync(envFile, "SECRET=1\n");
    symlinkSync(envFile, envMdLink);
    writeFileSync(secretMd, `Here is my key: ${SYNTHETIC_ANTHROPIC}\n`);

    const indexUrl = pathToFileURL(join(process.cwd(), "src/index.ts")).href;
    const callsLog = join(dir, "calls.json");
    const configPath = join(repo, "agenthaul.config.ts");
    writeFileSync(
      configPath,
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { githubPrArtifactSink } from ${JSON.stringify(indexUrl)};

const logFile = ${JSON.stringify(callsLog)};
const record = (op: string) => {
  const prev = existsSync(logFile) ? JSON.parse(readFileSync(logFile, "utf8")) : [];
  prev.push(op);
  writeFileSync(logFile, JSON.stringify(prev));
};

const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(String(input), init);
  if (req.method === "GET" && req.url.endsWith("/pulls/8")) {
    return new Response(JSON.stringify({ head: { sha: "abc" }, base: { repo: { id: 1 } } }), { status: 200 });
  }
  if (req.method === "POST" && req.url.endsWith("/attachment-uploads")) {
    return new Response(JSON.stringify({ upload_token: "g" }), { status: 201 });
  }
  if (req.method === "POST" && req.url.startsWith("https://uploads.github.com/")) {
    record("upload");
    return new Response(JSON.stringify({ url: "https://github.com/user-attachments/assets/ok-1" }), { status: 201 });
  }
  if (req.method === "PUT" && req.url.includes("/pulls/8/artifacts/")) {
    record("publish");
    return new Response(JSON.stringify({ number: 1, name: "Screenshots", type: "generic" }), { status: 201 });
  }
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;

export default {
  sinks: {
    default: githubPrArtifactSink({ repo: "me/app", token: "t", fetch: fakeFetch }),
  },
  sync: { secretScan: { gitleaks: "never" } },
};
`,
    );

    expect(dirname(cleanOutside)).not.toBe(repo);
    await expect(main(["--config", configPath, "publish", "--pr", "8", envFile])).rejects.toThrow(/excluded secret file/);
    await expect(main(["--config", configPath, "publish", "--pr", "8", secretContent])).rejects.toThrow(SecretScanError);
    await expect(main(["--config", configPath, "publish", "--pr", "8", "--markdown-file", envMdLink])).rejects.toThrow(
      /excluded secret file/,
    );
    await expect(main(["--config", configPath, "publish", "--pr", "8", "--markdown-file", secretMd])).rejects.toThrow(
      SecretScanError,
    );
    expect(() => readFileSync(callsLog, "utf8")).toThrow();

    // Legitimate CLI upload of a clean file outside repo root still succeeds.
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      expect(await main(["--config", configPath, "publish", "--pr", "8", "--upload-only", cleanOutside])).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(JSON.parse(readFileSync(callsLog, "utf8"))).toEqual(["upload"]);
  });
});
