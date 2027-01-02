import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { main } from "../src/cli.js";
import { defineConfig, defineTool, makeCtx, runCustomTool, validateConfig, type AgenthaulConfig } from "../src/config.js";
import { AGENTHAUL_LABEL, DEFAULT_PROBE_LIFETIME_MINUTES } from "../src/core/machine.js";
import type { CreateInput, Provider } from "../src/core/provider.js";
import { listActiveSessions, recordUsageSession, registerActiveSession, withUsageLedger } from "../src/core/usage.js";
import { buildMcpEntry, initMcpConfig } from "../src/mcp/init.js";
import {
  createMcpServer,
  type JsonRpcNotification,
  type JsonRpcResponse as SdkResponse,
  type McpServerOptions,
  type McpToolResult,
} from "../src/mcp/server.js";
import { PROJECT_LABEL, projectIsolationKey } from "../src/phone/index.js";
import { githubPrArtifactSink, localSink } from "../src/sinks/index.js";
import { connectMcp, listTools, FAKE_PNG, fakePhoneProvider, gitRepo, localProvider, tempDir } from "./helpers.js";

type JsonRpcResponse = SdkResponse & { result?: unknown; error?: { code: number; message: string } };
type StdioMessage = JsonRpcResponse | JsonRpcNotification;

function isNotification(msg: StdioMessage): msg is JsonRpcNotification {
  return !("id" in msg);
}

function isResponse(msg: StdioMessage): msg is JsonRpcResponse {
  return "id" in msg;
}

function responseById(responses: readonly JsonRpcResponse[], id: string | number | null): JsonRpcResponse {
  const found = responses.find((r) => r.id === id);
  if (!found) throw new Error(`Missing JSON-RPC response for id=${String(id)}`);
  return found;
}

async function runStdioSession(
  config: AgenthaulConfig,
  root: string,
  lines: readonly string[],
  options: Omit<McpServerOptions, "input" | "output" | "handleSignals"> = {},
) {
  const client = startStdioClient(config, root, options);
  try {
    const requests = lines.map(line => JSON.parse(line) as { id?: number });
    for (const request of requests) client.send(request);
    await Promise.all(requests.map(({ id }) => id === undefined ? undefined : client.waitResponse(id)));
    return { ...client, rawOutput: client.rawOutput() };
  } finally {
    await client.close();
  }
}

interface InteractiveMcpClient {
  send(message: Record<string, unknown> | string): void;
  waitResponse(id: string | number, timeoutMs?: number): Promise<JsonRpcResponse>;
  waitNotifications(count: number, timeoutMs?: number): Promise<JsonRpcNotification[]>;
  close(): Promise<void>;
  readonly messages: StdioMessage[];
  readonly responses: JsonRpcResponse[];
  readonly notifications: JsonRpcNotification[];
  readonly rawOutput: () => string;
  readonly server: ReturnType<typeof createMcpServer>;
}

function startStdioClient(
  config: AgenthaulConfig,
  root: string,
  options: Omit<McpServerOptions, "input" | "output" | "handleSignals"> = {},
): InteractiveMcpClient {
  const input = new PassThrough();
  const output = new PassThrough();
  let rawOutput = "";
  const messages: StdioMessage[] = [];
  const responses: JsonRpcResponse[] = [];
  const notifications: JsonRpcNotification[] = [];
  const waiters: Array<() => void> = [];

  createInterface({ input: output }).on("line", line => {
    rawOutput += line + "\n";
    const parsed = JSON.parse(line) as StdioMessage;
    messages.push(parsed);
    if (isResponse(parsed)) responses.push(parsed);
    else notifications.push(parsed);
    for (const wake of waiters.splice(0)) wake();
  });

  const server = createMcpServer(config, makeCtx(root), { ...options, input, output, handleSignals: false });
  const done = server.start();

  const waitUntil = async (predicate: () => boolean, timeoutMs: number, label: string): Promise<void> => {
    if (predicate()) return;
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for ${label}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  return {
    send(message) {
      input.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    },
    async waitResponse(id, timeoutMs = 5_000) {
      await waitUntil(() => responses.some((r) => r.id === id), timeoutMs, `response id=${String(id)}`);
      return responseById(responses, id);
    },
    async waitNotifications(count, timeoutMs = 5_000) {
      await waitUntil(() => notifications.length >= count, timeoutMs, `${count} notification(s)`);
      return [...notifications];
    },
    async close() {
      input.end();
      await done;
    },
    messages,
    responses,
    notifications,
    rawOutput: () => rawOutput,
    server,
  };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

  test("legacy defineTool transforms input exactly once through the CLI runner and MCP", async () => {
    const ctx = makeCtx(tempDir());
    const echo = defineTool({
      description: "Append one exclamation mark",
      input: z.object({ value: z.string().transform(value => value + "!") }),
      run: ({ value }) => value,
    });
    const input = { value: "hi" };
    const client = await connectMcp(createMcpServer({ tools: { echo } }, ctx));
    try {
      const result = await client.callTool({ name: "agenthaul_tool_echo", arguments: input });
      expect(result.content).toEqual([{ type: "text", text: "hi!" }]);
      expect(await runCustomTool(echo, input, ctx)).toBe("hi!");
      await expect(runCustomTool(echo, { value: 42 }, ctx)).rejects.toThrow("value");
      expect((await client.callTool({ name: "agenthaul_tool_echo", arguments: { value: 42 } })).isError).toBe(true);
    } finally {
      await client.close();
    }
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
  test("handles initialize, notifications/initialized, ping and unknown method", async () => {
    const root = tempDir();
    const { responses } = await runStdioSession({}, root, [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "unknown/method" }),
    ]);

    expect(responses).toHaveLength(3);
    expect(responseById(responses, 1)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { resources: {} },
        serverInfo: { name: "agenthaul" },
      },
    });
    expect(responseById(responses, 2)).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(responseById(responses, 3)).toMatchObject({ jsonrpc: "2.0", id: 3, error: { code: -32601 } });
  });

  test("the SDK skips malformed input and continues reading requests", async () => {
    const client = startStdioClient({}, tempDir());
    try {
      client.send("{not valid json");
      client.send({ jsonrpc: "2.0", id: 1, method: "ping" });
      expect(await client.waitResponse(1)).toMatchObject({ result: {} });
    } finally {
      await client.close();
    }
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
    expect((await listTools(checkOnly)).map((t) => t.name)).toEqual([
      "agenthaul_check",
      "agenthaul_run",
      "agenthaul_job",
      "agenthaul_reap",
      "agenthaul_probe",
      "agenthaul_usage",
      "agenthaul_progress_state",
    ]);

    // 2. Phone-only config
    const phoneOnly = createMcpServer(
      { phone: { machine: { provider: phoneFake.provider, from: "snap", lifetimeMinutes: 10 } } },
      makeCtx(root),
      { handleSignals: false },
    );
    expect((await listTools(phoneOnly)).map((t) => t.name)).toEqual([
      "agenthaul_phone_verify",
      "agenthaul_phone_session",
      "agenthaul_phone_snapshot",
      "agenthaul_phone_act",
      "agenthaul_phone_maestro",
      "agenthaul_phone_shard",
      "agenthaul_job",
      "agenthaul_publish",
      "agenthaul_reap",
      "agenthaul_probe",
      "agenthaul_usage",
      "agenthaul_progress_state",
    ]);

    // 3. Sinks-only config
    const sinksOnly = createMcpServer(
      { sinks: { default: localSink({ dir: tempDir() }) } },
      makeCtx(root),
      { handleSignals: false },
    );
    expect((await listTools(sinksOnly)).map((t) => t.name)).toEqual(["agenthaul_publish", "agenthaul_progress_state"]);

    // 4. Cache-only config
    const cacheOnly = createMcpServer(
      { cache: { url: "https://cache.example.test", allowAnonymous: true } },
      makeCtx(root),
      { handleSignals: false },
    );
    expect((await listTools(cacheOnly)).map((t) => t.name)).toEqual(["agenthaul_cache_status", "agenthaul_progress_state"]);

    // 5. Usage-only config
    const usageOnly = createMcpServer(
      { usage: { warnAt: 0.75 } },
      makeCtx(root),
      { handleSignals: false },
    );
    expect((await listTools(usageOnly)).map((t) => t.name)).toEqual(["agenthaul_usage", "agenthaul_progress_state"]);

    // 6. Custom-tools-only config (no machines/sinks/cache/usage)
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
    const tools = await listTools(customOnly);
    expect(tools.map((t) => t.name)).toEqual(["agenthaul_tool_ping_custom", "agenthaul_progress_state"]);
    expect(tools[0]!.inputSchema).toMatchObject({
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"],
    });
  });
});

describe("MCP concurrency, progress streaming, and cancellation", () => {
  test("ping, tools/list, and fast tools/call respond immediately while slow tools are in flight", async () => {
    const root = tempDir();
    const slowGate = deferred<void>();
    const slowStarted = deferred<void>();

    const config: AgenthaulConfig = {
      tools: {
        slow_job: defineTool({
          description: "Blocks until released",
          run: async () => {
            slowStarted.resolve();
            await slowGate.promise;
            return { done: "slow" };
          },
        }),
        fast_job: defineTool({
          description: "Resolves immediately",
          run: () => ({ done: "fast" }),
        }),
      },
    };

    const client = startStdioClient(config, root);
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_tool_slow_job", arguments: {} } });
      await slowStarted.promise;

      // While id=1 is blocked, ping, tools/list, and fast_job must complete right away.
      client.send({ jsonrpc: "2.0", id: 2, method: "ping" });
      client.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      client.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "agenthaul_tool_fast_job", arguments: {} } });

      const [pingRes, listRes, fastRes] = await Promise.all([
        client.waitResponse(2),
        client.waitResponse(3),
        client.waitResponse(4),
      ]);

      expect(pingRes).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
      expect((listRes.result as { tools: unknown[] }).tools).toHaveLength(3);
      expect(JSON.parse(((fastRes.result as McpToolResult).content[0] as { text: string }).text)).toEqual({ done: "fast" });
      // Slow tool must still be in-flight at this point!
      expect(client.responses.some((r) => r.id === 1)).toBe(false);

      slowGate.resolve();
      const slowRes = await client.waitResponse(1);
      expect(JSON.parse(((slowRes.result as McpToolResult).content[0] as { text: string }).text)).toEqual({ done: "slow" });
    } finally {
      slowGate.resolve();
      await client.close();
    }
  });

  test("serializes concurrent calls on the same phone id while running different phones concurrently", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>',
    });

    const ui1Started = deferred<void>();
    const ui1Release = deferred<void>();
    const ui2Started = deferred<void>();
    const ui2Release = deferred<void>();
    const callOrder: string[] = [];
    let interceptUi = false;
    let vm1UiCalls = 0;

    const origExec = fake.provider.exec.bind(fake.provider);
    fake.provider.exec = async (id, script, opts) => {
      if (interceptUi && script.includes("uiautomator") && script.includes("dump")) {
        if (id === "phone-vm-1") {
          vm1UiCalls += 1;
          const seq = vm1UiCalls;
          callOrder.push(`vm1-start-${seq}`);
          if (seq === 1) {
            ui1Started.resolve();
            await ui1Release.promise;
          }
          callOrder.push(`vm1-end-${seq}`);
        } else if (id === "phone-vm-2") {
          callOrder.push("vm2-start");
          ui2Started.resolve();
          await ui2Release.promise;
          callOrder.push("vm2-end");
        }
      }
      return origExec(id, script, opts);
    };

    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    try {
      // Open two phones.
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      await client.waitResponse(1);
      client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      await client.waitResponse(2);

      // Boot also dumps the UI to check for ANR dialogs. Only block the acts below.
      interceptUi = true;
      client.send({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "agenthaul_phone_act", arguments: { id: "phone-vm-1", steps: [{ action: "ui" }] } },
      });
      await ui1Started.promise;

      client.send({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "agenthaul_phone_act", arguments: { id: "phone-vm-1", steps: [{ action: "ui" }] } },
      });
      client.send({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "agenthaul_phone_act", arguments: { id: "phone-vm-2", steps: [{ action: "ui" }] } },
      });

      // phone-vm-2 MUST start while phone-vm-1 #1 is still blocked!
      await ui2Started.promise;
      expect(callOrder).toEqual(["vm1-start-1", "vm2-start"]);

      // Finish vm2 while vm1 #1 is still running; vm1 #2 must NOT have started yet!
      ui2Release.resolve();
      const res12 = await client.waitResponse(12);
      expect((res12.result as McpToolResult).isError).toBeUndefined();
      expect(callOrder).toEqual(["vm1-start-1", "vm2-start", "vm2-end"]);

      // Now release vm1 #1 -> vm1 #2 runs strictly after vm1 #1 ends.
      ui1Release.resolve();
      const [res10, res11] = await Promise.all([client.waitResponse(10), client.waitResponse(11)]);
      expect((res10.result as McpToolResult).isError).toBeUndefined();
      expect((res11.result as McpToolResult).isError).toBeUndefined();
      expect(callOrder).toEqual(["vm1-start-1", "vm2-start", "vm2-end", "vm1-end-1", "vm1-start-2", "vm1-end-2"]);
    } finally {
      ui1Release.resolve();
      ui2Release.resolve();
      await client.close();
    }
  });

  test("streams monotonic notifications/progress stage + heartbeat updates for phone_verify and stops before response", async () => {
    const root = tempDir("agenthaul-mcp-progress-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");

    const polling = deferred<void>();
    const maestroGate = deferred<void>();
    const fake = fakePhoneProvider({
      maestroExitCode: 0,
      maestroShots: ["home.png"],
      logcat: "ReactNativeJS: OK\n",
    });
    const origExec = fake.provider.exec.bind(fake.provider);
    fake.provider.exec = async (id, script, opts) => {
      if (script.includes('echo "AGENTHAUL-JOB')) {
        polling.resolve();
        await maestroGate.promise;
      }
      return origExec(id, script, opts);
    };

    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root, { progressHeartbeatMs: 25, progressThrottleMs: 10 });
    try {
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_verify",
          arguments: { flow: ".maestro/smoke.yaml", failOn: ["FATAL"] },
          _meta: { progressToken: "verify-tok-1" },
        },
      });

      // Wait until stage notifications + at least one heartbeat have arrived while Maestro is running.
      await polling.promise;
      await client.waitNotifications(client.notifications.length + 1, 3_000);

      // Ping must still succeed concurrently during the blocked Maestro run!
      client.send({ jsonrpc: "2.0", id: 2, method: "ping" });
      expect(await client.waitResponse(2)).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

      maestroGate.resolve();
      const verifyRes = await client.waitResponse(1);
      expect((verifyRes.result as McpToolResult).isError).toBeUndefined();

      // Wait longer than heartbeat interval to confirm NO notifications arrive after the response!
      const countAtResponse = client.notifications.length;
      await new Promise((r) => setTimeout(r, 70));
      expect(client.notifications.length).toBe(countAtResponse);

      // Check progress notification format, monotonicity, stages, and heartbeat.
      const progressMsgs = client.notifications.filter((n) => n.method === "notifications/progress");
      expect(progressMsgs.length).toBeGreaterThanOrEqual(5);

      let prevProgress = 0;
      const texts: string[] = [];
      for (const n of progressMsgs) {
        expect(n.params?.progressToken).toBe("verify-tok-1");
        const p = n.params?.progress as number;
        expect(p).toBeGreaterThan(prevProgress);
        prevProgress = p;
        texts.push(String(n.params?.message ?? ""));
      }
      expect(texts.some((t) => t.includes("Booting cloud phone"))).toBe(true);
      expect(texts.some((t) => t.includes("Phone ready"))).toBe(true);
      expect(texts.some((t) => t.includes("Running Maestro flows"))).toBe(true);
      expect(texts.some((t) => t.includes("Maestro startup... ("))).toBe(true);
      expect(texts.some((t) => t.startsWith("VM create ok "))).toBe(true);
      expect(texts.some((t) => t.startsWith("Quick Boot ok "))).toBe(true);
      expect(texts.some((t) => t.startsWith("cleanup ok "))).toBe(true);
      expect(texts.some((t) => t.includes("Destroying cloud phone"))).toBe(true);

      // Every notification for verify-tok-1 must appear BEFORE the id=1 response on stdout.
      const respIdx = client.messages.findIndex((m) => isResponse(m) && m.id === 1);
      const lastProgIdx = client.messages.findLastIndex((m) => isNotification(m) && m.method === "notifications/progress");
      expect(lastProgIdx).toBeLessThan(respIdx);
    } finally {
      maestroGate.resolve();
      await client.close();
    }
  });

  test("emits notifications/progress for check, run, and phone_session(up) only when progressToken is provided", async () => {
    const root = gitRepo({ "hello.txt": "world" });
    const home = tempDir();
    const provider = localProvider(home);
    const fakePhone = fakePhoneProvider();

    const config: AgenthaulConfig = {
      check: {
        machine: { provider, persistent: { name: "local" }, queue: false },
        steps: { lint: "echo lint-ok" },
      },
      run: {
        machine: { provider: localProvider(tempDir()), persistent: { name: "local" }, queue: false },
      },
      phone: {
        machine: { provider: fakePhone.provider, from: "snap", lifetimeMinutes: 10 },
      },
    };

    // With progressToken -> notifications emitted for each tool
    const withTokens = await runStdioSession(
      config,
      root,
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "agenthaul_check", arguments: {}, _meta: { progressToken: "tok-check" } },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "agenthaul_run", arguments: { command: "echo run-line" }, _meta: { progressToken: "tok-run" } },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "agenthaul_phone_session", arguments: { action: "up" }, _meta: { progressToken: 42 } },
        }),
      ],
      { progressThrottleMs: 0 },
    );

    const byToken = (tok: string | number) =>
      withTokens.notifications.filter((n) => n.method === "notifications/progress" && n.params?.progressToken === tok);
    expect(byToken("tok-check").length).toBeGreaterThanOrEqual(2);
    expect(byToken("tok-run").length).toBeGreaterThanOrEqual(2);
    expect(byToken(42).length).toBeGreaterThanOrEqual(2);

    // Without progressToken -> zero progress notifications emitted
    const withoutTokens = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_phone_session", arguments: { action: "up" } },
      }),
    ]);
    expect(withoutTokens.notifications).toHaveLength(0);
  });

  test("notifications/cancelled stops progress and suppresses response for the cancelled request", async () => {
    const root = tempDir();
    const started = deferred<void>();
    const gate = deferred<void>();

    const config: AgenthaulConfig = {
      tools: {
        cancellable: defineTool({
          description: "Slow tool",
          run: async () => {
            started.resolve();
            await gate.promise;
            return { finished: true };
          },
        }),
      },
    };

    const client = startStdioClient(config, root, { progressHeartbeatMs: 20 });
    try {
      client.send({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "agenthaul_tool_cancellable", arguments: {}, _meta: { progressToken: "cancel-tok" } },
      });
      await started.promise;
      await client.waitNotifications(1, 2_000);

      client.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 99, reason: "user aborted" },
      });
      // Give the notification a turn to process, then verify no further heartbeats arrive.
      client.send({ jsonrpc: "2.0", id: 100, method: "ping" });
      await client.waitResponse(100);
      const countAfterCancel = client.notifications.length;

      await new Promise((r) => setTimeout(r, 60));
      expect(client.notifications.length).toBe(countAfterCancel);

      // Even after the underlying handler resolves, no response is emitted for id=99.
      gate.resolve();
      await client.close();
      expect(client.responses.some((r) => r.id === 99)).toBe(false);
    } finally {
      gate.resolve();
    }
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
      run: {
        machine: { provider: localProvider(tempDir()), persistent: { name: "local" }, queue: false },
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

    const checkRes = responseById(responses, 1).result as McpToolResult;
    expect(checkRes.isError).toBeUndefined();
    const checkBody = JSON.parse((checkRes.content[0] as { type: "text"; text: string }).text) as {
      ok: boolean;
      steps: { name: string; ok: boolean }[];
      logsDir: string;
    };
    expect(checkBody.ok).toBe(true);
    expect(checkBody.steps[0]!.name).toBe("lint");
    expect(checkBody.logsDir).toBeTruthy();

    const runRes = responseById(responses, 2).result as McpToolResult;
    const runBody = JSON.parse((runRes.content[0] as { type: "text"; text: string }).text) as {
      ok: boolean;
      code: number;
      output: string;
    };
    expect(runBody.ok).toBe(true);
    expect(runBody.code).toBe(0);
    expect(runBody.output).toContain("remote-run-output");

    const probeRes = responseById(responses, 3).result as McpToolResult;
    const probeBody = JSON.parse((probeRes.content[0] as { type: "text"; text: string }).text) as { provider: string; cpus: number };
    expect(probeBody.provider).toBe("local");
    expect(probeBody.cpus).toBeGreaterThan(0);

    const reapRes = responseById(responses, 4).result as McpToolResult;
    const reapBody = JSON.parse((reapRes.content[0] as { type: "text"; text: string }).text) as { dryRun: boolean };
    expect(reapBody.dryRun).toBe(true);

    const customRes = responseById(responses, 5).result as McpToolResult;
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

    const invalidRes = responseById(responses, 1).result as McpToolResult;
    expect(invalidRes.isError).toBe(true);
    expect((invalidRes.content[0] as { type: "text"; text: string }).text).toContain("count");

    const unknownRes = responseById(responses, 2);
    expect(unknownRes.error).toMatchObject({ code: -32602 });
    expect(unknownRes.error?.message).toContain("agenthaul_nonexistent");
  });

  test("returns screenshot paths/metadata by default and inline base64 PNG blocks when includeImages is true", async () => {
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
          arguments: { steps: [{ action: "shot", caption: "Verify home" }], includeImages: true },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_verify",
          arguments: { steps: [{ action: "shot" }] },
        },
      }),
    ]);

    const withImg = responseById(responses, 1).result as McpToolResult;
    expect(withImg.isError).toBeUndefined();
    expect(withImg.content).toHaveLength(2);
    expect(withImg.content[0]!.type).toBe("text");
    const summary = JSON.parse((withImg.content[0] as { text: string }).text) as { act: object; screenshots: object[] };
    expect(summary.screenshots).toEqual([
      {
        path: expect.any(String),
        caption: "Verify home",
        mimeType: "image/png",
        bytes: FAKE_PNG.byteLength,
        width: 1,
        height: 1,
        sha256: expect.any(String),
        inline: true,
      },
    ]);
    expect(summary.act).not.toHaveProperty("shots");
    expect(withImg.content[1]).toEqual({
      type: "image",
      data: Buffer.from(FAKE_PNG).toString("base64"),
      mimeType: "image/png",
    });

    const withoutImg = responseById(responses, 2).result as McpToolResult;
    expect(withoutImg.content).toHaveLength(1);
    expect(withoutImg.content[0]!.type).toBe("text");
    const defaultSummary = JSON.parse((withoutImg.content[0] as { text: string }).text) as { screenshots: object[] };
    expect(defaultSummary.screenshots).toEqual([
      {
        path: expect.any(String),
        mimeType: "image/png",
        bytes: FAKE_PNG.byteLength,
        width: 1,
        height: 1,
        sha256: expect.any(String),
      },
    ]);
    expect([...fake.destroyed].sort()).toEqual(["phone-vm-1", "phone-vm-2"]);
  });

  test("agenthaul_phone_verify supports keepOnFailure and returns kept machineId on failure", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>',
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const { responses, notifications } = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_verify",
          _meta: { progressToken: "keep-phone" },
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
    const progressMessages = notifications.map((notification) => notification.params?.message);
    expect(progressMessages).toContain("Keeping cloud phone (phone-vm-1) running after verification failure.");
    expect(progressMessages).not.toContain("Destroying cloud phone (phone-vm-1)...");
  });

  test("tracks interactive phone sessions and auto-destroys leaked open phones when stdin closes", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Settings" bounds="[0,0][200,100]" /></hierarchy>',
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    // Open phone 1 and act on it (leave it open!)
    client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
    const up1 = JSON.parse(((await client.waitResponse(1)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as {
      id: string;
    };
    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "agenthaul_phone_act",
        arguments: { id: up1.id, steps: [{ action: "ui" }, { action: "shot" }] },
      },
    });
    const actRes = (await client.waitResponse(2)).result as McpToolResult;

    // Open phone 2 and explicitly close it via `down`
    client.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
    const up2 = JSON.parse(((await client.waitResponse(3)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as {
      id: string;
    };
    client.send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "agenthaul_phone_session", arguments: { action: "down", id: up2.id } },
    });
    await client.waitResponse(4);

    // Open phone 3 and also leave it open -> stdin closes right after!
    client.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
    await client.waitResponse(5);
    await client.close();

    expect(actRes.isError).toBeUndefined();
    expect(actRes.content).toHaveLength(1);
    const actText = JSON.parse((actRes.content[0] as { type: "text"; text: string }).text) as { ok: boolean; ui: string };
    expect(actText).toMatchObject({
      ok: true,
      shots: [{ path: expect.any(String), mimeType: "image/png", bytes: FAKE_PNG.byteLength, width: 1, height: 1 }],
    });
    expect(actText).not.toHaveProperty("screenshots");
    expect(actText.ui).toContain("100 50 Settings");

    // phone-vm-2 was destroyed explicitly; phone-vm-1 and phone-vm-3 were auto-destroyed on session close!
    expect(fake.created).toEqual(["phone-vm-1", "phone-vm-2", "phone-vm-3"]);
    expect([...fake.destroyed].sort()).toEqual(["phone-vm-1", "phone-vm-2", "phone-vm-3"]);
    expect(client.server.activePhoneIds()).toEqual([]);
  });

  test("phone_session(down) waits for an in-flight act on the same phone id before destroying it", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Ready" bounds="[0,0][100,100]" /></hierarchy>',
    });
    const actStarted = deferred<void>();
    const actRelease = deferred<void>();
    const order: string[] = [];
    let interceptUi = false;

    const origExec = fake.provider.exec.bind(fake.provider);
    fake.provider.exec = async (id, script, opts) => {
      if (interceptUi && script.includes("uiautomator") && script.includes("dump")) {
        order.push("act:start");
        actStarted.resolve();
        await actRelease.promise;
        order.push("act:end");
      }
      return origExec(id, script, opts);
    };
    const origDestroy = fake.provider.destroy.bind(fake.provider);
    fake.provider.destroy = async (id) => {
      order.push(`destroy:${id}`);
      return origDestroy(id);
    };

    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      await client.waitResponse(1);

      interceptUi = true;
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agenthaul_phone_act", arguments: { id: "phone-vm-1", steps: [{ action: "ui" }] } },
      });
      await actStarted.promise;

      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_phone_session", arguments: { action: "down", id: "phone-vm-1" } },
      });

      // Give down a tick; it must not destroy while act is still running.
      await new Promise((r) => setTimeout(r, 20));
      expect(order).toEqual(["act:start"]);

      actRelease.resolve();
      const [actRes, downRes] = await Promise.all([client.waitResponse(2), client.waitResponse(3)]);
      expect((actRes.result as McpToolResult).isError).toBeUndefined();
      expect((downRes.result as McpToolResult).isError).toBeUndefined();
      expect(order).toEqual(["act:start", "act:end", "destroy:phone-vm-1"]);
    } finally {
      actRelease.resolve();
      await client.close();
    }
  });
});

describe("MCP new tools: agenthaul_phone_maestro, agenthaul_publish, agenthaul_usage, agenthaul_cache_status", () => {
  test("agenthaul_phone_maestro runs Maestro on an open session, returns inline PNGs, and enforces logcatFailOn", async () => {
    const root = tempDir("agenthaul-mcp-maestro-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");

    let logcatLine = "ReactNativeJS: OK\n";
    const fake = fakePhoneProvider({
      maestroExitCode: 0,
      maestroShots: ["01-home.png", "02-detail.png"],
      logcat: () => logcatLine,
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      const up = JSON.parse(((await client.waitResponse(1)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as {
        id: string;
      };

      const outDir = join(root, "maestro-out");
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_maestro",
          arguments: { id: up.id, flow: ".maestro/smoke.yaml", out: outDir, includeImages: true, logcatFailOn: ["Font loading failed"] },
          _meta: { progressToken: "maestro-tok" },
        },
      });
      const okRes = (await client.waitResponse(2)).result as McpToolResult;
      expect(okRes.isError).toBeUndefined();
      // 1 JSON summary block + 1 inline PNG block (the 2nd identical FAKE_PNG is deduplicated)
      expect(okRes.content).toHaveLength(2);
      expect(okRes.content[1]).toEqual({ type: "image", data: Buffer.from(FAKE_PNG).toString("base64"), mimeType: "image/png" });
      const summary = JSON.parse((okRes.content[0] as { text: string }).text) as {
        ok: boolean;
        id: string;
        outDir: string;
        maestro: { code: number; files: string[] };
        screenshots: { path: string; inline?: boolean; inlineOmittedReason?: string }[];
        logcat: { hits: string[]; logFile: string };
      };
      expect(summary.ok).toBe(true);
      expect(summary.id).toBe(up.id);
      expect(summary.outDir).toBe(outDir);
      expect(summary.maestro.code).toBe(0);
      expect(summary.screenshots).toHaveLength(2);
      expect(summary.screenshots[0]!.inline).toBe(true);
      expect(summary.screenshots[1]!.inline).toBe(false);
      expect(summary.screenshots[1]!.inlineOmittedReason).toBe("duplicate");
      expect(summary.logcat.hits).toEqual([]);
      expect(existsSync(summary.logcat.logFile)).toBe(true);
      expect(existsSync(join(outDir, "01-home.png"))).toBe(true);
      // Session remains open (not destroyed by phone_maestro)!
      expect(fake.destroyed).toEqual([]);
      expect(client.notifications.some((n) => n.params?.progressToken === "maestro-tok")).toBe(true);

      // Now trigger a logcatFailOn match and omit images.
      logcatLine = "ReactNativeJS: Font loading failed for Inter\n";
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_maestro",
          arguments: { id: up.id, flow: ".maestro/smoke.yaml", includeImages: false, logcatFailOn: ["Font loading failed"] },
        },
      });
      const failRes = (await client.waitResponse(3)).result as McpToolResult;
      expect(failRes.isError).toBe(true);
      expect(failRes.content).toHaveLength(1);
      const failBody = JSON.parse((failRes.content[0] as { text: string }).text) as {
        ok: boolean;
        logcat: { hits: string[] };
        error: string;
      };
      expect(failBody.ok).toBe(false);
      expect(failBody.logcat.hits).toEqual(["ReactNativeJS: Font loading failed for Inter"]);
      expect(failBody.error).toContain("logcatFailOn");
    } finally {
      await client.close();
    }
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
  });

  test("agenthaul_phone_maestro reports non-zero Maestro exit as isError while still returning captured PNGs", async () => {
    const root = tempDir("agenthaul-mcp-maestro-fail-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/fail.yaml"), "appId: ${APP_ID}\n");

    const fake = fakePhoneProvider({ maestroExitCode: 1, maestroShots: ["crash.png"] });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      const up = JSON.parse(((await client.waitResponse(1)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as {
        id: string;
      };
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agenthaul_phone_maestro", arguments: { id: up.id, flow: ".maestro/fail.yaml", includeImages: true } },
      });
      const res = (await client.waitResponse(2)).result as McpToolResult;
      expect(res.isError).toBe(true);
      expect(res.content).toHaveLength(2);
      const body = JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean; error: string; maestro: { code: number } };
      expect(body.ok).toBe(false);
      expect(body.maestro.code).toBe(1);
      expect(body.error).toContain("Maestro exited with code 1");
    } finally {
      await client.close();
    }
  });

  test("agenthaul_phone_maestro attaches to an untracked phone id without destroying it on session close", async () => {
    const root = tempDir("agenthaul-mcp-maestro-attach-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");

    const fake = fakePhoneProvider({ maestroExitCode: 0, maestroShots: ["attached.png"] });
    // Pre-create a phone outside this MCP server session owned by this project.
    const externalId = await fake.provider.create({
      from: "snap",
      lifetimeMinutes: 15,
      labels: { [AGENTHAUL_LABEL]: "phone", [PROJECT_LABEL]: projectIsolationKey(root) },
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const { responses } = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_phone_maestro", arguments: { id: externalId, flow: ".maestro/smoke.yaml" } },
      }),
    ]);

    const res = responseById(responses, 1).result as McpToolResult;
    expect(res.isError).toBeUndefined();
    expect(res.content).toHaveLength(1);
    const body = JSON.parse((res.content[0] as { text: string }).text) as { screenshots: { path: string }[] };
    expect(body.screenshots).toHaveLength(1);
    // Untracked phone must NOT be destroyed when the MCP session closes!
    expect(fake.destroyed).toEqual([]);
  });

  test("phone_act, phone_maestro, and phone_session(down) reject unowned phones without calling lookup or destroy", async () => {
    const root = tempDir("agenthaul-mcp-ownership-owner-");
    const otherRoot = tempDir("agenthaul-mcp-ownership-other-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");

    const fake = fakePhoneProvider({ maestroExitCode: 0 });
    const lookupCalls: string[] = [];
    const origLookup = fake.provider.lookup.bind(fake.provider);
    fake.provider.lookup = async (ref) => {
      lookupCalls.push(ref.id ?? ref.name ?? "");
      return origLookup(ref);
    };

    const otherProjectPhoneId = await fake.provider.create({
      from: "snap",
      lifetimeMinutes: 15,
      labels: { [AGENTHAUL_LABEL]: "phone", [PROJECT_LABEL]: projectIsolationKey(otherRoot) },
    });
    const checkVmId = await fake.provider.create({
      from: "snap",
      lifetimeMinutes: 15,
      labels: { [AGENTHAUL_LABEL]: "check", [PROJECT_LABEL]: projectIsolationKey(root) },
    });
    const unlabelledVmId = await fake.provider.create({
      from: "snap",
      lifetimeMinutes: 15,
      labels: {},
    });

    // Override list() so the unlabelled VM truly carries no labels at all (not even fakePhoneProvider's default).
    const origList = fake.provider.list!;
    fake.provider.list = async () =>
      (await origList()).map((m) => (m.id === unlabelledVmId ? { id: m.id, state: m.state, labels: {} } : m));

    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    try {
      let reqId = 1;
      const callsFor = (id: string) => [
        { name: "agenthaul_phone_act", arguments: { id, steps: [{ action: "ui" }] } },
        { name: "agenthaul_phone_maestro", arguments: { id, flow: ".maestro/smoke.yaml" } },
        { name: "agenthaul_phone_session", arguments: { action: "down", id } },
      ];

      for (const targetId of [otherProjectPhoneId, checkVmId, unlabelledVmId]) {
        for (const params of callsFor(targetId)) {
          const id = reqId++;
          client.send({ jsonrpc: "2.0", id, method: "tools/call", params });
          const res = (await client.waitResponse(id)).result as McpToolResult;
          expect(res.isError).toBe(true);
        }
      }
      expect(lookupCalls).toEqual([]);
      expect(fake.destroyed).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("phone_act, phone_maestro, and phone_session(down) reject untracked ids when provider lacks list() while allowing tracked sessions", async () => {
    const root = tempDir("agenthaul-mcp-ownership-nolist-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");

    const fake = fakePhoneProvider({ maestroExitCode: 0 });
    const lookupCalls: string[] = [];
    const origLookup = fake.provider.lookup.bind(fake.provider);
    fake.provider.lookup = async (ref) => {
      lookupCalls.push(ref.id ?? ref.name ?? "");
      return origLookup(ref);
    };

    const untrackedId = await fake.provider.create({
      from: "snap",
      lifetimeMinutes: 15,
      labels: { [AGENTHAUL_LABEL]: "phone", [PROJECT_LABEL]: projectIsolationKey(root) },
    });

    const providerWithoutList: Provider = { ...fake.provider };
    delete providerWithoutList.list;

    const config: AgenthaulConfig = {
      phone: { machine: { provider: providerWithoutList, from: "snap", lifetimeMinutes: 15 } },
    };

    const client = startStdioClient(config, root);
    try {
      const calls = [
        { name: "agenthaul_phone_act", arguments: { id: untrackedId, steps: [{ action: "ui" }] } },
        { name: "agenthaul_phone_maestro", arguments: { id: untrackedId, flow: ".maestro/smoke.yaml" } },
        { name: "agenthaul_phone_session", arguments: { action: "down", id: untrackedId } },
      ];
      let reqId = 1;
      for (const params of calls) {
        const id = reqId++;
        client.send({ jsonrpc: "2.0", id, method: "tools/call", params });
        const res = (await client.waitResponse(id)).result as McpToolResult;
        expect(res.isError).toBe(true);
        const text = (res.content[0] as { text: string }).text;
        expect(text).toContain("not an active session");
      }
      expect(lookupCalls).toEqual([]);
      expect(fake.destroyed).toEqual([]);

      // Tracked session booted by this worker still works for act and down without provider.list().
      client.send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      const up = JSON.parse(((await client.waitResponse(10)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as { id: string };
      client.send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "agenthaul_phone_act", arguments: { id: up.id, steps: [{ action: "ui" }] } } });
      expect(((await client.waitResponse(11)).result as McpToolResult).isError).toBeUndefined();
      client.send({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "down", id: up.id } } });
      expect(((await client.waitResponse(12)).result as McpToolResult).isError).toBeUndefined();
      expect(fake.destroyed).toEqual([up.id]);
    } finally {
      await client.close();
    }
  });

  test("agenthaul_publish uploads files and directories and posts or updates PR comments", async () => {
    const root = tempDir("agenthaul-mcp-publish-");
    const pubDir = tempDir("agenthaul-mcp-publish-sink-");
    const shotsDir = join(root, "shots");
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, "01-home.png"), FAKE_PNG);
    writeFileSync(join(shotsDir, "02-settings.png"), FAKE_PNG);
    writeFileSync(join(shotsDir, ".DS_Store"), "ignore");
    writeFileSync(join(root, "extra.png"), FAKE_PNG);

    const prComments: Array<{ id: number; body: string }> = [];
    const githubCalls: Array<{ method: string; url: string }> = [];
    const fakeGitHubFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      githubCalls.push({ method: req.method, url: req.url });
      if (req.method === "GET" && req.url.includes("/issues/42/comments")) {
        return new Response(JSON.stringify(prComments), { status: 200 });
      }
      if (req.method === "POST" && req.url.endsWith("/issues/42/comments")) {
        const parsed = (await req.json()) as { body: string };
        const id = prComments.length + 1;
        prComments.push({ id, body: parsed.body });
        return new Response(JSON.stringify({ html_url: `https://github.com/acme/app/pull/42#issuecomment-${id}` }), { status: 201 });
      }
      if (req.method === "PATCH" && req.url.includes("/issues/comments/")) {
        const id = Number(req.url.split("/").at(-1));
        const parsed = (await req.json()) as { body: string };
        const hit = prComments.find((c) => c.id === id);
        if (hit) hit.body = parsed.body;
        return new Response(JSON.stringify({ html_url: `https://github.com/acme/app/pull/42#issuecomment-${id}` }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const config: AgenthaulConfig = {
      sinks: {
        default: localSink({ dir: pubDir }),
      },
    };

    const client = startStdioClient(config, root, {
      github: { repo: "acme/app", token: "gh-test-token", fetch: fakeGitHubFetch },
    });
    try {
      // 1. Upload directory + explicit captioned file + create PR comment with updateComment: true
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agenthaul_publish",
          arguments: {
            dir: "shots",
            files: [{ file: "extra.png", caption: "Extra screen" }, "./extra.png::Duplicate", "shots/01-home.png"],
            pr: 42,
            title: "Android Shots",
            updateComment: true,
          },
          _meta: { progressToken: "pub-tok" },
        },
      });
      const firstRes = (await client.waitResponse(1)).result as McpToolResult;
      expect(firstRes.isError).toBeUndefined();
      const firstBody = JSON.parse((firstRes.content[0] as { text: string }).text) as {
        ok: boolean;
        sink: string;
        prefix: string;
        published: Array<{ file: string; description?: string; url: string }>;
        markdown: string;
        prCommentUrl: string;
      };
      expect(firstBody.ok).toBe(true);
      expect(firstBody.sink).toBe("default");
      expect(firstBody.prefix).toBe("pr-42");
      expect(firstBody.published).toHaveLength(3);
      expect(firstBody.published.map((p) => p.file)).not.toContain(join(shotsDir, ".DS_Store"));
      expect(firstBody.published[0]!.description).toBe("Extra screen");
      expect(firstBody.prCommentUrl).toBe("https://github.com/acme/app/pull/42#issuecomment-1");
      expect(firstBody.markdown).toContain("### Android Shots");
      expect(firstBody.markdown).toContain("Extra screen");
      expect(existsSync(firstBody.published[0]!.url)).toBe(true);
      expect(client.notifications.some((n) => n.params?.progressToken === "pub-tok")).toBe(true);

      // 2. Re-publish with updateComment: true + string `file::caption` -> updates existing PR comment via PATCH!
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "agenthaul_publish",
          arguments: {
            files: ["extra.png::Updated caption"],
            pr: 42,
            title: "Android Shots",
            updateComment: true,
          },
        },
      });
      const secondRes = (await client.waitResponse(2)).result as McpToolResult;
      expect(secondRes.isError).toBeUndefined();
      const secondBody = JSON.parse((secondRes.content[0] as { text: string }).text) as { prCommentUrl: string };
      expect(secondBody.prCommentUrl).toBe("https://github.com/acme/app/pull/42#issuecomment-1");
      expect(prComments).toHaveLength(1);
      expect(prComments[0]!.body).toContain("Updated caption");
      expect(githubCalls.some((c) => c.method === "PATCH")).toBe(true);

      // 3. Error cases: missing both files & dir, unknown sink
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_publish", arguments: {} },
      });
      client.send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "agenthaul_publish", arguments: { files: ["extra.png"], sink: "missing" } },
      });
      const [missingArgs, missingSink] = await Promise.all([client.waitResponse(3), client.waitResponse(4)]);
      expect((missingArgs.result as McpToolResult).isError).toBe(true);
      expect((missingSink.result as McpToolResult).isError).toBe(true);
      expect(((missingSink.result as McpToolResult).content[0] as { text: string }).text).toContain("No sink named missing");

      // Reuse an uploaded URL without rendering a template or uploading again.
      const markdown = `Custom **{{title}}**\n\n<img src="${firstBody.published[0]!.url}" alt="Home">`;
      client.send({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "agenthaul_publish",
          arguments: { pr: 42, title: "Android Shots", updateComment: true, markdown },
        },
      });
      const custom = (await client.waitResponse(5)).result as McpToolResult;
      expect(custom.isError).toBeUndefined();
      expect(prComments).toHaveLength(1);
      expect(prComments[0]!.body).toBe(`${markdown}\n<!-- agenthaul:publish:Android Shots -->`);

      const calls = githubCalls.length;
      for (const [i, args] of [{ markdown }, { pr: 42, markdown: " " }, { pr: 42, files: ["extra.png"], markdown }].entries()) {
        client.send({ jsonrpc: "2.0", id: 6 + i, method: "tools/call", params: { name: "agenthaul_publish", arguments: args } });
        expect(((await client.waitResponse(6 + i)).result as McpToolResult).isError).toBe(true);
      }
      expect(githubCalls).toHaveLength(calls);
    } finally {
      await client.close();
    }
  });

  test("agenthaul_publish publishes attachments and reports to GitHub PR Artifacts tab", async () => {
    const root = tempDir("agenthaul-mcp-pr-artifact-");
    writeFileSync(join(root, "before.png"), FAKE_PNG);
    writeFileSync(join(root, "after.png"), FAKE_PNG);

    let assetSeq = 0;
    const publishedArtifacts: Array<{ name: string; body: string; commit_oid?: string }> = [];
    const fakeGitHubFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.method === "GET" && req.url === "https://api.github.com/repos/acme/app/pulls/55") {
        return new Response(JSON.stringify({ head: { sha: "deadbeef" }, base: { repo: { id: 77 } } }), { status: 200 });
      }
      if (req.method === "POST" && req.url === "https://api.github.com/repositories/77/pulls/55/artifacts/attachment-uploads") {
        return new Response(JSON.stringify({ upload_token: `tok-${assetSeq + 1}` }), { status: 201 });
      }
      if (req.method === "POST" && req.url.startsWith("https://uploads.github.com/user-attachments/assets?")) {
        assetSeq++;
        return new Response(JSON.stringify({ url: `https://github.com/user-attachments/assets/a-${assetSeq}` }), { status: 201 });
      }
      if (req.method === "PUT" && req.url.startsWith("https://api.github.com/repos/acme/app/pulls/55/artifacts/")) {
        const parsed = (await req.json()) as { body: string; commit_oid?: string };
        const name = decodeURIComponent(req.url.split("/").at(-1)!);
        publishedArtifacts.push({ name, ...parsed });
        return new Response(JSON.stringify({ number: 2, name, type: "generic" }), { status: publishedArtifacts.length === 1 ? 201 : 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const config: AgenthaulConfig = {
      sinks: {
        default: githubPrArtifactSink({ repo: "acme/app", token: "gh-test", fetch: fakeGitHubFetch }),
      },
    };

    const client = startStdioClient(config, root);
    try {
      // 1. Upload attachments only (for custom markdown layout)
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "agenthaul_publish",
          arguments: { files: ["before.png", "after.png"], pr: 55, uploadOnly: true },
        },
      });
      const uploadRes = (await client.waitResponse(1)).result as McpToolResult;
      expect(uploadRes.isError).toBeUndefined();
      const uploadBody = JSON.parse((uploadRes.content[0] as { text: string }).text) as {
        published: Array<{ url: string }>;
        prArtifactUrl?: string;
      };
      expect(uploadBody.published.map((p) => p.url)).toEqual([
        "https://github.com/user-attachments/assets/a-1",
        "https://github.com/user-attachments/assets/a-2",
      ]);
      expect(uploadBody.prArtifactUrl).toBeUndefined();
      expect(publishedArtifacts).toHaveLength(0);

      // 2. Publish custom Markdown to the PR Artifacts tab
      const customMd = `| Before | After |\n| --- | --- |\n| ![](${uploadBody.published[0]!.url}) | ![](${uploadBody.published[1]!.url}) |`;
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "agenthaul_publish",
          arguments: { pr: 55, title: "Visual Diff", markdown: customMd },
        },
      });
      const customRes = (await client.waitResponse(2)).result as McpToolResult;
      expect(customRes.isError).toBeUndefined();
      const customBody = JSON.parse((customRes.content[0] as { text: string }).text) as {
        prArtifactUrl: string;
        artifactNumber: number;
        artifactName: string;
        created: boolean;
      };
      expect(customBody).toMatchObject({
        prArtifactUrl: "https://github.com/acme/app/pull/55/artifacts/2",
        artifactNumber: 2,
        artifactName: "Visual Diff",
        created: true,
      });
      expect(publishedArtifacts).toHaveLength(1);
      expect(publishedArtifacts[0]!.body).toBe(customMd);
      expect(publishedArtifacts[0]!.commit_oid).toBe("deadbeef");

      // 3. One-step upload + publish table updates the PR artifact
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "agenthaul_publish",
          arguments: { files: ["after.png::Fixed layout"], pr: 55, title: "Visual Diff" },
        },
      });
      const oneStepRes = (await client.waitResponse(3)).result as McpToolResult;
      expect(oneStepRes.isError).toBeUndefined();
      const oneStepBody = JSON.parse((oneStepRes.content[0] as { text: string }).text) as {
        prArtifactUrl: string;
        created: boolean;
      };
      expect(oneStepBody.prArtifactUrl).toBe("https://github.com/acme/app/pull/55/artifacts/2");
      expect(oneStepBody.created).toBe(false);
      expect(publishedArtifacts).toHaveLength(2);
      expect(publishedArtifacts[1]!.body).toContain("Fixed layout");
    } finally {
      await client.close();
    }
  });

  test("agenthaul_publish enforces workspace containment, blocks secret files and contents, and omits allowOutside from tool schema", async () => {
    const base = tempDir("agenthaul-mcp-pub-sec-");
    const root = join(base, "ws");
    const outside = join(base, "outside");
    const allowedOutside = join(base, "allowed-outside");
    const pubDir = join(base, "sink-out");
    for (const d of [root, outside, allowedOutside, pubDir]) mkdirSync(d, { recursive: true });

    const synthAnthropic = ["sk", "ant", "api03", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("-");
    const synthGithub = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
    const synthOpenSsh = ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" ");

    const outsideSecret = join(outside, "id_ed25519");
    const outsideClean = join(outside, "plain.png");
    const allowedClean = join(allowedOutside, "ok.png");
    const allowedSecretName = join(allowedOutside, ".env.local");
    const allowedSecretContent = join(allowedOutside, "token.txt");
    writeFileSync(outsideSecret, `${synthOpenSsh}\n`);
    writeFileSync(outsideClean, FAKE_PNG);
    writeFileSync(allowedClean, FAKE_PNG);
    writeFileSync(allowedSecretName, "SECRET=1\n");
    writeFileSync(allowedSecretContent, `gh=${synthGithub}\n`);
    writeFileSync(join(root, ".env.local"), "SECRET=1\n");
    writeFileSync(join(root, "id_ed25519"), `${synthOpenSsh}\n`);
    writeFileSync(join(root, "leaked.txt"), `key=${synthAnthropic}\n`);
    symlinkSync(outsideClean, join(root, "symlink-outside.png"));
    symlinkSync(join(root, ".env.local"), join(root, "symlink-env.png"));

    let ghCalls = 0;
    const fakeGitHubFetch = (async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
      ghCalls++;
      return new Response(JSON.stringify({ html_url: "https://github.com/acme/app/pull/1#issuecomment-1" }), { status: 201 });
    }) as typeof fetch;

    const config: AgenthaulConfig = {
      sinks: { default: localSink({ dir: pubDir }) },
      publish: {
        allowOutsidePaths: [allowedOutside],
        secretScan: { gitleaks: "never" },
      },
    };

    const tools = await listTools(createMcpServer(config, makeCtx(root), { handleSignals: false }));
    const pubProps = tools.find((t) => t.name === "agenthaul_publish")?.inputSchema.properties ?? {};
    expect(pubProps).not.toHaveProperty("allowOutside");
    expect(pubProps).not.toHaveProperty("allowOutsidePaths");
    expect(pubProps).not.toHaveProperty("skipSecretScan");

    const client = startStdioClient(config, root, {
      github: { repo: "acme/app", token: "gh-test", fetch: fakeGitHubFetch },
    });
    try {
      const blockedCases: Array<{ label: string; args: Record<string, unknown>; expected: RegExp; secrets?: string[] }> = [
        { label: "absolute outside secret", args: { files: [outsideSecret] }, expected: /outside workspace/, secrets: [synthOpenSsh] },
        { label: "absolute outside clean", args: { files: [outsideClean] }, expected: /outside workspace/ },
        { label: "traversal outside", args: { files: ["../outside/plain.png"] }, expected: /outside workspace/ },
        { label: "symlink outside", args: { files: ["symlink-outside.png"] }, expected: /outside workspace/ },
        { label: "symlink to .env.local", args: { files: ["symlink-env.png"] }, expected: /excluded secret file/ },
        { label: ".env.local in workspace", args: { files: [".env.local"] }, expected: /excluded secret file/ },
        { label: "id_ed25519 in workspace", args: { files: ["id_ed25519"] }, expected: /excluded secret file/, secrets: [synthOpenSsh] },
        { label: "secret text file", args: { files: ["leaked.txt"] }, expected: /anthropic-api-key/, secrets: [synthAnthropic] },
        {
          label: "secret markdown",
          args: { pr: 42, markdown: `Report with ${synthGithub}` },
          expected: /github-token/,
          secrets: [synthGithub],
        },
        { label: "secret file in allowOutsidePaths", args: { files: [allowedSecretName] }, expected: /excluded secret file/ },
        {
          label: "secret content in allowOutsidePaths",
          args: { files: [allowedSecretContent] },
          expected: /github-token/,
          secrets: [synthGithub],
        },
      ];

      let id = 1;
      for (const tc of blockedCases) {
        const reqId = id++;
        client.send({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name: "agenthaul_publish", arguments: tc.args } });
        const res = (await client.waitResponse(reqId)).result as McpToolResult;
        expect(res.isError, `expected ${tc.label} to fail`).toBe(true);
        const text = (res.content[0] as { text: string }).text;
        expect(text, `expected ${tc.label} error message`).toMatch(tc.expected);
        for (const s of tc.secrets ?? []) {
          expect(text, `${tc.label} must redact secret`).not.toContain(s);
        }
      }
      expect(ghCalls).toBe(0);

      // Configured allowOutsidePaths permits a clean file from that directory.
      const okId = id++;
      client.send({
        jsonrpc: "2.0",
        id: okId,
        method: "tools/call",
        params: { name: "agenthaul_publish", arguments: { files: [allowedClean] } },
      });
      const okRes = (await client.waitResponse(okId)).result as McpToolResult;
      expect(okRes.isError).toBeUndefined();
      const okBody = JSON.parse((okRes.content[0] as { text: string }).text) as { published: Array<{ url: string }> };
      expect(existsSync(okBody.published[0]!.url)).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("agenthaul_publish allows session-owned temp outDir from phone tools but blocks arbitrary temp dirs", async () => {
    const root = tempDir("agenthaul-mcp-phone-pub-");
    const pubDir = tempDir("agenthaul-mcp-phone-pub-sink-");
    const rogueTmp = tempDir("agenthaul-mcp-rogue-tmp-");
    const attackerOut = tempDir("agenthaul-mcp-attacker-out-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");
    writeFileSync(join(rogueTmp, "rogue.png"), FAKE_PNG);

    const fake = fakePhoneProvider({
      maestroExitCode: 0,
      maestroShots: ["01-home.png"],
    });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
      sinks: { default: localSink({ dir: pubDir }) },
    };

    const client = startStdioClient(config, root);
    try {
      // 1. Run agenthaul_phone_maestro without `out` -> session creates a tracked temp dir.
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
      const up = JSON.parse(((await client.waitResponse(1)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as {
        id: string;
      };
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agenthaul_phone_maestro", arguments: { id: up.id, flow: ".maestro/smoke.yaml", includeImages: false } },
      });
      const maestroRes = (await client.waitResponse(2)).result as McpToolResult;
      expect(maestroRes.isError).toBeUndefined();
      const maestroBody = JSON.parse((maestroRes.content[0] as { text: string }).text) as { outDir: string };

      // 2. Run agenthaul_phone_verify without `out` -> also tracks session-owned temp dir.
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { flow: ".maestro/smoke.yaml", includeImages: false } },
      });
      const verifyRes = (await client.waitResponse(3)).result as McpToolResult;
      expect(verifyRes.isError).toBeUndefined();
      const verifyBody = JSON.parse((verifyRes.content[0] as { text: string }).text) as { outDir: string };

      // 3. Run agenthaul_phone_maestro with attacker-supplied `out` outside workspace -> must NOT be tracked!
      client.send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "agenthaul_phone_maestro",
          arguments: { id: up.id, flow: ".maestro/smoke.yaml", out: attackerOut, includeImages: false },
        },
      });
      await client.waitResponse(4);

      // Publishing both session-owned temp outDirs succeeds.
      client.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "agenthaul_publish", arguments: { dir: maestroBody.outDir } } });
      expect(((await client.waitResponse(5)).result as McpToolResult).isError).toBeUndefined();
      client.send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "agenthaul_publish", arguments: { dir: verifyBody.outDir } } });
      expect(((await client.waitResponse(6)).result as McpToolResult).isError).toBeUndefined();

      // Arbitrary /tmp dir and attacker-supplied `out` dir are still blocked.
      client.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "agenthaul_publish", arguments: { files: [join(rogueTmp, "rogue.png")] } } });
      expect(((await client.waitResponse(7)).result as McpToolResult).isError).toBe(true);
      client.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "agenthaul_publish", arguments: { dir: attackerOut } } });
      expect(((await client.waitResponse(8)).result as McpToolResult).isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("agenthaul_usage summarizes the usage ledger with month, provider, all, and config overrides", async () => {
    const root = tempDir("agenthaul-mcp-usage-");
    const ledgerPath = join(root, "usage.jsonl");

    recordUsageSession({
      provider: "freestyle",
      machineId: "vm-1",
      purpose: "phone",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-11-10T10:00:00.000Z",
      endedAt: "2026-11-10T10:30:00.000Z",
      ledgerPath,
    });
    recordUsageSession({
      provider: "modal",
      machineId: "sb-1",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: "2026-12-01T12:00:00.000Z",
      endedAt: "2026-12-01T12:15:00.000Z",
      ledgerPath,
    });

    const config: AgenthaulConfig = {
      usage: {
        ledgerPath: "usage.jsonl",
        budgets: {
          freestyle: { limit: 1, unit: "phoneHours", warnAt: 0.4 },
        },
      },
    };

    const { responses } = await runStdioSession(config, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_usage", arguments: { month: "2026-11" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agenthaul_usage", arguments: { all: true } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_usage", arguments: { all: true, provider: "modal" } },
      }),
    ]);

    const novBody = JSON.parse(((responseById(responses, 1).result as McpToolResult).content[0] as { text: string }).text) as {
      month: string;
      totalSessions: number;
      totalPhoneHours: number;
      warnings: string[];
      providers: Array<{ provider: string; status: string }>;
    };
    expect(novBody.month).toBe("2026-11");
    expect(novBody.totalSessions).toBe(1);
    expect(novBody.totalPhoneHours).toBe(0.5);
    expect(novBody.providers[0]!.provider).toBe("freestyle");
    expect(novBody.providers[0]!.status).toBe("warning");
    expect(novBody.warnings).toHaveLength(1);

    const allBody = JSON.parse(((responseById(responses, 2).result as McpToolResult).content[0] as { text: string }).text) as {
      month: string;
      totalSessions: number;
      providers: Array<{ provider: string }>;
    };
    expect(allBody.month).toBe("all");
    expect(allBody.totalSessions).toBe(2);
    expect(allBody.providers.map((p) => p.provider).sort()).toEqual(["freestyle", "modal"]);

    const modalBody = JSON.parse(((responseById(responses, 3).result as McpToolResult).content[0] as { text: string }).text) as {
      totalSessions: number;
      providers: Array<{ provider: string }>;
    };
    expect(modalBody.totalSessions).toBe(1);
    expect(modalBody.providers[0]!.provider).toBe("modal");
  });

  test("agenthaul_usage in stdio mode immediately meters active github-actions sessions with 10x multiplier", async () => {
    const root = tempDir("agenthaul-mcp-active-usage-");
    const ledgerPath = join(root, "usage.jsonl");
    const month = new Date().toISOString().slice(0, 7);
    registerActiveSession({
      sessionId: "stdio-gha-active",
      provider: "github-actions",
      machineId: "run-99",
      purpose: "ios",
      mode: "ephemeral",
      startedAt: new Date(Date.now() - 25 * 60_000).toISOString(),
      expiresAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      billingMultiplier: 10,
      ledgerPath,
    });

    const { responses } = await runStdioSession({ usage: { ledgerPath: "usage.jsonl" } }, root, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_usage", arguments: { month } },
      }),
    ]);

    const body = JSON.parse(((responseById(responses, 1).result as McpToolResult).content[0] as { text: string }).text) as {
      totalSessions: number;
      totalDurationMs: number;
      totalMachineMinutes: number;
      providers: Array<{ provider: string; budget?: { used: number; limit: number; unit: string } }>;
    };
    expect(body.totalSessions).toBe(1);
    expect(body.totalDurationMs).toBe(20 * 60_000);
    expect(body.totalMachineMinutes).toBe(200);
    expect(body.providers[0]).toMatchObject({
      provider: "github-actions",
      budget: { used: 200, limit: 2000, unit: "machineMinutes" },
    });
  });

  test("agenthaul_cache_status checks reachability and roundtrip without leaking token", async () => {
    const root = tempDir("agenthaul-mcp-cache-");
    const secretToken = "CANARY_TURBO_SECRET_TOKEN_9876";
    const blobs = new Map<string, Uint8Array>();

    const fakeCacheFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === "/v8/artifacts/status") {
        return new Response(JSON.stringify({ status: "enabled" }), { status: 200 });
      }
      if (url.pathname.startsWith("/v8/artifacts/")) {
        const hash = url.pathname.slice("/v8/artifacts/".length);
        if (req.method === "PUT") {
          blobs.set(hash, new Uint8Array(await req.arrayBuffer()));
          return new Response(null, { status: 200 });
        }
        if (req.method === "HEAD") {
          return new Response(null, { status: blobs.has(hash) ? 200 : 404 });
        }
        if (req.method === "GET") {
          const data = blobs.get(hash);
          return data ? new Response(Buffer.from(data), { status: 200 }) : new Response(null, { status: 404 });
        }
        if (req.method === "DELETE") {
          blobs.delete(hash);
          return new Response(null, { status: 204 });
        }
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const config: AgenthaulConfig = {
      cache: {
        url: "https://turbo-cache.example.test",
        team: "acme",
        token: secretToken,
      },
    };

    const { responses, rawOutput } = await runStdioSession(
      config,
      root,
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "agenthaul_cache_status", arguments: { probe: true } },
        }),
      ],
      { cacheFetch: fakeCacheFetch },
    );

    expect(rawOutput).not.toContain(secretToken);
    const res = responseById(responses, 1).result as McpToolResult;
    expect(res.isError).toBeUndefined();
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      authenticated: boolean;
      envEnabled: boolean;
      roundtrip?: { ok: boolean; deleted?: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.authenticated).toBe(true);
    expect(body.envEnabled).toBe(true);
    expect(body.roundtrip?.ok).toBe(true);
    expect(body.roundtrip?.deleted).toBe(true);
  });
});

describe("agenthaul mcp init", () => {
  test("invalid client files are preserved unless force is set", () => {
    const path = join(tempDir(), ".mcp.json");
    for (const raw of ["{broken", "null", "[]"]) {
      writeFileSync(path, raw);
      expect(initMcpConfig({ path }).skipped).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(raw);
      const result = initMcpConfig({ path, force: true });
      expect(readFileSync(path, "utf8")).toBe(result.snippet);
    }
    expect(buildMcpEntry("npx")).toEqual({ command: "npx", args: ["agenthaul", "mcp"] });
    expect(buildMcpEntry("agenthaul mcp --config a.ts", "b.ts").args).toEqual(["mcp", "--config", "a.ts"]);
  });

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

describe("MCP cancellation cleanup and async agenthaul_job", () => {
  test("notifications/cancelled aborts in-flight phone_verify and destroys VM even with keepOnFailure", async () => {
    const root = tempDir();
    const prepareStarted = deferred<void>();
    const releasePrepare = deferred<void>();
    const fake = fakePhoneProvider();
    const client = startStdioClient(
      {
        phone: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
          prepare: async () => {
            prepareStarted.resolve();
            await releasePrepare.promise;
          },
        },
      },
      root,
      { progressHeartbeatMs: 0 },
    );
    try {
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { keepOnFailure: true } },
      });
      await prepareStarted.promise;
      expect(fake.destroyed).toEqual([]);

      client.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1, reason: "timeout" },
      });
      client.send({ jsonrpc: "2.0", id: 2, method: "ping" });
      await client.waitResponse(2);
      await new Promise((r) => setTimeout(r, 30));
      expect(fake.destroyed).toEqual(["phone-vm-1"]);

      releasePrepare.resolve();
      await client.close();
      expect(client.responses.some((r) => r.id === 1)).toBe(false);
    } finally {
      releasePrepare.resolve();
    }
  });

  test("closing stdio aborts a pending verification and cleans up its VM", async () => {
    const started = deferred();
    const gate = deferred();
    const fake = fakePhoneProvider();
    const client = startStdioClient({
      phone: {
        machine: { provider: fake.provider, from: "snap" },
        prepare: () => { started.resolve(); return gate.promise; },
      },
    }, tempDir());
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_verify" } });
      await started.promise;
      await client.close();
      expect(fake.destroyed).toEqual(["phone-vm-1"]);
      expect(client.responses).toHaveLength(0);
    } finally {
      gate.resolve();
    }
  });

  test("notifications/cancelled aborts in-flight phone_session up and does not track the VM", async () => {
    const root = tempDir();
    const prepareStarted = deferred<void>();
    const releasePrepare = deferred<void>();
    const fake = fakePhoneProvider();
    const client = startStdioClient(
      {
        phone: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
          prepare: async () => {
            prepareStarted.resolve();
            await releasePrepare.promise;
          },
        },
      },
      root,
      { progressHeartbeatMs: 0 },
    );
    try {
      client.send({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "agenthaul_phone_session", arguments: { action: "up" } },
      });
      await prepareStarted.promise;

      client.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 10, reason: "cancelled" },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(fake.destroyed).toEqual(["phone-vm-1"]);
      expect(client.server.activePhoneIds()).toEqual([]);

      releasePrepare.resolve();
      await client.close();
      expect(client.responses.some((r) => r.id === 10)).toBe(false);
    } finally {
      releasePrepare.resolve();
    }
  });

  test("async phone_verify returns jobId, streams progress, tolerates cancelled wait, and returns full result with images", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: host.exp.exponent\n");
    const prepareStarted = deferred<void>();
    const releasePrepare = deferred<void>();
    const fake = fakePhoneProvider({ maestroShots: ["screen.png"] });
    const client = startStdioClient(
      {
        phone: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
          prepare: async () => {
            prepareStarted.resolve();
            await releasePrepare.promise;
          },
        },
      },
      root,
      { progressHeartbeatMs: 0 },
    );
    try {
      // Validation errors
      client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_job", arguments: { action: "wait" } } });
      expect((await client.waitResponse(1)).result).toMatchObject({ isError: true });
      client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agenthaul_job", arguments: { action: "wait", id: "nope" } } });
      expect((await client.waitResponse(2)).result).toMatchObject({ isError: true });

      // Start async verify
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { flow: ".maestro/smoke.yaml", async: true, includeImages: true } },
      });
      const startRes = (await client.waitResponse(3)).result as McpToolResult;
      expect(startRes.isError).toBeUndefined();
      const startBody = JSON.parse((startRes.content[0] as { type: "text"; text: string }).text) as { jobId: string; status: string };
      expect(startBody.status).toBe("running");
      const jobId = startBody.jobId;

      await prepareStarted.promise;

      // List shows running job
      client.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "agenthaul_job", arguments: { action: "list" } } });
      const listBody = JSON.parse((((await client.waitResponse(4)).result as McpToolResult).content[0] as { text: string }).text) as {
        jobs: Array<{ jobId: string; status: string }>;
      };
      expect(listBody.jobs.some((j) => j.jobId === jobId && j.status === "running")).toBe(true);

      // Short wait returns running snapshot (not an error)
      client.send({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "agenthaul_job", arguments: { action: "wait", id: jobId, waitSeconds: 0.03 } },
      });
      const pollRes = (await client.waitResponse(5)).result as McpToolResult;
      expect(pollRes.isError).toBeUndefined();
      const pollBody = JSON.parse((pollRes.content[0] as { text: string }).text) as { status: string; recent: string[] };
      expect(pollBody.status).toBe("running");
      expect(pollBody.recent.length).toBeGreaterThan(0);

      // Cancelling a wait call does NOT cancel the background job
      client.send({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "agenthaul_job", arguments: { action: "wait", id: jobId, waitSeconds: 10 } },
      });
      client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 6, reason: "caller stopped waiting" } });
      await new Promise((r) => setTimeout(r, 30));
      expect(fake.destroyed).toEqual([]);

      // Release job and wait for completion with progress token
      releasePrepare.resolve();
      client.send({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "agenthaul_job",
          arguments: { action: "wait", id: jobId, waitSeconds: 5 },
          _meta: { progressToken: "wait-tok" },
        },
      });
      const doneRes = (await client.waitResponse(7)).result as McpToolResult;
      expect(doneRes.isError).toBeUndefined();
      const doneBody = JSON.parse((doneRes.content[0] as { text: string }).text) as { ok: boolean; screenshots: unknown[] };
      expect(doneBody.ok).toBe(true);
      expect(doneBody.screenshots).toHaveLength(1);
      expect(doneRes.content[1]).toEqual({ type: "image", data: Buffer.from(FAKE_PNG).toString("base64"), mimeType: "image/png" });
      expect(fake.destroyed).toEqual(["phone-vm-1"]);

      // Repeating wait returns the completed text summary without repeating large inline image blobs
      client.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "agenthaul_job", arguments: { action: "wait", id: jobId, waitSeconds: 0 } } });
      const repeatRes = (await client.waitResponse(8)).result as McpToolResult;
      expect(repeatRes.content).toEqual([doneRes.content[0]!]);

      await client.close();
    } finally {
      releasePrepare.resolve();
    }
  });

  test("agenthaul_job cancel aborts a running job and destroys its VM; server close also cleans up running jobs", async () => {
    const root = tempDir();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const release = deferred<void>();
    let runs = 0;
    const fake = fakePhoneProvider();
    const client = startStdioClient(
      {
        phone: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
          prepare: async () => {
            if (++runs === 1) firstStarted.resolve();
            else secondStarted.resolve();
            await release.promise;
          },
        },
      },
      root,
      { progressHeartbeatMs: 0 },
    );
    try {
      // Job 1: explicit cancel
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { async: true, keepOnFailure: true } },
      });
      const j1 = JSON.parse((((await client.waitResponse(1)).result as McpToolResult).content[0] as { text: string }).text) as { jobId: string };
      await firstStarted.promise;

      client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agenthaul_job", arguments: { action: "cancel", id: j1.jobId } } });
      const cancelBody = JSON.parse((((await client.waitResponse(2)).result as McpToolResult).content[0] as { text: string }).text) as { status: string };
      expect(cancelBody.status).toBe("cancelled");
      expect(fake.destroyed).toEqual(["phone-vm-1"]);

      // Job 2: abandoned when MCP server closes
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { async: true } },
      });
      await client.waitResponse(3);
      await secondStarted.promise;

      await client.close();
      expect(fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);
    } finally {
      release.resolve();
    }
  });

  test("auto-detaches slow sync call after syncWaitMs, keeps fast calls out of job list, and supports waitSeconds: 0", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: host.exp.exponent\n");
    let prepareCount = 0;
    const slowStarted = deferred<void>();
    const releaseSlow = deferred<void>();
    const fake = fakePhoneProvider({ maestroShots: ["screen.png"] });
    const client = startStdioClient(
      {
        phone: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
          prepare: async () => {
            prepareCount += 1;
            if (prepareCount === 2) {
              slowStarted.resolve();
              await releaseSlow.promise;
            }
          },
        },
      },
      root,
      { progressHeartbeatMs: 0, syncWaitMs: 60 },
    );
    try {
      // 1. Fast sync call returns directly and is not left in agenthaul_job list
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { flow: ".maestro/smoke.yaml", includeImages: false, waitSeconds: 5 } },
      });
      const fastRes = (await client.waitResponse(1)).result as McpToolResult;
      expect(fastRes.isError).toBeUndefined();
      const fastBody = JSON.parse((fastRes.content[0] as { text: string }).text) as { ok: boolean; status?: string; jobId?: string };
      expect(fastBody.ok).toBe(true);
      expect(fastBody.jobId).toBeUndefined();

      client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agenthaul_job", arguments: { action: "list" } } });
      const emptyList = JSON.parse((((await client.waitResponse(2)).result as McpToolResult).content[0] as { text: string }).text) as {
        jobs: unknown[];
      };
      expect(emptyList.jobs).toEqual([]);

      // 2. Slow sync call auto-detaches into a background job after syncWaitMs
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { flow: ".maestro/smoke.yaml", includeImages: true } },
      });
      await slowStarted.promise;
      const handoffRes = (await client.waitResponse(3)).result as McpToolResult;
      expect(handoffRes.isError).toBeUndefined();
      const handoffBody = JSON.parse((handoffRes.content[0] as { text: string }).text) as {
        ok: boolean;
        jobId: string;
        status: string;
        backgrounded: boolean;
        message: string;
        recent: string[];
      };
      expect(handoffBody.ok).toBe(true);
      expect(handoffBody.status).toBe("running");
      expect(handoffBody.backgrounded).toBe(true);
      expect(handoffBody.message).toContain(handoffBody.jobId);
      expect(handoffBody.recent.length).toBeGreaterThan(0);

      // Late cancellation notification for the already-returned initial RPC does not abort the detached job
      client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3, reason: "late" } });
      await new Promise((r) => setTimeout(r, 25));
      expect(fake.destroyed).toEqual(["phone-vm-1"]);

      // Waiting via agenthaul_job yields the full original result + inline screenshot
      releaseSlow.resolve();
      client.send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "agenthaul_job", arguments: { action: "wait", id: handoffBody.jobId, waitSeconds: 5 } },
      });
      const doneRes = (await client.waitResponse(4)).result as McpToolResult;
      expect(doneRes.isError).toBeUndefined();
      const doneBody = JSON.parse((doneRes.content[0] as { text: string }).text) as { ok: boolean; screenshots: unknown[] };
      expect(doneBody.ok).toBe(true);
      expect(doneBody.screenshots).toHaveLength(1);
      expect(doneRes.content[1]).toEqual({ type: "image", data: Buffer.from(FAKE_PNG).toString("base64"), mimeType: "image/png" });
      expect(fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);

      // 3. Explicit waitSeconds: 0 returns immediately like async: true
      client.send({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "agenthaul_phone_verify", arguments: { flow: ".maestro/smoke.yaml", waitSeconds: 0 } },
      });
      const zeroRes = (await client.waitResponse(5)).result as McpToolResult;
      expect(zeroRes.isError).toBeUndefined();
      const zeroBody = JSON.parse((zeroRes.content[0] as { text: string }).text) as { jobId: string; status: string };
      expect(zeroBody.status).toBe("running");

      client.send({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "agenthaul_job", arguments: { action: "wait", id: zeroBody.jobId, waitSeconds: 5 } },
      });
      const zeroDone = (await client.waitResponse(6)).result as McpToolResult;
      expect(zeroDone.isError).toBeUndefined();

      await client.close();
    } finally {
      releaseSlow.resolve();
    }
  });

  test("caps waitSeconds at 120s across schemas and documents async guidance in tool descriptions", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const server = createMcpServer(
      {
        check: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
          steps: { typecheck: "true", lint: "true" },
        },
        phone: {
          machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
        },
      },
      makeCtx(root),
      { handleSignals: false },
    );

    const client = await connectMcp(server);
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    const asyncTools = [
      "agenthaul_check",
      "agenthaul_run",
      "agenthaul_phone_verify",
      "agenthaul_phone_session",
      "agenthaul_phone_maestro",
    ];
    for (const name of asyncTools) {
      const def = tools.get(name)!;
      expect(def.description).toContain("async: true");
      expect(def.description).toContain("agenthaul_job");
      expect(def.description).toContain("180s");
      const props = def.inputSchema.properties as Record<string, { maximum?: number; description?: string }>;
      expect(props.waitSeconds?.maximum).toBe(120);
      expect(props.async?.description).toContain("jobId");
    }
    expect(tools.get("agenthaul_check")!.description).toContain("multi-step");

    const jobDef = tools.get("agenthaul_job")!;
    const jobProps = jobDef.inputSchema.properties as Record<string, { maximum?: number }>;
    expect(jobProps.waitSeconds?.maximum).toBe(120);
    expect(jobDef.description).toContain("max 120");

    // Reject waitSeconds > 120 on both agenthaul_job and async-capable tools
    const badJob = await client.callTool({ name: "agenthaul_job", arguments: { action: "wait", id: "x", waitSeconds: 180 } });
    expect(badJob.isError).toBe(true);
    const badCheck = await client.callTool({ name: "agenthaul_check", arguments: { waitSeconds: 240 } });
    expect(badCheck.isError).toBe(true);
    await client.close();
  });

  test("agenthaul_probe applies default lifetime, surfaces destroy failure, and preserves primary probe error", async () => {
    const root = tempDir();
    const ledgerPath = join(tempDir(), "mcp-probe.db");
    const makeProbeProvider = (name: string, opts: { failExec?: boolean; failDestroy?: boolean }) => {
      const created: CreateInput[] = [];
      const provider: Provider = {
        name,
        maxExecMs: 300_000,
        async create(input) {
          created.push(input);
          return `probe-${created.length}`;
        },
        async lookup({ id }) {
          return { id: id ?? "probe-1", state: "running" };
        },
        async wake() {},
        async exec() {
          if (opts.failExec) throw new Error("probe exec failed");
          return {
            code: 0,
            stdout: "user=u\nhome=/tmp\narch=x86_64\ncpus=2\nmem=1024\ndisk=10\nkvm=absent\nsudo=false\nsystemd=false\n",
            stderr: "",
            timedOut: false,
          };
        },
        async write() {},
        async read() {
          return new Uint8Array();
        },
        async destroy() {
          if (opts.failDestroy) throw new Error("probe destroy boom");
        },
      };
      return { provider, created };
    };

    await withUsageLedger(ledgerPath, async () => {
      // 1. Destroy failure after successful probe returns isError: true and marks needsReap.
      const p1 = makeProbeProvider("probefake-1", { failDestroy: true });
      const s1 = createMcpServer({ check: { machine: { provider: p1.provider }, steps: { ok: "true" } } }, makeCtx(root), { handleSignals: false });
      const c1 = await connectMcp(s1);
      try {
        const res = await c1.callTool({ name: "agenthaul_probe", arguments: { job: "check" } });
        expect(p1.created[0]?.lifetimeMinutes).toBe(DEFAULT_PROBE_LIFETIME_MINUTES);
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res.content)).toContain("probe destroy boom");
        expect(listActiveSessions(ledgerPath).find((s) => s.provider === "probefake-1" && s.machineId === "probe-1")?.needsReap).toBe(true);
      } finally {
        await c1.close();
      }

      // 2. When both probe and destroy fail, the primary probe error is preserved while marking needsReap.
      const p2 = makeProbeProvider("probefake-2", { failExec: true, failDestroy: true });
      const s2 = createMcpServer({ check: { machine: { provider: p2.provider }, steps: { ok: "true" } } }, makeCtx(root), { handleSignals: false });
      const c2 = await connectMcp(s2);
      try {
        const res = await c2.callTool({ name: "agenthaul_probe", arguments: { job: "check" } });
        expect(p2.created[0]?.lifetimeMinutes).toBe(DEFAULT_PROBE_LIFETIME_MINUTES);
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res.content)).toContain("probe exec failed");
        expect(listActiveSessions(ledgerPath).find((s) => s.provider === "probefake-2" && s.machineId === "probe-1")?.needsReap).toBe(true);
      } finally {
        await c2.close();
      }
    });
  });
});

test("stdio applies the checkout policy to check jobs and honors warn mode", async () => {
  for (const warn of [false, true]) {
    const root = gitRepo({ "README.md": "hello" });
    let creates = 0;
    const provider = {
      ...localProvider(tempDir()),
      async create() { creates++; return "local"; },
    };
    const { responses } = await runStdioSession({
      check: { machine: { provider }, steps: { ok: "true" } },
      usage: {
        ledgerPath: "local.db", ...(warn ? { enforce: "warn" } : {}),
        budgets: { local: { unit: "machineMinutes", limit: 1 } },
      },
    }, root, [JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_check", arguments: {} },
    })]);
    expect(creates).toBe(warn ? 1 : 0);
    const result = responseById(responses, 1).result;
    if (warn) expect(JSON.stringify(result)).toContain("ok");
    else {
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain("Monthly budget exhausted for local.");
    }
  }
});

test("a detached stdio check holds its slot against run until cancellation", async () => {
  const started = deferred();
  const late = deferred<string>();
  const root = gitRepo({ "README.md": "hello" });
  const provider = {
    ...localProvider(tempDir()),
    async create() { started.resolve(); return late.promise; },
  };
  const client = startStdioClient({
    check: { machine: { provider }, steps: { ok: "true" } },
    usage: { ledgerPath: "jobs.db", maxConcurrent: 1 },
  }, root);
  try {
    client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_check", arguments: { async: true } } });
    await client.waitResponse(1);
    await started.promise;
    client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agenthaul_run", arguments: { command: "true" } } });
    expect(JSON.stringify(await client.waitResponse(2))).toContain("Concurrent check/run limit");
  } finally {
    late.resolve("local");
    await client.close();
  }
});

test("agenthaul_check returns per-step log paths and failure tails", async () => {
  const root = gitRepo({ "README.md": "hello" });
  const provider = localProvider(tempDir());
  const { responses } = await runStdioSession(
    { check: { machine: { provider, persistent: { name: "local" }, queue: false }, steps: { pass: "echo ok", fail: "echo boom-1 && exit 3" } } },
    root,
    [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_check", arguments: {} } })],
  );
  const res = responseById(responses, 1).result as McpToolResult & { content: [{ text: string }] };
  const payload = JSON.parse(res.content[0].text) as { ok: boolean; logsDir: string; steps: Array<{ name: string; ok: boolean; log?: string; logFile?: string; tail?: string }> };
  expect(payload.ok).toBe(false);
  expect(payload.steps[0]).toMatchObject({ name: "pass", ok: true });
  expect(payload.steps[0]?.log).toContain("pass.log");
  expect(payload.steps[0]?.logFile).toContain("pass.log");
  expect(payload.steps[1]).toMatchObject({ name: "fail", ok: false });
  expect(payload.steps[1]?.tail?.trim()).toBe("boom-1");
});

test("agenthaul_phone_act blocks install paths outside workspace and returns adb outputs", async () => {
  const root = tempDir();
  const fake = fakePhoneProvider({
    uiXml: '<hierarchy><node text="Ready" bounds="[0,0][100,100]" /></hierarchy>',
    onExec: (_id, script) => {
      if (script.includes("adb shell getprop ro.build.version.release")) return { code: 0, stdout: "15\n", stderr: "", timedOut: false };
      return undefined;
    },
  });
  const client = startStdioClient({ phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } } }, root);
  try {
    client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
    const up = JSON.parse(((await client.waitResponse(1)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as { id: string };

    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "agenthaul_phone_act", arguments: { id: up.id, steps: [{ action: "install", path: "/etc/passwd" }] } },
    });
    const blocked = (await client.waitResponse(2)).result as McpToolResult;
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked)).toContain("outside workspace");

    client.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "agenthaul_phone_act",
        arguments: {
          id: up.id,
          steps: [{ action: "adb", args: ["shell", "getprop", "ro.build.version.release"] }],
          logcatFilter: "",
          logcatFailOn: ["FATAL"],
        },
      },
    });
    const actRes = (await client.waitResponse(3)).result as McpToolResult & { content: [{ text: string }] };
    expect(actRes.isError).toBeUndefined();
    const actJson = JSON.parse(actRes.content[0].text) as { ok: boolean; outputs?: string[] };
    expect(actJson.ok).toBe(true);
    expect(actJson.outputs).toEqual(["15\n"]);
  } finally {
    await client.close();
  }
});

test("agenthaul_phone_act and agenthaul_phone_verify scan install files for secrets before uploading", async () => {
  const root = tempDir();
  const synthNpmToken = ["npm", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
  writeFileSync(join(root, ".npmrc"), `//registry.npmjs.org/:_authToken=${synthNpmToken}\n`);
  writeFileSync(join(root, "app.apk"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));
  const fake = fakePhoneProvider({
    uiXml: '<hierarchy><node text="Ready" bounds="[0,0][100,100]" /></hierarchy>',
    onExec: (_id, script) => {
      if (script.includes("adb install -r")) return { code: 0, stdout: "Success\n", stderr: "", timedOut: false };
      return undefined;
    },
  });
  const client = startStdioClient(
    {
      sync: { secretScan: { gitleaks: "never" } },
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
    },
    root,
  );
  try {
    // phone_verify rejects secret-bearing .npmrc before booting or uploading.
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "agenthaul_phone_verify", arguments: { steps: [{ action: "install", path: ".npmrc" }] } },
    });
    const verifyBlocked = (await client.waitResponse(1)).result as McpToolResult;
    expect(verifyBlocked.isError).toBe(true);
    const verifyText = (verifyBlocked.content[0] as { text: string }).text;
    expect(verifyText).toMatch(/secret/i);
    expect(verifyText).not.toContain(synthNpmToken);
    expect(fake.scripts.some((s) => s.includes("agenthaul-install"))).toBe(false);

    // phone_act also rejects secret-bearing .npmrc before uploading.
    client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agenthaul_phone_session", arguments: { action: "up" } } });
    const up = JSON.parse(((await client.waitResponse(2)).result as McpToolResult & { content: [{ text: string }] }).content[0].text) as { id: string };

    client.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "agenthaul_phone_act", arguments: { id: up.id, steps: [{ action: "install", path: ".npmrc" }] } },
    });
    const actBlocked = (await client.waitResponse(3)).result as McpToolResult;
    expect(actBlocked.isError).toBe(true);
    const actText = (actBlocked.content[0] as { text: string }).text;
    expect(actText).toMatch(/secret/i);
    expect(actText).not.toContain(synthNpmToken);
    expect(fake.scripts.some((s) => s.includes("agenthaul-install"))).toBe(false);

    // Legitimate binary APK still installs cleanly.
    client.send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "agenthaul_phone_act", arguments: { id: up.id, steps: [{ action: "install", path: "app.apk" }] } },
    });
    const okRes = (await client.waitResponse(4)).result as McpToolResult;
    expect(okRes.isError).toBeUndefined();
    expect(fake.scripts.some((s) => s.includes("adb install -r /tmp/agenthaul-install-"))).toBe(true);
  } finally {
    await client.close();
  }
});
