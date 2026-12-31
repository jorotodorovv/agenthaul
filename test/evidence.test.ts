import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectEvidenceFiles,
  commentOnPr,
  defineConfig,
  githubPrArtifactSink,
  localSink,
  makeCtx,
  pairByFilename,
  pairedMarkdownTable,
  runEvidence,
  validateConfig,
  type Sink,
} from "../src/index.js";
import { main as cliMain } from "../src/cli.js";
import { createMcpServer } from "../src/mcp/server.js";
import { listTools } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "agenthaul-evidence-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("evidence primitives", () => {
  test("collectEvidenceFiles and pairByFilename pair media deterministically and ignore non-media", async () => {
    await withTempDir((dir) => {
      const baseDir = join(dir, "base");
      const headDir = join(dir, "head");
      mkdirSync(join(baseDir, "nested"), { recursive: true });
      mkdirSync(join(headDir, "nested"), { recursive: true });

      writeFileSync(join(baseDir, "01-home.png"), "base-home");
      writeFileSync(join(baseDir, "02-only-base.png"), "base-only");
      writeFileSync(join(baseDir, "nested", "flow.mp4"), "base-video");
      writeFileSync(join(baseDir, "debug.log"), "ignored");

      writeFileSync(join(headDir, "01-home.png"), "head-home");
      writeFileSync(join(headDir, "03-only-head.png"), "head-only");
      writeFileSync(join(headDir, "nested", "flow.mp4"), "head-video");
      writeFileSync(join(headDir, "report.json"), "{}");

      expect(collectEvidenceFiles(baseDir)).toEqual(["01-home.png", "02-only-base.png", "nested/flow.mp4"]);
      const pairs = pairByFilename(baseDir, headDir);
      expect(pairs).toEqual([
        { name: "01-home.png", base: join(baseDir, "01-home.png"), head: join(headDir, "01-home.png") },
        { name: "02-only-base.png", base: join(baseDir, "02-only-base.png") },
        { name: "03-only-head.png", head: join(headDir, "03-only-head.png") },
        { name: "nested/flow.mp4", base: join(baseDir, "nested", "flow.mp4"), head: join(headDir, "nested", "flow.mp4") },
      ]);
    });
  });

  test("pairedMarkdownTable renders before/after images, missing markers, and video links", () => {
    const md = pairedMarkdownTable(
      [
        {
          name: "basket-bg",
          pairs: [
            { name: "01-basket.png", baseUrl: "https://example.test/base/01.png", headUrl: "https://example.test/head/01.png" },
            { name: "02-new.png", headUrl: "https://example.test/head/02.png" },
            { name: "demo.mp4", baseUrl: "https://example.test/base/demo.mp4", headUrl: "https://example.test/head/demo.mp4" },
          ],
        },
      ],
      { title: "Evidence", baseRef: "origin/main", headRef: "HEAD" },
    );
    expect(md).toContain("### Evidence");
    expect(md).toContain("#### basket-bg");
    expect(md).toContain("| File | Base (`origin/main`) | Head (`HEAD`) |");
    expect(md).toContain('<img src="https://example.test/base/01.png" width="260">');
    expect(md).toContain('<img src="https://example.test/head/01.png" width="260">');
    expect(md).toContain("| `02-new.png` | _missing_ |");
    expect(md).toContain("https://example.test/head/demo.mp4");
  });

  test("runEvidence executes opaque captures on base and head, pairs by filename, uploads, and upserts one tagged PR comment", async () => {
    await withTempDir(async (dir) => {
      const outSinkDir = join(dir, "published");
      const comments: Array<{ id: number; body: string }> = [];
      let nextId = 100;

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/issues/123/comments")) {
          return new Response(JSON.stringify(comments), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/issues/123/comments")) {
          const parsed = JSON.parse(String(init?.body)) as { body: string };
          const id = nextId++;
          comments.push({ id, body: parsed.body });
          return new Response(JSON.stringify({ html_url: `https://github.com/o/r/pull/123#issuecomment-${id}` }), { status: 201 });
        }
        if (method === "PATCH" && url.includes("/issues/comments/")) {
          const id = Number(url.split("/").pop());
          const parsed = JSON.parse(String(init?.body)) as { body: string };
          const existing = comments.find((c) => c.id === id);
          if (existing) existing.body = parsed.body;
          return new Response(JSON.stringify({ html_url: `https://github.com/o/r/pull/123#issuecomment-${id}` }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const config = defineConfig({
        sinks: { default: localSink({ dir: outSinkDir }) },
        evidence: {
          baseRef: "main",
          captures: [
            { name: "basket-bg", run: "echo capture-basket" },
            { name: "checkout", run: "echo capture-checkout" },
          ],
        },
      });
      validateConfig(config);

      const seen: Array<{ capture: string; refRole: string; gitRef: string; command: string }> = [];
      const runner = ({ captureName, refRole, gitRef, command, outDir }: {
        captureName: string;
        refRole: "base" | "head";
        gitRef: string;
        command: string;
        outDir: string;
      }) => {
        seen.push({ capture: captureName, refRole, gitRef, command });
        writeFileSync(join(outDir, "screen.png"), `${captureName}-${refRole}`);
      };

      const ctx = makeCtx(dir);
      const first = await runEvidence(config, ctx, {
        pr: 123,
        captures: ["basket-bg"],
        github: { repo: "o/r", token: "tok", fetch: mockFetch },
        commandRunner: runner,
        onProgress: () => {},
      });

      expect(seen).toEqual([
        { capture: "basket-bg", refRole: "base", gitRef: "main", command: "echo capture-basket" },
        { capture: "basket-bg", refRole: "head", gitRef: "HEAD", command: "echo capture-basket" },
      ]);
      expect(first.captures).toHaveLength(1);
      expect(first.captures[0]!.pairs).toHaveLength(1);
      expect(first.captures[0]!.pairs[0]!.baseUrl).toContain("pr-123/evidence/basket-bg/base");
      expect(first.captures[0]!.pairs[0]!.headUrl).toContain("pr-123/evidence/basket-bg/head");
      expect(first.prCommentUrl).toBe("https://github.com/o/r/pull/123#issuecomment-100");
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("<!-- agenthaul:evidence -->");

      // Running again upserts the same PR comment instead of creating a second one.
      const second = await runEvidence(config, ctx, {
        pr: 123,
        captures: ["basket-bg"],
        github: { repo: "o/r", token: "tok", fetch: mockFetch },
        commandRunner: runner,
        onProgress: () => {},
      });
      expect(second.prCommentUrl).toBe("https://github.com/o/r/pull/123#issuecomment-100");
      expect(comments).toHaveLength(1);

      // uploadOnly skips posting a PR comment.
      const uploadOnly = await runEvidence(config, ctx, {
        pr: 123,
        captures: ["basket-bg"],
        uploadOnly: true,
        github: { repo: "o/r", token: "tok", fetch: mockFetch },
        commandRunner: runner,
        onProgress: () => {},
      });
      expect(uploadOnly.prCommentUrl).toBeUndefined();
      expect(comments).toHaveLength(1);
    });
  });

  test("validateConfig rejects duplicate evidence capture names", () => {
    expect(() =>
      validateConfig({
        evidence: {
          captures: [
            { name: "dup", run: "echo 1" },
            { name: "dup", run: "echo 2" },
          ],
        },
      }),
    ).toThrow(/unique/);

    expect(() =>
      validateConfig({
        evidence: {
          captures: [
            { name: "a b", run: "echo 1" },
            { name: "a_b", run: "echo 2" },
          ],
        },
      }),
    ).toThrow(/unique after sink path normalization/);
  });

  test("pairedMarkdownTable escapes backticks in code spans and brackets in video link labels", () => {
    const md = pairedMarkdownTable([
      {
        name: "edge",
        pairs: [
          { name: "a`b.png", baseUrl: "https://example.test/b.png", headUrl: "https://example.test/h.png" },
          { name: "clip[1].mp4", headUrl: "https://example.test/clip.mp4" },
        ],
      },
    ]);
    expect(md).toContain("| ``a`b.png`` |");
    expect(md).toContain("[clip\\[1\\].mp4](https://example.test/clip.mp4)");
  });

  test("runEvidence preserves base output on shared/absolute outDir and isolates multiple captures", async () => {
    await withTempDir(async (dir) => {
      const sharedOut = join(dir, "shared-out");
      const sinkDir = join(dir, "published");
      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          outDir: sharedOut,
          captures: [
            { name: "cap-a", run: "true" },
            { name: "cap-b", run: "true" },
          ],
        },
      });
      const result = await runEvidence(config, makeCtx(dir), {
        commandRunner: ({ captureName, refRole, outDir }) => {
          writeFileSync(join(outDir, `${captureName}.png`), `${captureName}:${refRole}`);
        },
        onProgress: () => {},
      });
      expect(result.captures.map((c) => c.pairs.map((p) => p.name))).toEqual([["cap-a.png"], ["cap-b.png"]]);
      const baseBytes = readFileSync(result.captures[0]!.pairs[0]!.baseUrl!, "utf8");
      const headBytes = readFileSync(result.captures[0]!.pairs[0]!.headUrl!, "utf8");
      expect(baseBytes).toBe("cap-a:base");
      expect(headBytes).toBe("cap-a:head");
    });
  });

  test("runEvidence stops before side effects when AbortSignal is aborted", async () => {
    await withTempDir(async (dir) => {
      const controller = new AbortController();
      controller.abort(new Error("cancelled"));
      const config = defineConfig({
        evidence: { captures: [{ name: "smoke", run: "true" }] },
      });
      let ran = false;
      await expect(
        runEvidence(config, makeCtx(dir), {
          signal: controller.signal,
          commandRunner: () => {
            ran = true;
          },
          onProgress: () => {},
        }),
      ).rejects.toThrow(/cancelled/);
      expect(ran).toBe(false);
    });
  });

  test("MCP server registers agenthaul_evidence and agenthaul_publish for evidence-only configs", async () => {
    await withTempDir(async (dir) => {
      const config = defineConfig({
        evidence: {
          captures: [{ name: "smoke", run: "true" }],
        },
      });
      const server = createMcpServer(config, makeCtx(dir));
      const tools = (await listTools(server)).map((t) => t.name);
      expect(tools).toContain("agenthaul_evidence");
      expect(tools).toContain("agenthaul_publish");
    });
  });

  test("rejects empty or whitespace-only markers across commentOnPr, runEvidence, and CLI", async () => {
    await withTempDir(async (dir) => {
      await expect(
        commentOnPr(12, "body", { repo: "o/r", token: "tok", update: true, marker: "" }),
      ).rejects.toThrow(/marker must not be empty/i);
      await expect(
        commentOnPr(12, "body", { repo: "o/r", token: "tok", update: true, marker: "   " }),
      ).rejects.toThrow(/marker must not be empty/i);

      const config = defineConfig({
        evidence: { captures: [{ name: "smoke", run: "true" }] },
      });
      let ran = false;
      await expect(
        runEvidence(config, makeCtx(dir), {
          marker: "  ",
          commandRunner: () => {
            ran = true;
          },
          onProgress: () => {},
        }),
      ).rejects.toThrow(/marker must not be empty/i);
      expect(ran).toBe(false);

      const cfgPath = join(dir, "agenthaul.config.mjs");
      writeFileSync(cfgPath, `export default { evidence: { captures: [{ name: "smoke", run: "true" }] } };\n`);
      const mdPath = join(dir, "report.md");
      writeFileSync(mdPath, "hello\n");
      await expect(
        cliMain(["--config", cfgPath, "publish", "--pr", "1", "--update", "--marker", "", "--markdown-file", mdPath]),
      ).rejects.toThrow(/--marker must not be empty/i);
      await expect(
        cliMain(["--config", cfgPath, "evidence", "--pr", "1", "--marker", "   "]),
      ).rejects.toThrow(/--marker must not be empty/i);
    });
  });

  test("detects changed file contents in configured outDir when size and mtime stay unchanged", async () => {
    await withTempDir(async (dir) => {
      const outDir = join(dir, "shared-out");
      const sinkDir = join(dir, "published");
      mkdirSync(outDir, { recursive: true });
      const target = join(outDir, "screen.png");
      writeFileSync(target, "aaa");
      const originalStat = statSync(target);

      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          outDir,
          captures: [{ name: "same-meta", run: "true" }],
        },
      });

      const result = await runEvidence(config, makeCtx(dir), {
        commandRunner: ({ refRole, outDir: captureOut }) => {
          const file = join(captureOut, "screen.png");
          writeFileSync(file, refRole === "base" ? "bbb" : "ccc");
          utimesSync(file, originalStat.atime, originalStat.mtime);
        },
        onProgress: () => {},
      });

      expect(result.captures[0]!.pairs).toHaveLength(1);
      expect(readFileSync(result.captures[0]!.pairs[0]!.baseUrl!, "utf8")).toBe("bbb");
      expect(readFileSync(result.captures[0]!.pairs[0]!.headUrl!, "utf8")).toBe("ccc");
    });
  });

  test("propagates AbortSignal across artifact uploads without starting subsequent writes", async () => {
    await withTempDir(async (dir) => {
      const controller = new AbortController();
      const putPaths: string[] = [];
      const sink: Sink = {
        name: "abort-sink",
        async put(path) {
          putPaths.push(path);
          if (putPaths.length === 1) {
            controller.abort(new Error("upload-cancelled"));
          }
          return { url: `https://example.test/${path}` };
        },
      };
      const config = defineConfig({
        sinks: { default: sink },
        evidence: {
          baseRef: "main",
          captures: [{ name: "upload-abort", run: "true" }],
        },
      });

      await expect(
        runEvidence(config, makeCtx(dir), {
          signal: controller.signal,
          commandRunner: ({ outDir, refRole }) => {
            writeFileSync(join(outDir, "screen.png"), `img-${refRole}`);
          },
          onProgress: () => {},
        }),
      ).rejects.toThrow(/upload-cancelled/);

      expect(putPaths).toHaveLength(1);
      expect(putPaths[0]).toContain("/base/");
    });
  });

  test("secret-scans upload prefix, capture names, and staged filenames before any sink write", async () => {
    await withTempDir(async (dir) => {
      const fakeToken = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
      const uploads: string[] = [];
      const trackingSink: Sink = {
        name: "tracking",
        async put(path) {
          uploads.push(path);
          return { url: `https://example.test/${path}` };
        },
      };

      const cleanConfig = defineConfig({
        sinks: { default: trackingSink },
        evidence: {
          baseRef: "main",
          captures: [
            { name: "cap-1", run: "true" },
            { name: "cap-2", run: "true" },
          ],
        },
      });

      // Secret in upload prefix
      await expect(
        runEvidence(cleanConfig, makeCtx(dir), {
          prefix: `pr-1/${fakeToken}`,
          commandRunner: ({ outDir }) => writeFileSync(join(outDir, "a.png"), "ok"),
          onProgress: () => {},
        }),
      ).rejects.toThrow(/secret/i);
      expect(uploads).toHaveLength(0);

      // Secret in capture name
      const badNameConfig = defineConfig({
        sinks: { default: trackingSink },
        evidence: {
          baseRef: "main",
          captures: [{ name: `cap-${fakeToken}`, run: "true" }],
        },
      });
      await expect(
        runEvidence(badNameConfig, makeCtx(dir), {
          commandRunner: ({ outDir }) => writeFileSync(join(outDir, "a.png"), "ok"),
          onProgress: () => {},
        }),
      ).rejects.toThrow(/secret/i);
      expect(uploads).toHaveLength(0);

      // Secret in staged relative filename of capture 2 blocks capture 1 from uploading too
      await expect(
        runEvidence(cleanConfig, makeCtx(dir), {
          commandRunner: ({ captureName, outDir }) => {
            const filename = captureName === "cap-2" ? `shot-${fakeToken}.png` : "clean.png";
            writeFileSync(join(outDir, filename), "ok");
          },
          onProgress: () => {},
        }),
      ).rejects.toThrow(/secret/i);
      expect(uploads).toHaveLength(0);
    });
  });

  test("resolves relative refs and annotated tags once in original repo and pins PR artifact commitOid", async () => {
    await withTempDir(async (dir) => {
      const runGit = (...args: string[]) => {
        const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        return res.stdout.trim();
      };
      runGit("init", "-b", "main");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "user.name", "Test");

      writeFileSync(join(dir, "state.txt"), "commit-1\n");
      runGit("add", "state.txt");
      runGit("commit", "-m", "commit 1");
      const sha1 = runGit("rev-parse", "HEAD");
      runGit("tag", "-a", "v1", "-m", "release v1");

      writeFileSync(join(dir, "state.txt"), "commit-2\n");
      runGit("add", "state.txt");
      runGit("commit", "-m", "commit 2");
      const sha2 = runGit("rev-parse", "HEAD");

      writeFileSync(join(dir, "state.txt"), "commit-3\n");
      runGit("add", "state.txt");
      runGit("commit", "-m", "commit 3");

      const publishedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/pulls/77")) {
          return new Response(
            JSON.stringify({ head: { sha: "ffffffffffffffffffffffffffffffffffffffff" }, base: { repo: { id: 99 } } }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.includes("/attachment-uploads")) {
          return new Response(JSON.stringify({ upload_token: "tok" }), { status: 200 });
        }
        if (method === "POST" && url.includes("/user-attachments/assets")) {
          return new Response(JSON.stringify({ url: "https://github.com/user-attachments/assets/abc" }), { status: 201 });
        }
        if (method === "PUT" && url.includes("/pulls/77/artifacts/")) {
          publishedBodies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
          return new Response(
            JSON.stringify({ number: 5, name: "Evidence", html_url: "https://github.com/o/r/pull/77/artifacts/5" }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const config = defineConfig({
        sinks: { default: githubPrArtifactSink({ repo: "o/r", token: "tok", fetch: mockFetch }) },
        evidence: {
          captures: [
            {
              name: "git-ref-check",
              run: 'cat state.txt > "$AGENTHAUL_EVIDENCE_OUT/state.png"',
            },
          ],
        },
      });

      const result = await runEvidence(config, makeCtx(dir), {
        pr: 77,
        baseRef: "v1",
        headRef: "HEAD~1",
        onProgress: () => {},
      });

      expect(result.manifest.baseCommitSha).toBe(sha1);
      expect(result.manifest.commitSha).toBe(sha2);
      expect(publishedBodies).toHaveLength(1);
      expect(publishedBodies[0]!.body.commit_oid).toBe(sha2);
    });
  });

  test("leaves PR artifact explicitly unassociated when head commit SHA cannot be resolved", async () => {
    await withTempDir(async (dir) => {
      const publishedBodies: Array<Record<string, unknown>> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/pulls/88")) {
          return new Response(
            JSON.stringify({ head: { sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }, base: { repo: { id: 99 } } }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.includes("/attachment-uploads")) {
          return new Response(JSON.stringify({ upload_token: "tok" }), { status: 200 });
        }
        if (method === "POST" && url.includes("/user-attachments/assets")) {
          return new Response(JSON.stringify({ url: "https://github.com/user-attachments/assets/xyz" }), { status: 201 });
        }
        if (method === "PUT" && url.includes("/pulls/88/artifacts/")) {
          publishedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(
            JSON.stringify({ number: 6, name: "Evidence", html_url: "https://github.com/o/r/pull/88/artifacts/6" }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const config = defineConfig({
        sinks: { default: githubPrArtifactSink({ repo: "o/r", token: "tok", fetch: mockFetch }) },
        evidence: {
          baseRef: "main",
          captures: [{ name: "non-git", run: "true" }],
        },
      });

      await runEvidence(config, makeCtx(dir), {
        pr: 88,
        commandRunner: ({ outDir, refRole }) => writeFileSync(join(outDir, "a.png"), refRole),
        onProgress: () => {},
      });

      expect(publishedBodies).toHaveLength(1);
      expect(publishedBodies[0]!.commit_oid).toBeUndefined();
    });
  });

  test("cancels compound capture process tree and escalates SIGKILL for SIGTERM-ignoring children", async () => {
    await withTempDir(async (dir) => {
      const runGit = (...args: string[]) => {
        const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      };
      runGit("init", "-b", "main");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "user.name", "Test");
      writeFileSync(join(dir, "f.txt"), "1\n");
      runGit("add", "f.txt");
      runGit("commit", "-m", "init");

      // 1) Compound command: child process must be terminated with its process group and never write leaked file.
      const leakFile = join(dir, "leaked.txt");
      const config1 = defineConfig({
        evidence: {
          baseRef: "main",
          captures: [
            {
              name: "compound",
              run: `sh -c 'sleep 0.4 && echo leaked > ${JSON.stringify(leakFile)}' && true`,
            },
          ],
        },
      });
      const ctrl1 = new AbortController();
      setTimeout(() => ctrl1.abort(new Error("abort-compound")), 80);
      const start1 = Date.now();
      await expect(
        runEvidence(config1, makeCtx(dir), { signal: ctrl1.signal, onProgress: () => {} }),
      ).rejects.toThrow(/abort-compound/);
      expect(Date.now() - start1).toBeLessThan(1_500);
      await new Promise((r) => setTimeout(r, 450));
      expect(existsSync(leakFile)).toBe(false);

      // 2) SIGTERM-ignoring child: bounded SIGKILL escalation settles cleanly.
      const config2 = defineConfig({
        evidence: {
          baseRef: "main",
          captures: [
            {
              name: "stubborn",
              run: `trap '' TERM; sleep 10`,
            },
          ],
        },
      });
      const ctrl2 = new AbortController();
      setTimeout(() => ctrl2.abort(new Error("abort-stubborn")), 80);
      const start2 = Date.now();
      await expect(
        runEvidence(config2, makeCtx(dir), { signal: ctrl2.signal, onProgress: () => {} }),
      ).rejects.toThrow(/abort-stubborn/);
      expect(Date.now() - start2).toBeLessThan(3_000);

      // 3) SIGTERM-ignoring descendant with redirected stdout/stderr outliving Bash:
      //    escalation must remain effective until the process group terminates.
      const readyFile = join(dir, "redirected-ready.txt");
      const redirectedLeak = join(dir, "redirected-leaked.txt");
      const config3 = defineConfig({
        evidence: {
          baseRef: "main",
          captures: [
            {
              name: "stubborn-redirected",
              run: `sh -c 'trap "" TERM; echo ready > ${JSON.stringify(readyFile)}; sleep 0.6; echo leaked > ${JSON.stringify(redirectedLeak)}' >/dev/null 2>&1 & wait`,
            },
          ],
        },
      });
      const ctrl3 = new AbortController();
      const pollReady = setInterval(() => {
        if (existsSync(readyFile)) {
          clearInterval(pollReady);
          ctrl3.abort(new Error("abort-redirected"));
        }
      }, 10);
      try {
        const start3 = Date.now();
        await expect(
          runEvidence(config3, makeCtx(dir), { signal: ctrl3.signal, onProgress: () => {} }),
        ).rejects.toThrow(/abort-redirected/);
        expect(Date.now() - start3).toBeLessThan(3_000);
      } finally {
        clearInterval(pollReady);
      }
      await new Promise((r) => setTimeout(r, 700));
      expect(existsSync(redirectedLeak)).toBe(false);

      // 4) Standalone process with no other open handles must stay alive until SIGKILL finishes.
      const standaloneReady = join(dir, "standalone-ready.txt");
      const standaloneLeak = join(dir, "standalone-leaked.txt");
      const standaloneScript = join(dir, "run-abort.ts");
      const indexUrl = new URL("../src/index.ts", import.meta.url).href;
      writeFileSync(
        standaloneScript,
        `import { existsSync } from "node:fs";
import { defineConfig, makeCtx, runEvidence } from ${JSON.stringify(indexUrl)};
const ctrl = new AbortController();
const poll = setInterval(() => {
  if (existsSync(${JSON.stringify(standaloneReady)})) {
    clearInterval(poll);
    ctrl.abort(new Error("abort-standalone"));
  }
}, 10);
try {
  await runEvidence(
    defineConfig({
      evidence: {
        baseRef: "main",
        captures: [{
          name: "standalone-redirected",
          run: ${JSON.stringify(`sh -c 'trap "" TERM; echo ready > ${JSON.stringify(standaloneReady)}; sleep 0.6; echo leaked > ${JSON.stringify(standaloneLeak)}' >/dev/null 2>&1 & wait`)},
        }],
      },
    }),
    makeCtx(${JSON.stringify(dir)}),
    { signal: ctrl.signal, onProgress: () => {} },
  );
} catch (err) {
  console.log("CAUGHT:" + (err instanceof Error ? err.message : String(err)));
}
`,
      );
      const standaloneRes = spawnSync(process.execPath, [standaloneScript], {
        cwd: dir,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(standaloneRes.status).toBe(0);
      expect(standaloneRes.stdout).toContain("CAUGHT:abort-standalone");
      await new Promise((r) => setTimeout(r, 700));
      expect(existsSync(standaloneLeak)).toBe(false);
    });
  });
});
