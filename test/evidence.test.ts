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
import { connectMcp, listTools } from "./helpers.js";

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

  test("rejects whitespace-only capture names in validateConfig and runEvidence before side effects", async () => {
    expect(() =>
      validateConfig({
        evidence: {
          captures: [{ name: "   ", run: "echo 1" }],
        },
      }),
    ).toThrow(/evidence\.captures\.0\.name/);

    await withTempDir(async (dir) => {
      let ran = false;
      await expect(
        runEvidence(
          defineConfig({ evidence: { captures: [{ name: "   ", run: "echo 1" }] } }),
          makeCtx(dir),
          {
            commandRunner: () => {
              ran = true;
            },
            onProgress: () => {},
          },
        ),
      ).rejects.toThrow(/capture name must not be empty/i);
      expect(ran).toBe(false);
    });
  });

  test("redacts forwarded credentials and secret patterns from failed capture diagnostics", async () => {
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

      const syntheticSecret = "my-super-synthetic-forwarded-secret-9988";
      writeFileSync(join(dir, ".env.local"), `CUSTOM_CRED_VALUE=${syntheticSecret}\n`);
      const config = defineConfig({
        evidence: {
          baseRef: "main",
          forwardEnv: ["CUSTOM_CRED_VALUE"],
          captures: [
            {
              name: "fail-cred",
              run: 'echo "capture boom: $CUSTOM_CRED_VALUE" >&2; exit 2',
            },
          ],
        },
      });

      let caught = "";
      try {
        await runEvidence(config, makeCtx(dir), { onProgress: () => {} });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toContain("exit code 2");
      expect(caught).toContain("[redacted]");
      expect(caught).not.toContain(syntheticSecret);

      // Secret patterns not in env (e.g. Slack token) are also suppressed/redacted.
      const fakeSlack = ["xoxb", "1234567890", "abcdefghijklmno"].join("-");
      const config2 = defineConfig({
        evidence: {
          baseRef: "main",
          captures: [
            {
              name: "fail-pattern",
              run: `echo "leaked ${fakeSlack}" >&2; exit 3`,
            },
          ],
        },
      });
      let caught2 = "";
      try {
        await runEvidence(config2, makeCtx(dir), { onProgress: () => {} });
      } catch (err) {
        caught2 = err instanceof Error ? err.message : String(err);
      }
      expect(caught2).toContain("exit code 3");
      expect(caught2).not.toContain(fakeSlack);

      // Short (<4 chars) and literal ("true") forwarded credentials are also never leaked.
      writeFileSync(join(dir, ".env.local"), "SHORT_PIN=x9\nBOOL_CRED=true\n");
      const config3 = defineConfig({
        evidence: {
          baseRef: "main",
          forwardEnv: ["SHORT_PIN", "BOOL_CRED"],
          captures: [
            {
              name: "fail-short",
              run: 'echo "pin=$SHORT_PIN" >&2; exit 4',
            },
            {
              name: "fail-bool",
              run: 'echo "flag=$BOOL_CRED" >&2; exit 5',
            },
          ],
        },
      });
      let caught3 = "";
      try {
        await runEvidence(config3, makeCtx(dir), { captures: ["fail-short"], onProgress: () => {} });
      } catch (err) {
        caught3 = err instanceof Error ? err.message : String(err);
      }
      expect(caught3).toContain("exit code 4");
      expect(caught3).not.toContain("x9");

      let caught4 = "";
      try {
        await runEvidence(config3, makeCtx(dir), { captures: ["fail-bool"], onProgress: () => {} });
      } catch (err) {
        caught4 = err instanceof Error ? err.message : String(err);
      }
      expect(caught4).toContain("exit code 5");
      expect(caught4).not.toContain("true");

      // Long forwarded credentials (>8,192 chars) are also redacted before tail truncation.
      const longSecret = `longcred_${"a1b2c3d4".repeat(1200)}_end`;
      writeFileSync(join(dir, ".env.local"), `LONG_CRED=${longSecret}\n`);
      const config4 = defineConfig({
        evidence: {
          baseRef: "main",
          forwardEnv: ["LONG_CRED"],
          captures: [
            {
              name: "fail-long",
              run: 'printf "boom: %s\\n" "$LONG_CRED" >&2; exit 6',
            },
          ],
        },
      });
      let caught5 = "";
      try {
        await runEvidence(config4, makeCtx(dir), { onProgress: () => {} });
      } catch (err) {
        caught5 = err instanceof Error ? err.message : String(err);
      }
      expect(caught5).toContain("exit code 6");
      expect(caught5).toContain("[redacted]");
      expect(caught5).not.toContain(longSecret.slice(-100));
    });
  });

  test("detects identical-byte timestamp-preserving head rewrites in a shared outDir while preserving caller files", async () => {
    await withTempDir(async (dir) => {
      const sharedOut = join(dir, "shared-out");
      const fixtureDir = join(dir, "fixture");
      const sinkDir = join(dir, "published");
      mkdirSync(sharedOut, { recursive: true });
      mkdirSync(fixtureDir, { recursive: true });

      const callerFile = join(sharedOut, "screen.png");
      writeFileSync(callerFile, "caller-original");
      const callerTime = new Date("2025-01-01T00:00:00.000Z");
      utimesSync(callerFile, callerTime, callerTime);

      const fixtureTime = new Date("2026-06-01T12:00:00.000Z");
      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          outDir: sharedOut,
          captures: [{ name: "shared-rewrite", run: "true" }],
        },
      });

      const result = await runEvidence(config, makeCtx(dir), {
        commandRunner: ({ outDir }) => {
          const target = join(outDir, "screen.png");
          writeFileSync(target, "identical-captured-bytes");
          utimesSync(target, fixtureTime, fixtureTime);
        },
        onProgress: () => {},
      });

      expect(result.captures[0]!.pairs).toHaveLength(1);
      const pair = result.captures[0]!.pairs[0]!;
      expect(pair.baseUrl).toBeDefined();
      expect(pair.headUrl).toBeDefined();
      expect(readFileSync(pair.baseUrl!, "utf8")).toBe("identical-captured-bytes");
      expect(readFileSync(pair.headUrl!, "utf8")).toBe("identical-captured-bytes");
      // Caller-owned pre-existing file must be restored intact.
      expect(readFileSync(callerFile, "utf8")).toBe("caller-original");
    });
  });

  test("marks dirty live working tree in manifest/report and omits PR artifact commit_oid while ignoring capture outDir", async () => {
    await withTempDir(async (dir) => {
      const runGit = (...args: string[]) => {
        const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        return res.stdout.trim();
      };
      runGit("init", "-b", "main");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "user.name", "Test");
      writeFileSync(join(dir, ".gitignore"), "ignored-out/\n");
      writeFileSync(join(dir, "app.txt"), "v1\n");
      mkdirSync(join(dir, "evidence-out"), { recursive: true });
      writeFileSync(join(dir, "evidence-out", "tracked.ts"), "export const v = 1;\n");
      runGit("add", ".gitignore", "app.txt", "evidence-out/tracked.ts");
      runGit("commit", "-m", "init");
      const headSha = runGit("rev-parse", "HEAD");

      const publishedBodies: Array<Record<string, unknown>> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/pulls/91")) {
          return new Response(
            JSON.stringify({ head: { sha: headSha }, base: { repo: { id: 99 } } }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.includes("/attachment-uploads")) {
          return new Response(JSON.stringify({ upload_token: "tok" }), { status: 200 });
        }
        if (method === "POST" && url.includes("/user-attachments/assets")) {
          return new Response(JSON.stringify({ url: "https://github.com/user-attachments/assets/dirty" }), { status: 201 });
        }
        if (method === "PUT" && url.includes("/pulls/91/artifacts/")) {
          publishedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(
            JSON.stringify({ number: 7, name: "Evidence", html_url: "https://github.com/o/r/pull/91/artifacts/7" }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const config = defineConfig({
        sinks: { default: githubPrArtifactSink({ repo: "o/r", token: "tok", fetch: mockFetch }) },
        evidence: {
          baseRef: "main",
          outDir: "evidence-out",
          captures: [{ name: "dirty-check", run: 'cat app.txt > "$AGENTHAUL_EVIDENCE_OUT/app.png"' }],
        },
      });

      // Clean checkout (including gitignored generated output) stays attributed to HEAD.
      mkdirSync(join(dir, "ignored-out"), { recursive: true });
      writeFileSync(join(dir, "ignored-out", "stale.png"), "generated\n");
      const cleanRes = await runEvidence(config, makeCtx(dir), { pr: 91, onProgress: () => {} });
      expect(cleanRes.manifest.dirty).toBeUndefined();
      expect(cleanRes.manifest.commitSha).toBe(headSha);
      expect(publishedBodies[0]!.commit_oid).toBe(headSha);

      // Untracked source image inside a non-gitignored outDir MUST mark the run dirty and omit commit_oid.
      const imageInOutDir = join(dir, "evidence-out", "logo.png");
      writeFileSync(imageInOutDir, "untracked-asset\n");
      const dirtyImageRes = await runEvidence(config, makeCtx(dir), { pr: 91, onProgress: () => {} });
      expect(dirtyImageRes.manifest.dirty).toBe(true);
      expect(dirtyImageRes.manifest.commitSha).toBe(`${headSha}-dirty`);
      expect(publishedBodies[1]!.commit_oid).toBeUndefined();
      rmSync(imageInOutDir, { force: true });

      // Untracked source file inside configured outDir MUST still mark the run dirty and omit commit_oid.
      const sourceInOutDir = join(dir, "evidence-out", "helper.ts");
      writeFileSync(sourceInOutDir, "export const y = 2;\n");
      const dirtyInOutDirRes = await runEvidence(config, makeCtx(dir), { pr: 91, onProgress: () => {} });
      expect(dirtyInOutDirRes.manifest.dirty).toBe(true);
      expect(dirtyInOutDirRes.manifest.commitSha).toBe(`${headSha}-dirty`);
      expect(publishedBodies[2]!.commit_oid).toBeUndefined();
      rmSync(sourceInOutDir, { force: true });

      // Modified tracked source file inside configured outDir MUST mark the run dirty.
      writeFileSync(join(dir, "evidence-out", "tracked.ts"), "export const v = 2;\n");
      const dirtyTrackedRes = await runEvidence(config, makeCtx(dir), { pr: 91, onProgress: () => {} });
      expect(dirtyTrackedRes.manifest.dirty).toBe(true);
      expect(dirtyTrackedRes.manifest.commitSha).toBe(`${headSha}-dirty`);
      expect(publishedBodies[3]!.commit_oid).toBeUndefined();
      writeFileSync(join(dir, "evidence-out", "tracked.ts"), "export const v = 1;\n");

      // Untracked source file outside outDir MUST mark the run dirty and omit commit_oid.
      writeFileSync(join(dir, "new-source.ts"), "export const x = 1;\n");
      const dirtyRes = await runEvidence(config, makeCtx(dir), { pr: 91, onProgress: () => {} });
      expect(dirtyRes.manifest.dirty).toBe(true);
      expect(dirtyRes.manifest.commitSha).toBe(`${headSha}-dirty`);
      expect(dirtyRes.markdown).toContain("uncommitted working-tree changes");
      expect(dirtyRes.markdown).toContain(`${headSha.slice(0, 7)}-dirty`);
      expect(publishedBodies[4]!.commit_oid).toBeUndefined();
    });
  });

  test("scans manifest metadata before manifestOut and in uploadOnly mode while honoring allow rules", async () => {
    await withTempDir(async (dir) => {
      const fakeToken = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
      const sinkDir = join(dir, "published");
      const manifestOut = join(dir, "out", "manifest.json");
      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          captures: [{ name: "cmd-secret", run: `echo ${fakeToken}` }],
        },
      });

      await expect(
        runEvidence(config, makeCtx(dir), {
          uploadOnly: true,
          manifestOut,
          commandRunner: ({ outDir, refRole }) => writeFileSync(join(outDir, "a.png"), refRole),
          onProgress: () => {},
        }),
      ).rejects.toThrow(/secret/i);
      expect(existsSync(manifestOut)).toBe(false);

      // Explicitly allowing the rule lets uploadOnly + manifestOut succeed.
      const allowed = await runEvidence(config, makeCtx(dir), {
        uploadOnly: true,
        manifestOut,
        sync: { secretScan: { allowRules: ["github-token"] } },
        commandRunner: ({ outDir, refRole }) => writeFileSync(join(outDir, "a.png"), refRole),
        onProgress: () => {},
      });
      expect(allowed.manifestPath).toBe(manifestOut);
      expect(existsSync(manifestOut)).toBe(true);
    });
  });

  test("secret-scans upsert markers across commentOnPr, runEvidence, CLI publish, and MCP publish", async () => {
    await withTempDir(async (dir) => {
      const fakeToken = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
      const secretMarker = `<!-- marker:${fakeToken} -->`;

      // commentOnPr rejects secret marker by default and allows when secretScan is disabled.
      await expect(
        commentOnPr(12, "clean body", { repo: "o/r", token: "tok", update: true, marker: secretMarker }),
      ).rejects.toThrow(/secret/i);

      let postedBody = "";
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/comments")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === "POST" && url.includes("/comments")) {
          postedBody = (JSON.parse(String(init?.body)) as { body: string }).body;
          return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/12#issuecomment-1" }), { status: 201 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const url = await commentOnPr(12, "clean body", {
        repo: "o/r",
        token: "tok",
        fetch: mockFetch,
        update: true,
        marker: secretMarker,
        sync: { secretScan: false },
      });
      expect(url).toContain("issuecomment-1");
      expect(postedBody).toContain(secretMarker);

      // runEvidence rejects secret marker before executing captures.
      let ran = false;
      const evConfig = defineConfig({
        sinks: { default: localSink({ dir: join(dir, "published") }) },
        evidence: { baseRef: "main", captures: [{ name: "smoke", run: "true" }] },
      });
      await expect(
        runEvidence(evConfig, makeCtx(dir), {
          pr: 12,
          marker: secretMarker,
          commandRunner: () => {
            ran = true;
          },
          onProgress: () => {},
        }),
      ).rejects.toThrow(/secret/i);
      expect(ran).toBe(false);

      // CLI publish (--markdown-file and file upload) rejects secret marker.
      const cfgPath = join(dir, "agenthaul.config.mjs");
      writeFileSync(cfgPath, `export default { evidence: { captures: [{ name: "smoke", run: "true" }] } };\n`);
      const mdPath = join(dir, "report.md");
      writeFileSync(mdPath, "clean markdown\n");
      const pngPath = join(dir, "shot.png");
      writeFileSync(pngPath, "png");
      await expect(
        cliMain(["--config", cfgPath, "publish", "--pr", "1", "--update", "--marker", secretMarker, "--markdown-file", mdPath]),
      ).rejects.toThrow(/secret/i);
      await expect(
        cliMain(["--config", cfgPath, "publish", "--pr", "1", "--update", "--marker", secretMarker, pngPath]),
      ).rejects.toThrow(/secret/i);

      // MCP agenthaul_publish rejects secret marker (and honors publish.secretScan allow rules).
      const mcpServer = createMcpServer(evConfig, makeCtx(dir), {
        github: { repo: "o/r", token: "tok", fetch: mockFetch },
      });
      const mcpClient = await connectMcp(mcpServer);
      try {
        const mcpRes = await mcpClient.callTool({
          name: "agenthaul_publish",
          arguments: {
            pr: 12,
            markdown: "clean body",
            updateComment: true,
            marker: secretMarker,
          },
        });
        expect(mcpRes.isError).toBe(true);
        const text = (mcpRes.content as Array<{ text?: string }>)[0]?.text ?? "";
        expect(text).toMatch(/secret/i);
      } finally {
        await mcpClient.close();
      }

      const allowedServer = createMcpServer(
        defineConfig({
          ...evConfig,
          publish: { secretScan: { allowRules: ["github-token"] } },
        }),
        makeCtx(dir),
        { github: { repo: "o/r", token: "tok", fetch: mockFetch } },
      );
      const allowedClient = await connectMcp(allowedServer);
      try {
        const allowedRes = await allowedClient.callTool({
          name: "agenthaul_publish",
          arguments: {
            pr: 12,
            markdown: "clean body",
            updateComment: true,
            marker: secretMarker,
          },
        });
        expect(allowedRes.isError).toBeFalsy();
      } finally {
        await allowedClient.close();
      }
    });
  });

  test("deduplicates repeated requested capture names while preserving first occurrence order", async () => {
    await withTempDir(async (dir) => {
      const sinkDir = join(dir, "published");
      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          captures: [
            { name: "alpha", run: "true" },
            { name: "beta", run: "true" },
          ],
        },
      });
      const ran: string[] = [];
      const result = await runEvidence(config, makeCtx(dir), {
        captures: ["beta", "alpha", "beta", "alpha"],
        commandRunner: ({ captureName, refRole, outDir }) => {
          ran.push(`${captureName}:${refRole}`);
          writeFileSync(join(outDir, "shot.png"), `${captureName}:${refRole}`);
        },
        onProgress: () => {},
      });

      expect(ran).toEqual(["beta:base", "beta:head", "alpha:base", "alpha:head"]);
      expect(result.captures.map((c) => c.name)).toEqual(["beta", "alpha"]);
      expect(result.manifest.captures.map((c) => c.captureName)).toEqual(["beta", "alpha"]);
    });
  });
});
