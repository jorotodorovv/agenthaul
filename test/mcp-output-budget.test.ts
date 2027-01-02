import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defineTool, makeCtx, type AgenthaulConfig } from "../src/config.js";
import type { BatchRunner } from "../src/core/runner.js";
import { main } from "../src/cli.js";
import { gateway } from "../src/mcp/gateway.js";
import {
  capActOutputs,
  capLogFile,
  capLogTail,
  capLogcatResult,
  createLogCapture,
  InlineMediaTracker,
  measureToolList,
  parsePngDimensions,
  parseToolsetProfile,
  resolveOutputBudget,
  MCP_TOOLSET_ENV,
} from "../src/mcp/output.js";
import { ProgressCardTracker } from "../src/mcp/progress-card.js";
import { createMcpServer, type McpToolResult } from "../src/mcp/server.js";
import { localSink } from "../src/sinks/index.js";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { connectMcp, FAKE_PNG, fakePhoneProvider, gitRepo, listTools, localProvider, tempDir } from "./helpers.js";

function makePngWithDimensions(width: number, height: number, extraPayloadBytes = 0): Uint8Array {
  const base = new Uint8Array(FAKE_PNG.byteLength + extraPayloadBytes);
  base.set(FAKE_PNG);
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  for (let i = FAKE_PNG.byteLength; i < base.byteLength; i++) {
    base[i] = (i * 31) & 0xff;
  }
  return base;
}

function parseTextBody<T>(result: McpToolResult): T {
  const first = result.content[0];
  if (!first || first.type !== "text") {
    throw new Error(`Expected text content block, got ${first?.type ?? "none"}`);
  }
  return JSON.parse(first.text) as T;
}

function fakeIosRunner(logText: string): BatchRunner {
  return {
    name: "fake-ios",
    defaultWorkflow: "ios.yml",
    async trigger() {
      return { id: "run-1", url: "https://ci.example.test/runs/1" };
    },
    async status() {
      return { id: "run-1", status: "failed", url: "https://ci.example.test/runs/1" };
    },
    async cancel() {},
    async artifacts() {
      return [];
    },
    async downloadArtifact() {
      return new Uint8Array();
    },
    async logs() {
      return logText;
    },
  };
}

describe("MCP output budget primitives", () => {
  test("capLogTail enforces line and UTF-8 byte caps without splitting multi-byte chars", () => {
    const small = "line 1\nline 2";
    const smallRes = capLogTail(small, { maxLogLines: 10, maxLogBytes: 1024 });
    expect(smallRes).toEqual({
      text: small,
      truncated: false,
      totalLines: 2,
      totalBytes: Buffer.byteLength(small, "utf8"),
      shownLines: 2,
      shownBytes: Buffer.byteLength(small, "utf8"),
      omittedLines: 0,
      omittedBytes: 0,
    });

    const manyLines = Array.from({ length: 50 }, (_, i) => `row-${i + 1}`).join("\n");
    const byLines = capLogTail(manyLines, { maxLogLines: 5, maxLogBytes: 10_000 });
    expect(byLines.truncated).toBe(true);
    expect(byLines.text).toBe("row-46\nrow-47\nrow-48\nrow-49\nrow-50");
    expect(byLines.totalLines).toBe(50);
    expect(byLines.shownLines).toBe(5);
    expect(byLines.omittedLines).toBe(45);

    // Multi-byte UTF-8 single line (each rocket emoji is 4 UTF-8 bytes).
    const emojiLine = "🚀".repeat(20);
    const byBytes = capLogTail(emojiLine, { maxLogLines: 5, maxLogBytes: 10 });
    expect(byBytes.truncated).toBe(true);
    expect(Buffer.byteLength(byBytes.text, "utf8")).toBeLessThanOrEqual(10);
    expect(byBytes.text).toBe("🚀🚀");
    expect(byBytes.text.includes("\uFFFD")).toBe(false);
  });

  test("createLogCapture streams full log to disk while returning a capped tail", () => {
    const dir = tempDir("agenthaul-log-cap-");
    const file = join(dir, "nested", "run.log");
    const capture = createLogCapture(file, { maxLogLines: 3, maxLogBytes: 256 });
    for (let i = 1; i <= 25; i++) capture.push(`line-${i}`);
    const res = capture.finish();

    expect(res.logFile).toBe(file);
    expect(res.truncated).toBe(true);
    expect(res.text).toBe("line-23\nline-24\nline-25");
    expect(res.totalLines).toBe(25);
    expect(res.omittedLines).toBe(22);

    const disk = readFileSync(file, "utf8");
    expect(disk.trim().split("\n")).toHaveLength(25);
    expect(disk).toContain("line-1\n");
    expect(disk).toContain("line-25\n");

    const fromFile = capLogFile(file, { maxLogLines: 2, maxLogBytes: 256 });
    expect(fromFile.text).toBe("line-24\nline-25");
    expect(fromFile.omittedLines).toBe(23);
  });

  test("capLogcatResult writes full logcat to disk and caps text and hits", () => {
    const dir = tempDir("agenthaul-logcat-cap-");
    const logFile = join(dir, "logcat.log");
    const lines = Array.from({ length: 120 }, (_, i) => `ReactNativeJS: error-${i + 1}`);
    const capped = capLogcatResult({ text: lines.join("\n"), hits: lines }, logFile, {
      maxLogLines: 5,
      maxLogBytes: 1024,
      maxLogHits: 4,
    });

    expect(capped.logFile).toBe(logFile);
    expect(capped.truncated).toBe(true);
    expect(capped.text).toBe("ReactNativeJS: error-116\nReactNativeJS: error-117\nReactNativeJS: error-118\nReactNativeJS: error-119\nReactNativeJS: error-120");
    expect(capped.hits).toEqual([
      "ReactNativeJS: error-117",
      "ReactNativeJS: error-118",
      "ReactNativeJS: error-119",
      "ReactNativeJS: error-120",
    ]);
    expect(capped.hitsTruncated).toBe(true);
    expect(capped.totalHits).toBe(120);
    expect(readFileSync(logFile, "utf8").split("\n")).toHaveLength(120);
  });

  test("parsePngDimensions extracts width/height and rejects non-PNG buffers", () => {
    expect(parsePngDimensions(FAKE_PNG)).toEqual({ width: 1, height: 1 });
    expect(parsePngDimensions(makePngWithDimensions(1080, 2400))).toEqual({ width: 1080, height: 2400 });
    expect(parsePngDimensions(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(parsePngDimensions(Buffer.from("not a png file at all 1234567890"))).toBeUndefined();
  });
});

describe("MCP capped logs + local file pointers in tool responses", () => {
  test("agenthaul_run caps multi-line and single-line output and points logFile to complete output", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const home = tempDir("agenthaul-run-budget-");
    const provider = localProvider(home);
    const server = createMcpServer(
      { run: { machine: { provider, persistent: { name: "local" }, queue: false } } },
      makeCtx(repo),
      { handleSignals: false, outputBudget: { maxLogLines: 10, maxLogBytes: 256 } },
    );
    const client = await connectMcp(server);
    try {
      // 1. Multi-line output exceeding maxLogLines
      const multiRes = await client.callTool({
        name: "agenthaul_run",
        arguments: { command: "seq 1 120" },
      });
      expect(multiRes.isError).toBeUndefined();
      const multi = parseTextBody<{
        ok: boolean;
        output: string;
        logFile: string;
        outputTruncated?: boolean;
        totalLines?: number;
        omittedLines?: number;
      }>(multiRes);
      expect(multi.ok).toBe(true);
      expect(multi.outputTruncated).toBe(true);
      expect(multi.totalLines).toBe(120);
      expect(multi.omittedLines).toBe(110);
      expect(multi.output.split("\n")).toHaveLength(10);
      expect(multi.output).toContain("120");
      expect(multi.output).not.toContain("\n1\n");
      expect(existsSync(multi.logFile)).toBe(true);
      const fullMulti = readFileSync(multi.logFile, "utf8").trim().split("\n");
      expect(fullMulti).toHaveLength(120);
      expect(fullMulti[0]).toBe("1");
      expect(fullMulti[119]).toBe("120");

      // 2. Single huge line exceeding maxLogBytes
      const singleRes = await client.callTool({
        name: "agenthaul_run",
        arguments: { command: "printf '%02000d\\n' 7" },
      });
      const single = parseTextBody<{
        ok: boolean;
        output: string;
        logFile: string;
        outputTruncated?: boolean;
        totalBytes?: number;
      }>(singleRes);
      expect(single.ok).toBe(true);
      expect(single.outputTruncated).toBe(true);
      expect(Buffer.byteLength(single.output, "utf8")).toBeLessThanOrEqual(256);
      expect(single.output.endsWith("7")).toBe(true);
      expect(readFileSync(single.logFile, "utf8").trim().length).toBe(2000);
    } finally {
      await client.close();
    }
  });

  test("agenthaul_check returns per-step logFile pointers and caps failing step tail without bloating passing steps", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const home = tempDir("agenthaul-check-budget-");
    const provider = localProvider(home);
    const server = createMcpServer(
      {
        check: {
          machine: { provider, persistent: { name: "local" }, queue: false },
          steps: {
            pass: "seq 1 50",
            fail: "seq 1 150 | sed 's/^/err-/' && exit 1",
          },
        },
      },
      makeCtx(repo),
      { handleSignals: false, outputBudget: { maxLogLines: 8, maxLogBytes: 512 } },
    );
    const client = await connectMcp(server);
    try {
      const res = await client.callTool({ name: "agenthaul_check", arguments: {} });
      expect(res.isError).toBe(true);
      const body = parseTextBody<{
        ok: boolean;
        logsDir: string;
        steps: Array<{
          name: string;
          ok: boolean;
          logFile?: string;
          tail?: string;
          truncated?: boolean;
          totalLines?: number;
          omittedLines?: number;
        }>;
      }>(res);
      expect(body.ok).toBe(false);

      const passStep = body.steps.find((s) => s.name === "pass")!;
      expect(passStep.ok).toBe(true);
      expect(passStep.logFile).toBe(join(body.logsDir, "pass.log"));
      expect(passStep.tail).toBeUndefined();
      expect(readFileSync(passStep.logFile!, "utf8").trim().split("\n")).toHaveLength(50);

      const failStep = body.steps.find((s) => s.name === "fail")!;
      expect(failStep.ok).toBe(false);
      expect(failStep.logFile).toBe(join(body.logsDir, "fail.log"));
      expect(failStep.truncated).toBe(true);
      expect(failStep.totalLines).toBe(150);
      expect(failStep.omittedLines).toBe(142);
      expect(failStep.tail?.split("\n")).toHaveLength(8);
      expect(failStep.tail).toContain("err-150");
      expect(readFileSync(failStep.logFile!, "utf8").trim().split("\n")).toHaveLength(150);
    } finally {
      await client.close();
    }
  });

  test("agenthaul_ios_run attaches capped logTail and logFile pointer when runner.log exists on failure", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const hugeRunnerLog = Array.from({ length: 200 }, (_, i) => `xcodebuild line ${i + 1}`).join("\n");
    const server = createMcpServer(
      { ios: { runner: fakeIosRunner(hugeRunnerLog), harnessRef: "main" } },
      makeCtx(repo),
      { handleSignals: false, outputBudget: { maxLogLines: 5, maxLogBytes: 512 } },
    );
    const client = await connectMcp(server);
    try {
      const outDir = tempDir("agenthaul-ios-budget-");
      const res = await client.callTool({ name: "agenthaul_ios_run", arguments: { out: outDir, flow: "" } });
      expect(res.isError).toBe(true);
      const body = parseTextBody<{
        ok: boolean;
        logFile?: string;
        logTail?: string;
        logTruncated?: boolean;
        totalLines?: number;
        omittedLines?: number;
      }>(res);
      expect(body.ok).toBe(false);
      expect(body.logFile).toBe(join(outDir, "runner.log"));
      expect(body.logTruncated).toBe(true);
      expect(body.totalLines).toBe(200);
      expect(body.omittedLines).toBe(195);
      expect(body.logTail).toContain("xcodebuild line 200");
      expect(readFileSync(body.logFile!, "utf8").split("\n")).toHaveLength(200);
    } finally {
      await client.close();
    }
  });
});

describe("MCP screenshot non-bloat, inline caps, deduplication, and logcat capping", () => {
  test("phone tools return file paths + metadata without base64 by default, and deduplicate + cap inline images when opted in", async () => {
    const root = tempDir("agenthaul-phone-media-budget-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: host.exp.exponent\n");

    const pngA = makePngWithDimensions(320, 640, 200);
    const pngB = makePngWithDimensions(320, 640, 220);
    const pngBig = makePngWithDimensions(1080, 2400, 1200);
    let shotCall = 0;
    const shotQueue = [pngA, pngA, pngB, pngBig];

    const hugeLogcat = Array.from({ length: 150 }, (_, i) => `ReactNativeJS: log-${i + 1} CRASH_MARKER`).join("\n");
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>',
      logcat: () => hugeLogcat,
    });
    const origRead = fake.provider.read.bind(fake.provider);
    fake.provider.read = async (id, path) => {
      if (path === "/tmp/agenthaul-shot.png") {
        const next = shotQueue[shotCall++] ?? pngA;
        return next;
      }
      return origRead(id, path);
    };

    const server = createMcpServer(
      { phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } } },
      makeCtx(root),
      {
        handleSignals: false,
        outputBudget: {
          maxLogLines: 6,
          maxLogBytes: 512,
          maxLogHits: 5,
          maxInlineImages: 2,
          maxInlineImageBytes: 900,
        },
      },
    );
    const client = await connectMcp(server);
    try {
      const up = parseTextBody<{ id: string }>(
        await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } }),
      );

      // 1. Default call: NO inline base64 image blocks, full path + dimensions + size metadata, capped logcat + logFile.
      const defaultRes = await client.callTool({
        name: "agenthaul_phone_act",
        arguments: { id: up.id, steps: [{ action: "shot", caption: "First" }], logcatFailOn: ["CRASH_MARKER"] },
      });
      expect(defaultRes.isError).toBe(true);
      expect(defaultRes.content).toHaveLength(1);
      const defaultBody = parseTextBody<{
        shots: Array<{ path: string; caption?: string; mimeType: string; bytes: number; width?: number; height?: number; sha256: string }>;
        logcat: { text: string; hits: string[]; logFile: string; truncated?: boolean; hitsTruncated?: boolean; totalHits?: number };
      }>(defaultRes);
      expect(defaultBody.shots).toHaveLength(1);
      const firstShotPath = defaultBody.shots[0]!.path;
      expect(typeof firstShotPath).toBe("string");
      expect(existsSync(firstShotPath)).toBe(true);
      expect(readFileSync(firstShotPath)).toEqual(Buffer.from(pngA));
      expect(defaultBody.shots[0]).toMatchObject({
        path: firstShotPath,
        caption: "First",
        mimeType: "image/png",
        bytes: pngA.byteLength,
        width: 320,
        height: 640,
      });
      expect(defaultBody.logcat.truncated).toBe(true);
      expect(defaultBody.logcat.hits).toHaveLength(5);
      expect(defaultBody.logcat.hitsTruncated).toBe(true);
      expect(defaultBody.logcat.totalHits).toBe(150);
      expect(readFileSync(defaultBody.logcat.logFile, "utf8").split("\n")).toHaveLength(150);

      // 2. Opt-in includeImages: true with 3 shots:
      //    - shot 0 (pngA): attached inline (inline: true)
      //    - shot 1 (pngB): attached inline (inline: true)
      //    - shot 2 (pngBig): omitted by budget_exceeded (exceeds maxInlineImages=2 & maxInlineImageBytes=900)
      const optInRes = await client.callTool({
        name: "agenthaul_phone_act",
        arguments: {
          id: up.id,
          includeImages: true,
          steps: [
            { action: "shot", caption: "A" },
            { action: "shot", caption: "B" },
            { action: "shot", caption: "Big" },
          ],
        },
      });
      expect(optInRes.isError).toBeUndefined();
      // 1 text block + 2 inline PNG blocks (pngBig omitted by budget)
      expect(optInRes.content).toHaveLength(3);
      const optInBody = parseTextBody<{
        shots: Array<{ path: string; caption?: string; inline?: boolean; inlineOmittedReason?: string; width?: number; height?: number }>;
      }>(optInRes);
      expect(optInBody.shots[0]).toMatchObject({ caption: "A", inline: true, width: 320, height: 640 });
      expect(optInBody.shots[1]).toMatchObject({ caption: "B", inline: true, width: 320, height: 640 });
      expect(optInBody.shots[2]).toMatchObject({
        caption: "Big",
        inline: false,
        inlineOmittedReason: "budget_exceeded",
        width: 1080,
        height: 2400,
      });
      expect(readFileSync(optInBody.shots[2]!.path)).toEqual(Buffer.from(pngBig));

      // 3. Subsequent call capturing pngA again with includeImages: true deduplicates across tool calls!
      const repeatRes = await client.callTool({
        name: "agenthaul_phone_act",
        arguments: { id: up.id, includeImages: true, steps: [{ action: "shot", caption: "Repeat A" }] },
      });
      expect(repeatRes.isError).toBeUndefined();
      expect(repeatRes.content).toHaveLength(1); // No repeated base64 blob!
      const repeatBody = parseTextBody<{
        shots: Array<{ path: string; caption?: string; inline?: boolean; inlineOmittedReason?: string }>;
      }>(repeatRes);
      expect(repeatBody.shots[0]).toMatchObject({
        caption: "Repeat A",
        inline: false,
        inlineOmittedReason: "duplicate",
      });
      expect(readFileSync(repeatBody.shots[0]!.path)).toEqual(Buffer.from(pngA));
    } finally {
      await client.close();
    }
  });
});

describe("MCP toolset profiles and tool list measurement", () => {
  function fullConfig(root: string): AgenthaulConfig {
    const local = localProvider(tempDir());
    const phoneFake = fakePhoneProvider();
    return {
      workspace: { machine: { provider: local, persistent: { name: "ws" } }, idleCheck: "true" },
      check: {
        machine: { provider: local, persistent: { name: "local" }, queue: false },
        steps: { typecheck: "true", test: "true" },
      },
      run: { machine: { provider: local, persistent: { name: "local" }, queue: false } },
      phone: { machine: { provider: phoneFake.provider, from: "snap", lifetimeMinutes: 10 } },
      ios: { runner: fakeIosRunner("") },
      sinks: { default: localSink({ dir: join(root, "published") }) },
      cache: { url: "https://cache.example.test", allowAnonymous: true },
      usage: { warnAt: 0.8 },
      tools: {
        preview_url: defineTool({
          description: "Resolve preview URL",
          input: z.object({ branch: z.string().optional() }),
          run: ({ branch }) => ({ url: `https://example.test/${branch ?? "main"}` }),
        }),
      },
    };
  }

  test("filters advertised tools by profile (full, core, phone) and rejects unlisted tools", async () => {
    const root = tempDir("agenthaul-toolset-");
    const cfg = fullConfig(root);

    const fullTools = await listTools(createMcpServer(cfg, makeCtx(root), { handleSignals: false, toolset: "full" }));
    expect(fullTools).toHaveLength(18);

    const coreServer = createMcpServer(cfg, makeCtx(root), { handleSignals: false, toolset: "core" });
    const coreClient = await connectMcp(coreServer);
    try {
      const coreTools = (await coreClient.listTools()).tools;
      expect(coreTools.map((t) => t.name)).toEqual([
        "agenthaul_workspace",
        "agenthaul_check",
        "agenthaul_run",
        "agenthaul_job",
        "agenthaul_tool_preview_url",
        "agenthaul_progress_state",
      ]);
      // Unlisted tool must be rejected.
      await expect(
        coreClient.callTool({ name: "agenthaul_phone_session", arguments: { action: "list" } }),
      ).rejects.toThrow(/agenthaul_phone_session/);
    } finally {
      await coreClient.close();
    }

    const phoneServer = createMcpServer(cfg, makeCtx(root), { handleSignals: false, toolset: "phone" });
    const phoneClient = await connectMcp(phoneServer);
    try {
      const phoneTools = (await phoneClient.listTools()).tools;
      expect(phoneTools.map((t) => t.name)).toEqual([
        "agenthaul_phone_verify",
        "agenthaul_phone_session",
        "agenthaul_phone_snapshot",
        "agenthaul_phone_act",
        "agenthaul_phone_maestro",
        "agenthaul_phone_shard",
        "agenthaul_ios_run",
        "agenthaul_job",
        "agenthaul_publish",
        "agenthaul_tool_preview_url",
        "agenthaul_progress_state",
      ]);
      await expect(phoneClient.callTool({ name: "agenthaul_check", arguments: {} })).rejects.toThrow(/agenthaul_check/);
    } finally {
      await phoneClient.close();
    }

    // Phone-only config under `core` profile must not register orphaned `agenthaul_job`.
    const phoneOnlyCore = await listTools(
      createMcpServer(
        { phone: cfg.phone! },
        makeCtx(root),
        { handleSignals: false, toolset: "core" },
      ),
    );
    expect(phoneOnlyCore).toEqual([]);
  });

  test("resolves toolset from AGENTHAUL_MCP_TOOLSET env var and rejects invalid profiles", async () => {
    const root = tempDir("agenthaul-toolset-env-");
    const cfg = fullConfig(root);
    const prev = process.env[MCP_TOOLSET_ENV];
    try {
      process.env[MCP_TOOLSET_ENV] = "core";
      const tools = await listTools(createMcpServer(cfg, makeCtx(root), { handleSignals: false }));
      expect(tools.map((t) => t.name)).toEqual([
        "agenthaul_workspace",
        "agenthaul_check",
        "agenthaul_run",
        "agenthaul_job",
        "agenthaul_tool_preview_url",
        "agenthaul_progress_state",
      ]);

      process.env[MCP_TOOLSET_ENV] = "bogus";
      expect(() => createMcpServer(cfg, makeCtx(root), { handleSignals: false })).toThrow(/Invalid AGENTHAUL_MCP_TOOLSET/);
      expect(() => parseToolsetProfile("invalid")).toThrow(/Expected one of: full, core, phone/);
    } finally {
      if (prev === undefined) delete process.env[MCP_TOOLSET_ENV];
      else process.env[MCP_TOOLSET_ENV] = prev;
    }
  });

  test("measureToolList reports exact JSON byte/char counts and confirms core cuts tool list size substantially", async () => {
    const root = tempDir("agenthaul-toolset-measure-");
    const cfg = fullConfig(root);
    const fullTools = await listTools(createMcpServer(cfg, makeCtx(root), { handleSignals: false, toolset: "full" }));
    const coreTools = await listTools(createMcpServer(cfg, makeCtx(root), { handleSignals: false, toolset: "core" }));

    const fullMetrics = measureToolList(fullTools);
    const coreMetrics = measureToolList(coreTools);

    const exactFullJson = JSON.stringify(fullTools);
    expect(fullMetrics.toolCount).toBe(fullTools.length);
    expect(fullMetrics.jsonChars).toBe(exactFullJson.length);
    expect(fullMetrics.jsonBytes).toBe(Buffer.byteLength(exactFullJson, "utf8"));
    expect(fullMetrics.estimatedTokens).toBe(Math.ceil(exactFullJson.length / 4));
    expect(fullMetrics.tools).toHaveLength(fullTools.length);

    // Core profile cuts the advertised schema size by >75% on a full-featured config.
    expect(coreMetrics.jsonChars).toBeLessThan(fullMetrics.jsonChars * 0.25);
    expect(coreMetrics.estimatedTokens).toBeLessThan(fullMetrics.estimatedTokens * 0.25);
  });

  test("gateway enforces toolset profile filtering on tools/list and tools/call, and CLI validates --toolset", async () => {
    const root = tempDir("agenthaul-gateway-toolset-");
    const cfg = fullConfig(root);
    const backing = await connectMcp(createMcpServer(cfg, makeCtx(root), { handleSignals: false, toolset: "full" }));
    const gw = gateway(async () => backing, false, undefined, undefined, "core");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "gateway-test", version: "0.0.0" });
    await Promise.all([gw.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = (await client.listTools()).tools;
      expect(listed.map((t) => t.name)).toEqual([
        "agenthaul_workspace",
        "agenthaul_check",
        "agenthaul_run",
        "agenthaul_job",
        "agenthaul_tool_preview_url",
        "agenthaul_progress_state",
      ]);
      // Calling an allowed custom tool succeeds through the gateway.
      const ok = await client.callTool({ name: "agenthaul_tool_preview_url", arguments: { branch: "feat" } });
      expect(parseTextBody<{ url: string }>(ok)).toEqual({ url: "https://example.test/feat" });
      // App-only progress card polling tool remains callable under filtered toolset profiles.
      const progressState = await client.callTool({ name: "agenthaul_progress_state", arguments: {} });
      expect(parseTextBody<{ ok: boolean }>(progressState).ok).toBe(false);
      // Calling a tool excluded by the profile is rejected by the gateway.
      await expect(client.callTool({ name: "agenthaul_reap", arguments: { dryRun: true } })).rejects.toThrow(/Unknown tool: agenthaul_reap/);
    } finally {
      await client.close();
      await backing.close();
    }

    await expect(main(["mcp", "--global", "--toolset", "unknown-profile"])).rejects.toThrow(/Invalid --toolset/);
  });

  test("createLogCapture retains capped tail and marks logIncomplete when log-file writes fail mid-run", () => {
    const dir = tempDir("agenthaul-log-write-err-");
    const file = join(dir, "run.log");
    const capture = createLogCapture(file, { maxLogLines: 3, maxLogBytes: 256 });
    capture.push("line-1");
    // Replace logFile with a directory so subsequent appendFileSync fails with EISDIR.
    rmSync(file, { force: true });
    mkdirSync(file);
    expect(() => capture.push("line-2")).not.toThrow();
    expect(() => capture.push("line-3")).not.toThrow();
    expect(() => capture.push("line-4")).not.toThrow();

    const finished = capture.finish();
    expect(finished.text).toBe("line-2\nline-3\nline-4");
    expect(finished.truncated).toBe(true);
    expect(finished.totalLines).toBe(4);
    expect(finished.logIncomplete).toBe(true);
    expect(typeof finished.logWriteError).toBe("string");
  });

  test("capLogcatResult enforces cumulative UTF-8 byte budget on matching hit lines while preserving full logFile", () => {
    const dir = tempDir("agenthaul-logcat-hit-bytes-");
    const logFile = join(dir, "logcat.log");
    const bigHits = Array.from({ length: 50 }, (_, i) => `HIT-${String(i + 1).padStart(2, "0")}-${"x".repeat(4000)}`);
    const capped = capLogcatResult({ text: bigHits.join("\n"), hits: bigHits }, logFile, {
      maxLogLines: 100,
      maxLogBytes: 16 * 1024,
      maxLogHits: 50,
    });

    const totalReturnedHitBytes = Buffer.byteLength(capped.hits.join("\n"), "utf8");
    expect(totalReturnedHitBytes).toBeLessThanOrEqual(16 * 1024);
    expect(capped.hits.length).toBeLessThan(50);
    expect(capped.hits.at(-1)).toBe(bigHits[49]);
    expect(capped.hitsTruncated).toBe(true);
    expect(capped.totalHits).toBe(50);
    expect(capped.omittedHits).toBe(50 - capped.hits.length);
    // Complete matches remain preserved on disk.
    expect(readFileSync(logFile, "utf8").split("\n")).toHaveLength(50);
  });

  test("ProgressCardTracker keeps image-block pairing aligned when an earlier image is omitted by budget", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-1", tool: "agenthaul_phone_act" });
    const pngA = makePngWithDimensions(1080, 2400, 1200);
    const pngB = makePngWithDimensions(320, 640, 100);
    const base64A = Buffer.from(pngA).toString("base64");
    const base64B = Buffer.from(pngB).toString("base64");

    // Earlier progress event recorded capture A.
    tracker.recordEvent("run-1", {
      type: "capture",
      key: "/tmp/shot-a.png",
      name: "shot-a.png",
      dataUrl: `data:image/png;base64,${base64A}`,
      mimeType: "image/png",
    });

    // Final tool result omits A (budget_exceeded) and attaches only B.
    const state = tracker.finishRun("run-1", "done", {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            shots: [
              { path: "/tmp/shot-a.png", mimeType: "image/png", bytes: pngA.byteLength, inline: false, inlineOmittedReason: "budget_exceeded" },
              { path: "/tmp/shot-b.png", mimeType: "image/png", bytes: pngB.byteLength, inline: true },
            ],
          }),
        },
        { type: "image", data: base64B, mimeType: "image/png" },
      ],
    })!;

    const capA = state.captures.find((c) => c.key === "/tmp/shot-a.png");
    const capB = state.captures.find((c) => c.key === "/tmp/shot-b.png");
    expect(capA?.dataUrl).toBe(`data:image/png;base64,${base64A}`);
    expect(capB?.dataUrl).toBe(`data:image/png;base64,${base64B}`);

    // Without a prior progress event, an omitted shot stays without a dataUrl and the inline shot still gets its image.
    tracker.startRun({ runId: "run-2", tool: "agenthaul_phone_act" });
    const state2 = tracker.finishRun("run-2", "done", {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            shots: [
              { path: "/tmp/shot-omitted.png", mimeType: "image/png", bytes: pngA.byteLength, inline: false, inlineOmittedReason: "duplicate" },
              { path: "/tmp/shot-inlined.png", mimeType: "image/png", bytes: pngB.byteLength, inline: true },
            ],
          }),
        },
        { type: "image", data: base64B, mimeType: "image/png" },
      ],
    })!;
    expect(state2.captures.find((c) => c.key === "/tmp/shot-omitted.png")?.dataUrl).toBeUndefined();
    expect(state2.captures.find((c) => c.key === "/tmp/shot-inlined.png")?.dataUrl).toBe(`data:image/png;base64,${base64B}`);
  });

  test("shared HTTP workers deduplicate inline images per response without leaking history across independent clients", async () => {
    const budget = resolveOutputBudget({ maxInlineImages: 4, maxInlineImageBytes: 512 * 1024 });
    const pngX = makePngWithDimensions(320, 640, 128);

    const sharedTracker = new InlineMediaTracker({ crossCallDedup: false });
    // Within one response, identical shots still deduplicate.
    const firstCall = sharedTracker.formatMedia(
      [
        { path: "/tmp/x1.png", bytes: pngX },
        { path: "/tmp/x2.png", bytes: pngX },
      ],
      { includeImages: true, budget },
    );
    expect(firstCall.blocks).toHaveLength(1);
    expect(firstCall.metadata[0]!.inline).toBe(true);
    expect(firstCall.metadata[1]!.inline).toBe(false);
    expect(firstCall.metadata[1]!.inlineOmittedReason).toBe("duplicate");

    // Next independent client request for identical X still receives the image block.
    const secondClientCall = sharedTracker.formatMedia(
      [{ path: "/tmp/x3.png", bytes: pngX }],
      { includeImages: true, budget },
    );
    expect(secondClientCall.blocks).toHaveLength(1);
    expect(secondClientCall.metadata[0]!.inline).toBe(true);

    // Verify McpServer selects response-local dedup when AGENTHAUL_RUN_SCOPE is set.
    const root = tempDir("agenthaul-shared-media-");
    const fake = fakePhoneProvider();
    const origRead = fake.provider.read.bind(fake.provider);
    fake.provider.read = async (id, path) => (path === "/tmp/agenthaul-shot.png" ? pngX : origRead(id, path));
    const prevScope = process.env.AGENTHAUL_RUN_SCOPE;
    const prevLedger = process.env.AGENTHAUL_USAGE_LEDGER;
    const prevPolicy = process.env.AGENTHAUL_POLICY;
    process.env.AGENTHAUL_RUN_SCOPE = "shared-http-scope";
    process.env.AGENTHAUL_USAGE_LEDGER = join(root, "usage.db");
    process.env.AGENTHAUL_POLICY = "{}";
    try {
      const server = createMcpServer(
        { phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } } },
        makeCtx(root),
        { handleSignals: false },
      );
      const client = await connectMcp(server);
      try {
        const up = parseTextBody<{ id: string }>(
          await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } }),
        );
        const r1 = await client.callTool({
          name: "agenthaul_phone_act",
          arguments: { id: up.id, includeImages: true, steps: [{ action: "shot" }] },
        });
        const r2 = await client.callTool({
          name: "agenthaul_phone_act",
          arguments: { id: up.id, includeImages: true, steps: [{ action: "shot" }] },
        });
        expect(r1.content).toHaveLength(2);
        expect(r2.content).toHaveLength(2);
      } finally {
        await client.close();
      }
    } finally {
      if (prevScope === undefined) delete process.env.AGENTHAUL_RUN_SCOPE;
      else process.env.AGENTHAUL_RUN_SCOPE = prevScope;
      if (prevLedger === undefined) delete process.env.AGENTHAUL_USAGE_LEDGER;
      else process.env.AGENTHAUL_USAGE_LEDGER = prevLedger;
      if (prevPolicy === undefined) delete process.env.AGENTHAUL_POLICY;
      else process.env.AGENTHAUL_POLICY = prevPolicy;
    }
  });

  test("agenthaul_ios_run ignores stale runner.log from earlier runs and rejects artifact-controlled runner.log symlinks", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const outDir = tempDir("agenthaul-ios-stale-");
    const sentinelDir = tempDir("agenthaul-ios-sentinel-");
    const sentinelFile = join(sentinelDir, "secret.txt");
    writeFileSync(sentinelFile, "TOP_SECRET_LOCAL_FILE\n");

    // Build a hostile .tgz artifact containing a runner.log symlink to sentinelFile.
    const tarStage = tempDir("agenthaul-ios-tar-");
    symlinkSync(sentinelFile, join(tarStage, "runner.log"));
    const tarArchive = join(tarStage, "evil.tgz");
    const tarRes = spawnSync("tar", ["-czf", tarArchive, "-C", tarStage, "runner.log"], { encoding: "utf8" });
    expect(tarRes.status).toBe(0);
    const evilTarBytes = new Uint8Array(readFileSync(tarArchive));

    // 1) Stale runner.log from earlier run must not be attached when the next failed run produces no logs.
    writeFileSync(join(outDir, "runner.log"), "STALE_PREVIOUS_RUN_LOG\n");
    const noLogRunner = fakeIosRunner("");
    const staleServer = createMcpServer(
      { ios: { runner: noLogRunner, harnessRef: "main" } },
      makeCtx(repo),
      { handleSignals: false },
    );
    const staleClient = await connectMcp(staleServer);
    try {
      const res = await staleClient.callTool({ name: "agenthaul_ios_run", arguments: { out: outDir, flow: "" } });
      expect(res.isError).toBe(true);
      const body = parseTextBody<{ ok: boolean; logTail?: string; logFile?: string }>(res);
      expect(body.ok).toBe(false);
      expect(body.logTail).toBeUndefined();
      expect(body.logFile).toBeUndefined();
    } finally {
      await staleClient.close();
    }

    // 2) Hostile .tgz artifact with a runner.log symlink must never leak sentinelFile when runner.logs is empty.
    const evilOutDir = tempDir("agenthaul-ios-evil-");
    const evilRunner: BatchRunner = {
      ...fakeIosRunner(""),
      async artifacts() {
        return [{ id: "a1", name: "evil.tgz" }];
      },
      async downloadArtifact() {
        return evilTarBytes;
      },
    };
    const evilServer = createMcpServer(
      { ios: { runner: evilRunner, harnessRef: "main" } },
      makeCtx(repo),
      { handleSignals: false },
    );
    const evilClient = await connectMcp(evilServer);
    try {
      const res = await evilClient.callTool({ name: "agenthaul_ios_run", arguments: { out: evilOutDir, flow: "" } });
      expect(res.isError).toBe(true);
      const body = parseTextBody<{ ok: boolean; logTail?: string }>(res);
      expect(body.logTail).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("TOP_SECRET_LOCAL_FILE");
    } finally {
      await evilClient.close();
    }

    // 3) When runner.logs returns real log text despite a hostile symlink artifact, overwrite replaces the symlink cleanly without clobbering sentinelFile.
    const evilOutDir2 = tempDir("agenthaul-ios-evil2-");
    const evilWithLogsRunner: BatchRunner = {
      ...evilRunner,
      async logs() {
        return "REAL_RUNNER_FAILURE_LOG\n";
      },
    };
    const evilServer2 = createMcpServer(
      { ios: { runner: evilWithLogsRunner, harnessRef: "main" } },
      makeCtx(repo),
      { handleSignals: false },
    );
    const evilClient2 = await connectMcp(evilServer2);
    try {
      const res = await evilClient2.callTool({ name: "agenthaul_ios_run", arguments: { out: evilOutDir2, flow: "" } });
      expect(res.isError).toBe(true);
      const body = parseTextBody<{ ok: boolean; logTail?: string }>(res);
      expect(body.logTail).toBe("REAL_RUNNER_FAILURE_LOG\n");
      expect(readFileSync(sentinelFile, "utf8")).toBe("TOP_SECRET_LOCAL_FILE\n");
    } finally {
      await evilClient2.close();
    }
  });

  test("SKILL.md documents default screenshot paths/metadata and includeImages: true opt-in", () => {
    const skill = readFileSync(new URL("../skills/agenthaul/SKILL.md", import.meta.url), "utf8");
    expect(skill).toContain("agenthaul_phone_verify");
    expect(skill).toContain("agenthaul_phone_maestro");
    expect(skill).toContain("return screenshot file paths and metadata by default; pass `includeImages: true` for inline PNGs");
  });

  test("createLogCapture preserves trailing blank lines without misreporting truncation", () => {
    const dir = tempDir("agenthaul-log-blank-");
    const cap1 = createLogCapture(join(dir, "blank.log"), { maxLogLines: 10, maxLogBytes: 1024 });
    cap1.push("a");
    cap1.push("");
    const res1 = cap1.finish();
    expect(res1.text).toBe("a\n");
    expect(res1.totalLines).toBe(2);
    expect(res1.shownLines).toBe(2);
    expect(res1.omittedLines).toBe(0);
    expect(res1.omittedBytes).toBe(0);
    expect(res1.truncated).toBe(false);

    const cap2 = createLogCapture(join(dir, "single-blank.log"), { maxLogLines: 10, maxLogBytes: 1024 });
    cap2.push("");
    const res2 = cap2.finish();
    expect(res2.text).toBe("");
    expect(res2.totalLines).toBe(1);
    expect(res2.shownLines).toBe(1);
    expect(res2.omittedLines).toBe(0);
    expect(res2.truncated).toBe(false);

    const cap3 = createLogCapture(join(dir, "control.log"), { maxLogLines: 10, maxLogBytes: 1024 });
    cap3.push("a");
    cap3.push("b");
    const res3 = cap3.finish();
    expect(res3.text).toBe("a\nb");
    expect(res3.totalLines).toBe(2);
    expect(res3.shownLines).toBe(2);
    expect(res3.omittedLines).toBe(0);
    expect(res3.truncated).toBe(false);

    const cap4 = createLogCapture(join(dir, "trimmed-blank.log"), { maxLogLines: 2, maxLogBytes: 1024 });
    cap4.push("first");
    cap4.push("second");
    cap4.push("");
    const res4 = cap4.finish();
    expect(res4.text).toBe("second\n");
    expect(res4.totalLines).toBe(3);
    expect(res4.shownLines).toBe(2);
    expect(res4.omittedLines).toBe(1);
    expect(res4.truncated).toBe(true);
  });

  test("capActOutputs, agenthaul_phone_act, and agenthaul_phone_verify cap verbose adb step outputs and save full text to disk", async () => {
    const dir = tempDir("agenthaul-adb-outputs-unit-");
    let allocated = 0;
    const small = capActOutputs(["15\n"], () => join(dir, `out-${++allocated}.log`), { maxLogLines: 10, maxLogBytes: 256 });
    expect(small).toEqual({ outputs: ["15\n"] });
    expect(allocated).toBe(0);

    // Multiple outputs exceeding cumulative byte budget.
    const multi = capActOutputs(
      [`A-${"x".repeat(120)}\n`, `B-${"y".repeat(120)}\n`, `C-${"z".repeat(120)}\n`],
      () => join(dir, "multi.log"),
      { maxLogLines: 10, maxLogBytes: 200 },
    );
    expect(multi.outputsTruncated).toBe(true);
    expect(multi.totalOutputs).toBe(3);
    expect(multi.omittedOutputs).toBe(2);
    expect(multi.outputs).toEqual([`C-${"z".repeat(120)}\n`]);
    expect(multi.outputsFile).toBe(join(dir, "multi.log"));
    const savedMulti = readFileSync(multi.outputsFile!, "utf8");
    expect(savedMulti).toContain(`A-${"x".repeat(120)}`);
    expect(savedMulti).toContain(`B-${"y".repeat(120)}`);
    expect(savedMulti).toContain(`C-${"z".repeat(120)}`);

    // End-to-end MCP agenthaul_phone_act and agenthaul_phone_verify.
    const root = tempDir("agenthaul-adb-outputs-mcp-");
    const verboseOutput = Array.from({ length: 80 }, (_, i) => `adb-line-${i + 1}-${"v".repeat(20)}`).join("\n") + "\n";
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>',
      onExec: (_id, script) => {
        if (script.includes("adb shell dump-verbose")) {
          return { code: 0, stdout: verboseOutput, stderr: "", timedOut: false };
        }
        return undefined;
      },
    });
    const server = createMcpServer(
      { phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } } },
      makeCtx(root),
      { handleSignals: false, outputBudget: { maxLogLines: 5, maxLogBytes: 256 } },
    );
    const client = await connectMcp(server);
    try {
      // 1) agenthaul_phone_act caps adb outputs and writes full text to a tracked temp dir.
      const up = parseTextBody<{ id: string }>(
        await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } }),
      );
      const actRes = await client.callTool({
        name: "agenthaul_phone_act",
        arguments: {
          id: up.id,
          steps: [{ action: "adb", args: ["shell", "dump-verbose"] }],
        },
      });
      expect(actRes.isError).toBeUndefined();
      const actBody = parseTextBody<{
        ok: boolean;
        outputs?: string[];
        outputsFile?: string;
        outputsTruncated?: boolean;
        totalOutputs?: number;
        totalLines?: number;
        omittedLines?: number;
      }>(actRes);
      expect(actBody.ok).toBe(true);
      expect(actBody.outputsTruncated).toBe(true);
      expect(actBody.totalOutputs).toBe(1);
      expect(actBody.totalLines).toBe(80);
      expect(actBody.omittedLines).toBeGreaterThan(0);
      expect(actBody.outputs).toHaveLength(1);
      expect(Buffer.byteLength(actBody.outputs![0]!, "utf8")).toBeLessThanOrEqual(256);
      expect(actBody.outputs![0]).toContain("adb-line-80");
      expect(actBody.outputsFile).toBeTruthy();
      expect(readFileSync(actBody.outputsFile!, "utf8")).toBe(verboseOutput);

      // Destroy interactive phone before phone_verify.
      await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "down", id: up.id } });

      // 2) agenthaul_phone_verify caps act.outputs and saves adb-outputs.log inside outDir.
      const verifyOut = tempDir("agenthaul-verify-adb-out-");
      const verifyRes = await client.callTool({
        name: "agenthaul_phone_verify",
        arguments: {
          out: verifyOut,
          steps: [
            { action: "adb", args: ["shell", "dump-verbose"] },
            { action: "adb", args: ["shell", "dump-verbose"] },
          ],
        },
      });
      expect(verifyRes.isError).toBeUndefined();
      const verifyBody = parseTextBody<{
        ok: boolean;
        act?: {
          ok: boolean;
          outputs?: string[];
          outputsFile?: string;
          outputsTruncated?: boolean;
          totalOutputs?: number;
          omittedOutputs?: number;
        };
      }>(verifyRes);
      expect(verifyBody.ok).toBe(true);
      expect(verifyBody.act?.outputsTruncated).toBe(true);
      expect(verifyBody.act?.totalOutputs).toBe(2);
      expect(verifyBody.act?.omittedOutputs).toBe(1);
      expect(verifyBody.act?.outputsFile).toBe(join(verifyOut, "adb-outputs.log"));
      const returnedBytes = (verifyBody.act?.outputs ?? []).reduce((sum, s) => sum + Buffer.byteLength(s, "utf8"), 0);
      expect(returnedBytes).toBeLessThanOrEqual(256);
      const savedVerify = readFileSync(verifyBody.act!.outputsFile!, "utf8");
      expect(savedVerify).toContain("=== adb output 1 ===");
      expect(savedVerify).toContain("=== adb output 2 ===");
      expect(savedVerify).toContain("adb-line-1-");
      expect(savedVerify).toContain("adb-line-80-");
    } finally {
      await client.close();
    }
  });
});
