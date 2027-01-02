import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectEvidenceFiles,
  defineConfig,
  localSink,
  makeCtx,
  pairByFilename,
  pairedMarkdownTable,
  runEvidence,
  validateConfig,
} from "../src/index.js";
import { parseArgs } from "../src/cli.js";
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
      expect(first.prefix).toMatch(/^pr-123\/evidence\/[0-9a-f-]+$/);
      expect(first.captures[0]!.pairs[0]!.baseUrl).toContain(`${first.prefix}/basket-bg/base`);
      expect(first.captures[0]!.pairs[0]!.headUrl).toContain(`${first.prefix}/basket-bg/head`);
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

  test("CLI parseArgs accepts evidence flags and publish --update/--marker, and validateConfig rejects unknown evidence keys", () => {
    const ev = parseArgs([
      "evidence",
      "--pr", "123",
      "--capture", "basket-bg",
      "--capture", "checkout",
      "--base", "origin/main",
      "--head", "HEAD",
      "--sink", "default",
      "--title", "Evidence",
      "--marker", "<!-- custom -->",
      "--prefix", "pr-123/ev",
      "--upload-only",
      "--json",
    ]);
    expect(ev.positional).toEqual(["evidence"]);
    expect(ev.flags.get("capture")).toEqual(["basket-bg", "checkout"]);
    expect(ev.flags.get("upload-only")).toEqual(["true"]);
    expect(ev.flags.get("json")).toEqual(["true"]);

    const pub = parseArgs([
      "publish",
      "--pr", "123",
      "--update",
      "--marker", "<!-- my-evidence -->",
      "--markdown-file", "report.md",
    ]);
    expect(pub.flags.get("update")).toEqual(["true"]);
    expect(pub.flags.get("marker")).toEqual(["<!-- my-evidence -->"]);

    expect(() =>
      validateConfig({
        evidence: {
          captures: [{ name: "smoke", run: "true", unknownKey: true }],
        },
      }),
    ).toThrow(/Unrecognized key/i);
  });

  test("runEvidence assigns a unique upload namespace per run so rapid runs never overwrite earlier uploads", async () => {
    await withTempDir(async (dir) => {
      const sinkDir = join(dir, "published");
      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          captures: [{ name: "basket", run: "true" }],
        },
      });
      let runNumber = 0;
      const runner = ({ refRole, outDir }: { refRole: "base" | "head"; outDir: string }) => {
        writeFileSync(join(outDir, "screen.png"), `run-${runNumber}-${refRole}`);
      };

      runNumber = 1;
      const first = await runEvidence(config, makeCtx(dir), {
        prefix: "pr-96/evidence",
        commandRunner: runner,
        onProgress: () => {},
      });
      runNumber = 2;
      const second = await runEvidence(config, makeCtx(dir), {
        prefix: "pr-96/evidence",
        commandRunner: runner,
        onProgress: () => {},
      });

      expect(first.prefix).not.toBe(second.prefix);
      expect(first.captures[0]!.pairs[0]!.baseUrl).not.toBe(second.captures[0]!.pairs[0]!.baseUrl);
      expect(first.captures[0]!.pairs[0]!.headUrl).not.toBe(second.captures[0]!.pairs[0]!.headUrl);
      expect(readFileSync(first.captures[0]!.pairs[0]!.baseUrl!, "utf8")).toBe("run-1-base");
      expect(readFileSync(first.captures[0]!.pairs[0]!.headUrl!, "utf8")).toBe("run-1-head");
      expect(readFileSync(second.captures[0]!.pairs[0]!.baseUrl!, "utf8")).toBe("run-2-base");
      expect(readFileSync(second.captures[0]!.pairs[0]!.headUrl!, "utf8")).toBe("run-2-head");
    });
  });

  test("runEvidence forwards config.sync.secretScan settings to both base and head uploads", async () => {
    await withTempDir(async (dir) => {
      const sinkDir = join(dir, "published");
      const synthToken = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>${synthToken}</text></svg>`;
      const runner = ({ outDir }: { outDir: string }) => {
        writeFileSync(join(outDir, "diagram.svg"), svg);
      };

      // Default scanning rejects secret-bearing SVG captures.
      const defaultConfig = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        sync: { secretScan: { gitleaks: "never" } },
        evidence: { baseRef: "main", captures: [{ name: "svg-cap", run: "true" }] },
      });
      await expect(
        runEvidence(defaultConfig, makeCtx(dir), { commandRunner: runner, onProgress: () => {} }),
      ).rejects.toThrow(/github-token/);

      // Configured allowPatterns exception permits both base and head SVG uploads.
      const allowedConfig = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        sync: { secretScan: { gitleaks: "never", allowPatterns: [synthToken] } },
        evidence: { baseRef: "main", captures: [{ name: "svg-cap", run: "true" }] },
      });
      const allowed = await runEvidence(allowedConfig, makeCtx(dir), { commandRunner: runner, onProgress: () => {} });
      expect(allowed.captures[0]!.pairs[0]!.baseUrl).toBeDefined();
      expect(allowed.captures[0]!.pairs[0]!.headUrl).toBeDefined();

      // secretScan: false also reaches both uploads.
      const disabledConfig = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        sync: { secretScan: false },
        evidence: { baseRef: "main", captures: [{ name: "svg-cap", run: "true" }] },
      });
      const disabled = await runEvidence(disabledConfig, makeCtx(dir), { commandRunner: runner, onProgress: () => {} });
      expect(disabled.captures[0]!.pairs[0]!.baseUrl).toBeDefined();
      expect(disabled.captures[0]!.pairs[0]!.headUrl).toBeDefined();
    });
  });

  test("runEvidence paginates past 100 PR comments before creating a new evidence comment", async () => {
    await withTempDir(async (dir) => {
      const sinkDir = join(dir, "published");
      const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `comment ${i + 1}` }));
      const page2 = [{ id: 101, body: "old evidence\n<!-- agenthaul:evidence -->" }];
      let patchedId: number | undefined;
      let posted = false;

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/issues/123/comments")) {
          const page = Number(new URL(url).searchParams.get("page") ?? "1");
          return new Response(JSON.stringify(page === 1 ? page1 : page === 2 ? page2 : []), { status: 200 });
        }
        if (method === "PATCH" && url.includes("/issues/comments/")) {
          patchedId = Number(url.split("/").pop());
          return new Response(JSON.stringify({ html_url: `https://github.com/o/r/pull/123#issuecomment-${patchedId}` }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/issues/123/comments")) {
          posted = true;
          return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/123#issuecomment-999" }), { status: 201 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: { baseRef: "main", captures: [{ name: "cap", run: "true" }] },
      });
      const res = await runEvidence(config, makeCtx(dir), {
        pr: 123,
        github: { repo: "o/r", token: "tok", fetch: mockFetch },
        commandRunner: ({ outDir }) => writeFileSync(join(outDir, "shot.png"), "png"),
        onProgress: () => {},
      });
      expect(patchedId).toBe(101);
      expect(posted).toBe(false);
      expect(res.prCommentUrl).toBe("https://github.com/o/r/pull/123#issuecomment-101");
    });
  });
});
