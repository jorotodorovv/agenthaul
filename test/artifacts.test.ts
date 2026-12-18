import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { githubBranchSink, localSink, s3Sink } from "../src/sinks/index.js";
import { contentTypeOf, safePath, type Sink } from "../src/sinks/types.js";
import { commentOnPr, markdownTable, parseArtifactArg, publishArtifacts, upload } from "../src/reporters/index.js";
import { repoFromRemote } from "../src/core/github.js";
import { tempDir } from "./helpers.js";

type Call = { url: string; method: string; body?: unknown; headers: Headers };

function fakeFetch(respond: (call: Call) => { status: number; body?: unknown }): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const text = req.method === "GET" ? "" : await req.clone().text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // Not JSON (e.g. an S3 upload).
    }
    const call = { url: req.url, method: req.method, body, headers: req.headers };
    calls.push(call);
    const r = respond(call);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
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
    expect(contentTypeOf("x.mp4")).toBe("video/mp4");
    expect(contentTypeOf("x.bin")).toBe("application/octet-stream");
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
  test("galleries balance rows, preserve distinct uploads and escape caption text", async () => {
    const files = ["First | \"A\"\n<b>", "Second", "Third", "{{url:1}}", "Log"].map((description, i) => {
      const file = join(tempDir(), i === 4 ? "report.txt" : "home.png");
      writeFileSync(file, description);
      return { file, description };
    });
    const sink = localSink({ dir: tempDir() });
    const { published, markdown } = await publishArtifacts(sink, files, "preview", "Checks", "## {{title}}\n\n{{gallery}}");
    expect(published.map(({ url }) => readFileSync(url, "utf8"))).toEqual(files.map((item) => item.description));
    expect(markdown).toStartWith("## Checks\n\n| First &#124; &quot;A&quot; &lt;b&gt; | Second | Third |");
    expect(markdown).toContain('alt="First &#124; &quot;A&quot; &lt;b&gt;"');
    expect(markdown).toContain("\n\n| {{url:1}} | Log |");
    expect(markdown).toContain(`<a href="${published[4]!.url}">report.txt</a>`);
    const four = await publishArtifacts(sink, files.slice(0, 4), "four", "Checks", "{{gallery}}");
    expect(four.markdown.match(/^\| --- \| --- \|$/gm)).toHaveLength(2);
  });

  test("invalid references fail before uploading or posting", async () => {
    let calls = 0;
    const sink: Sink = { name: "test", put: async () => ({ url: String(++calls) }) };
    for (const template of [" ", "{{url:0}}", "{{url:1,2}}", "{{gallery:1,2}}", "{{gallery:foo}}"]) {
      await expect(publishArtifacts(sink, [{ file: import.meta.path }], "shots", "Report", template)).rejects.toThrow(/publish/i);
    }
    expect(calls).toBe(0);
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
});
