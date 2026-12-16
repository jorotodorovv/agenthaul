import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { main } from "../src/cli.js";
import { defineConfig, defineTool, makeCtx, validateConfig, type AgenthaulConfig } from "../src/config.js";
import { buildMcpEntry, initMcpConfig } from "../src/mcp/init.js";
import { createMcpServer, type JsonRpcResponse, type McpToolResult } from "../src/mcp/server.js";
import { FAKE_PNG, fakePhoneProvider, gitRepo, localProvider, tempDir } from "./helpers.js";

function runStdioSession(
  config: AgenthaulConfig,
  root: string,
  lines: readonly string[],
): Promise<{ responses: JsonRpcResponse[]; rawOutput: string; server: ReturnType<typeof createMcpServer> }> {
  const input = new PassThrough();
  const output = new PassThrough();
  let rawOutput = "";
  output.on("data", (chunk: Buffer | string) => {
    rawOutput += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  const server = createMcpServer(config, makeCtx(root), { input, output, handleSignals: false });
  const done = server.start();
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  return done.then(() => {
    const responses = rawOutput
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as JsonRpcResponse);
    return { responses, rawOutput, server };
  });
}

describe("config.tools validation & CLI tool command", () => {
  test("validateConfig accepts valid tools and rejects invalid names or schemas", () => {
    const valid = defineConfig({
      tools: {
        preview_url: defineTool({
          description: "Resolve preview URL",
          input: z.object({ branch: z.string().optional() }),
          run: ({ branch }) => ({ url: `https://example.test/${branch ?? "main"}` }),
        }),
      },
    });
    expect(() => validateConfig(valid, "test.ts")).not.toThrow();

    expect(() =>
      validateConfig(
        {
          tools: {
            "bad name": { description: "x", run: () => 1 },
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts/);

    expect(() =>
      validateConfig(
        {
          tools: {
            good: { description: "x", input: "not-a-zod-schema", run: () => 1 },
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts: tools\.good\.input/);
  });

  test("CLI `agenthaul tool <name> --json ...` validates input and writes result to stdout", async () => {
    const zodUrl = pathToFileURL(require.resolve("zod")).href;
    const repo = gitRepo({
      "agenthaul.config.mjs": `
import { z } from ${JSON.stringify(zodUrl)};
export default {
  tools: {
    echo: {
      description: "Echo message",
      input: z.object({ msg: z.string().min(1), count: z.number().int().positive().optional() }),
      run: ({ msg, count = 1 }) => ({ echoed: msg.repeat(count) }),
    },
  },
};
`,
    });

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const code = await main(["--config", join(repo, "agenthaul.config.mjs"), "tool", "echo", "--json", '{"msg":"hi","count":2}']);
      expect(code).toBe(0);
      expect(JSON.parse(stdoutChunks.join(""))).toEqual({ echoed: "hihi" });
    } finally {
      process.stdout.write = origWrite;
    }

    await expect(
      main(["--config", join(repo, "agenthaul.config.mjs"), "tool", "echo", "--json", '{"msg":""}']),
    ).rejects.toThrow(/Invalid input for tool "echo"/);

    await expect(
      main(["--config", join(repo, "agenthaul.config.mjs"), "tool", "echo", "--json", "{bad-json"]),
    ).rejects.toThrow(/Invalid --json input/);

    await expect(
      main(["--config", join(repo, "agenthaul.config.mjs"), "tool", "missing"]),
    ).rejects.toThrow(/Unknown tool "missing"/);
  });
});

describe("MCP protocol & dynamic tool registration", () => {
  test("handles initialize, notifications/initialized, ping, parse error, unknown method", async () => {
    const root = tempDir();
    const { responses } = await runStdioSession({}, root, [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "unknown/method" }),
      "{not valid json",
    ]);

    expect(responses).toHaveLength(4);
    expect(responses[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agenthaul" },
      },
    });
    expect(responses[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(responses[2]).toMatchObject({ jsonrpc: "2.0", id: 3, error: { code: -32601 } });
    expect(responses[3]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
  });

  test("dynamically registers only tools backed by the repo config", async () => {
    const root = tempDir();
    const local = localProvider(tempDir());
    const phoneFake = fakePhoneProvider();

    // 1. Check-only config
    const checkOnly = createMcpServer(
      { check: { machine: { provider: local, persistent: { name: "local" }, queue: false }, steps: { test: "echo ok" } } },
      makeCtx(root),
      { handleSignals: false },
    );
    expect(checkOnly.listTools().map((t) => t.name)).toEqual([
      "agenthaul_check",
      "agenthaul_run",
      "agenthaul_reap",
      "agenthaul_probe",
    ]);

    // 2. Phone-only config
    const phoneOnly = createMcpServer(
      { phone: { machine: { provider: phoneFake.provider, from: "snap", lifetimeMinutes: 10 } } },
      makeCtx(root),
      { handleSignals: false },
    );
    expect(phoneOnly.listTools().map((t) => t.name)).toEqual([
      "agenthaul_phone_verify",
      "agenthaul_phone_session",
      "agenthaul_phone_act",
      "agenthaul_reap",
      "agenthaul_probe",
    ]);

    // 3. Custom-tools-only config (no machines)
    const customOnly = createMcpServer(
      {
        tools: {
          ping_custom: defineTool({
            description: "Custom ping",
            input: z.object({ target: z.string() }),
            run: ({ target }) => ({ pong: target }),
          }),
        },
      },
      makeCtx(root),
      { handleSignals: false },
    );
    const tools = customOnly.listTools();
    expect(tools.map((t) => t.name)).toEqual(["agenthaul_tool_ping_custom"]);
    expect(tools[0]!.inputSchema).toMatchObject({
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"],
    });
  });
});

describe("MCP tools/call execution, images, validation, and auto-cleanup", () => {
  test("executes built-in check, run, probe, reap and custom tools without polluting stdout", async () => {
    const root = gitRepo({ "hello.txt": "world" });
    const home = tempDir();
    const provider = localProvider(home);

    const config: AgenthaulConfig = {
      check: {
        machine: { provider, persistent: { name: "local" }, queue: false },
        steps: { lint: "echo lint-ok" },
      },
      tools: {
        greet: defineTool({
          description: "Greet someone",
          input: z.object({ who: z.string().min(1) }),
          run: ({ who }) => ({ message: `hello ${who}` }),
        }),
      },
    };

    const { responses, rawOutput } = await runStdioSession(config, root, [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_check", arguments: {} } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agenthaul_run", arguments: { command: "echo remote-run-output" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agenthaul_probe", arguments: { job: "check" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "agenthaul_reap", arguments: { dryRun: true } } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "agenthaul_tool_greet", arguments: { who: "agent" } },
      }),
    ]);

    // Every line on stdout must be valid JSON-RPC (no stray text from check/run!).
    for (const line of rawOutput.split("\n").filter((l) => l.trim())) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    const checkRes = responses[0]!.result as McpToolResult;
    expect(checkRes.isError).toBeUndefined();
    const checkBody = JSON.parse((checkRes.content[0] as { type: "text"; text: string }).text) as {
      ok: boolean;
      steps: { name: string; ok: boolean }[];
      logsDir: string;
    };
    expect(checkBody.ok).toBe(true);
    expect(checkBody.steps[0]!.name).toBe("lint");
    expect(checkBody.logsDir).toBeTruthy();

    const runRes = responses[1]!.result as McpToolResult;
    const runBody = JSON.parse((runRes.content[0] as { type: "text"; text: string }).text) as {
      ok: boolean;
      code: number;
      output: string;
    };
    expect(runBody.ok).toBe(true);
    expect(runBody.code).toBe(0);
    expect(runBody.output).toContain("remote-run-output");

    const probeRes = responses[2]!.result as McpToolResult;
    const probeBody = JSON.parse((probeRes.content[0] as { type: "text"; text: string }).text) as { provider: string; cpus: number };
    expect(probeBody.provider).toBe("local");
    expect(probeBody.cpus).toBeGreaterThan(0);

    const reapRes = responses[3]!.result as McpToolResult;
    const reapBody = JSON.parse((reapRes.content[0] as { type: "text"; text: string }).text) as { dryRun: boolean };
    expect(reapBody.dryRun).toBe(true);

    const customRes = responses[4]!.result as McpToolResult;
    expect(JSON.parse((customRes.content[0] as { type: "text"; text: string }).text)).toEqual({ message: "hello agent" });
  });

  test("returns validation errors cleanly and rejects unknown tools with -32602", async () => {
    const root = tempDir();
    const config: AgenthaulConfig = {
      tools: {
        strict_tool: defineTool({
          description: "Needs positive count",
          input: z.object({ count: z.number().int().positive() }),
          run: ({ count }) => ({ count }),
        }),
      },
    };

    const { responses } = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_tool_strict_tool", arguments: { count: -3 } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agenthaul_nonexistent", arguments: {} },
      }),
    ]);

    const invalidRes = responses[0]!.result as McpToolResult;
    expect(invalidRes.isError).toBe(true);
    expect((invalidRes.content[0] as { type: "text"; text: string }).text).toContain("count");

    expect(responses[1]!.error).toMatchObject({ code: -32602 });
    expect(responses[1]!.error?.message).toContain("Unknown tool");
  });

  test("returns inline base64 PNG image blocks from agenthaul_phone_verify and agenthaul_phone_act", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Discover" bounds="[0,0][100,100]" /></hierarchy>',
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const { responses } = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_verify",
          arguments: { steps: [{ action: "shot", caption: "Verify home" }] },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_verify",
          arguments: { steps: [{ action: "shot" }], includeImages: false },
        },
      }),
    ]);

    const withImg = responses[0]!.result as McpToolResult;
    expect(withImg.isError).toBeUndefined();
    expect(withImg.content).toHaveLength(2);
    expect(withImg.content[0]!.type).toBe("text");
    expect(withImg.content[1]).toEqual({
      type: "image",
      data: Buffer.from(FAKE_PNG).toString("base64"),
      mimeType: "image/png",
    });

    const withoutImg = responses[1]!.result as McpToolResult;
    expect(withoutImg.content).toHaveLength(1);
    expect(withoutImg.content[0]!.type).toBe("text");
    expect(fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);
  });

  test("agenthaul_phone_verify supports keepOnFailure and returns kept machineId on failure", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>',
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const { responses } = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_verify",
          arguments: {
            steps: [{ action: "tap", label: "MissingButton", retries: 1, delayMs: 1 }],
            keepOnFailure: true,
          },
        },
      }),
    ]);

    const res = responses[0]!.result as McpToolResult;
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { type: "text"; text: string }).text) as {
      ok: boolean;
      kept?: boolean;
      machineId?: string;
    };
    expect(body.ok).toBe(false);
    expect(body.kept).toBe(true);
    expect(body.machineId).toBe("phone-vm-1");
    expect(fake.destroyed).toEqual([]);
  });

  test("tracks interactive phone sessions and auto-destroys leaked open phones when stdin closes", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Settings" bounds="[0,0][200,100]" /></hierarchy>',
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const { responses, server } = await runStdioSession(config, root, [
      // Open phone 1 and act on it (leave it open!)
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_act",
          arguments: { id: "phone-vm-1", steps: [{ action: "ui" }, { action: "shot" }] },
        },
      }),
      // Open phone 2 and explicitly close it via `down`
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "agenthaul_phone_session", arguments: { action: "down", id: "phone-vm-2" } },
      }),
      // Open phone 3 and also leave it open -> stdin closes right after!
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } }),
    ]);

    const actRes = responses[1]!.result as McpToolResult;
    expect(actRes.isError).toBeUndefined();
    expect(actRes.content).toHaveLength(2);
    expect(actRes.content[1]).toEqual({
      type: "image",
      data: Buffer.from(FAKE_PNG).toString("base64"),
      mimeType: "image/png",
    });
    const actText = JSON.parse((actRes.content[0] as { type: "text"; text: string }).text) as { ok: boolean; ui: string };
    expect(actText.ok).toBe(true);
    expect(actText.ui).toContain("100 50 Settings");

    // phone-vm-2 was destroyed explicitly; phone-vm-1 and phone-vm-3 were auto-destroyed on session close!
    expect(fake.created).toEqual(["phone-vm-1", "phone-vm-2", "phone-vm-3"]);
    expect([...fake.destroyed].sort()).toEqual(["phone-vm-1", "phone-vm-2", "phone-vm-3"]);
    expect(server.activePhoneIds()).toEqual([]);
  });
});

describe("agenthaul mcp init", () => {
  test("writes .mcp.json, merges with existing servers, respects --force, and works without agenthaul.config.ts", async () => {
    const dir = tempDir("agenthaul-mcp-init-");
    const target = join(dir, ".mcp.json");

    // Works via CLI even with no agenthaul.config.ts and no git repo.
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const code = await main(["mcp", "init", "--path", target, "--command", "npx agenthaul mcp"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(existsSync(target)).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
      mcpServers: {
        agenthaul: { command: "npx", args: ["agenthaul", "mcp"] },
      },
    });

    // Existing entry skipped without --force.
    const skipped = initMcpConfig({ path: target, command: "bunx agenthaul mcp" });
    expect(skipped.skipped).toBe(true);
    expect(skipped.written).toBe(false);

    // Preserves other servers when merging and overwrites agenthaul with --force.
    writeFileSync(
      target,
      JSON.stringify({ mcpServers: { other: { command: "other-mcp", args: [] }, agenthaul: { command: "old", args: [] } } }),
    );
    const forced = initMcpConfig({ path: target, command: "agenthaul", force: true });
    expect(forced.written).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
      mcpServers: {
        other: { command: "other-mcp", args: [] },
        agenthaul: { command: "agenthaul", args: ["mcp"] },
      },
    });

    // `--path -` returns snippet without writing a file.
    const printed = initMcpConfig({ path: "-", config: "custom.config.ts" });
    expect(printed.written).toBe(false);
    expect(JSON.parse(printed.snippet)).toEqual({
      mcpServers: {
        agenthaul: buildMcpEntry(undefined, "custom.config.ts"),
      },
    });
  });
});
