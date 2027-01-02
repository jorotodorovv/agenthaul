import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatConnectError, readServiceSettings, resolveConnectRoute, sanitizeDiagnostic } from "../src/mcp/connect.js";
import { gitRepo, tempDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const token = randomBytes(32).toString("hex");
const authHeaders = {
  Authorization: `Bearer ${token}`,
};

interface RpcMessage {
  jsonrpc: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function writeServiceFile(home: string, data: Record<string, unknown>): string {
  const dir = join(home, ".agenthaul");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "service.json");
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  return file;
}

function trustRepo(cwd: string, home: string): void {
  const result = spawnSync(process.execPath, [cli, "mcp", "trust"], {
    cwd,
    env: { ...process.env, HOME: home },
  });
  expect(result.status).toBe(0);
}

async function getUnusedPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Missing bound port"));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startDaemon(
  repos: string[],
  home: string,
  extra: string[] = [],
  options: { trust?: boolean } = {},
) {
  const env = {
    ...process.env,
    HOME: home,
    AGENTHAUL_USAGE_LEDGER: join(home, "usage.jsonl"),
    AGENTHAUL_MCP_TOKEN: token,
    AGENTHAUL_REAP_INTERVAL_MS: "0",
  };
  if (options.trust !== false) {
    for (const repo of repos) trustRepo(repo, home);
  }
  const isGlobal = extra.includes("--global");
  const projects = isGlobal ? [] : repos.flatMap((root, index) => ["--project", `repo${index}=${root}`]);
  const child = spawn(
    process.execPath,
    [cli, "mcp", "serve", "--port", "0", ...projects, ...extra],
    { env },
  );
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  const urls: string[] = [];
  const stderr: string[] = [];
  const expectedCount = isGlobal ? 1 : Math.max(1, repos.length);
  const lines = createInterface({ input: child.stderr });
  lines.on("line", (line) => stderr.push(line));
  for await (const line of lines) {
    if (line.startsWith("Agenthaul MCP listening at ")) urls.push(line.split(" ").at(-1)!);
    if (urls.length === expectedCount) break;
  }
  expect(urls.length).toBe(expectedCount);
  const port = Number(new URL(urls[0]!).port);
  return {
    port,
    urls,
    origin: new URL(urls[0]!).origin,
    stderr,
    async close() {
      child.kill("SIGTERM");
      expect(await closed).toBe(0);
    },
  };
}

function startConnectProcess(opts: {
  cwd: string;
  home: string;
  args?: string[];
  roots?: () => string[];
}) {
  const child = spawn(process.execPath, [cli, "mcp", "connect", ...(opts.args ?? [])], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      HOME: opts.home,
      AGENTHAUL_USAGE_LEDGER: join(opts.home, "usage.jsonl"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  const stdoutLines: string[] = [];
  const responses = new Map<number | string, RpcMessage>();
  const notifications: RpcMessage[] = [];
  const waiters: Array<() => void> = [];
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));

  child.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  const send = (packet: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
  };

  createInterface({ input: child.stdout }).on("line", (line) => {
    stdoutLines.push(line);
    const msg = JSON.parse(line) as RpcMessage;
    // Handle server-to-client `roots/list` requests when the test client supports roots.
    if (msg.method === "roots/list" && msg.id !== undefined && opts.roots) {
      send({
        id: msg.id,
        result: {
          roots: opts.roots().map((dir) => ({ uri: pathToFileURL(dir).href })),
        },
      });
      return;
    }
    if (msg.id !== undefined && !msg.method) {
      responses.set(msg.id, msg);
    } else if (msg.method) {
      notifications.push(msg);
    }
    for (const wake of waiters.splice(0)) wake();
  });

  async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
    if (predicate()) return;
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${label}. stderr:\n${stderrChunks.join("")}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  let nextId = 1;
  async function request(method: string, params?: Record<string, unknown>): Promise<RpcMessage> {
    const id = nextId++;
    send({ id, method, ...(params !== undefined ? { params } : {}) });
    await waitUntil(() => responses.has(id), `response for ${method} (id=${id})`);
    return responses.get(id)!;
  }

  return {
    child,
    send,
    request,
    notifications,
    closed,
    stderr: () => stderrChunks.join(""),
    stdout: () => stdoutLines.join("\n"),
    async initialize() {
      const capabilities = opts.roots ? { roots: { listChanged: true } } : {};
      const init = await request("initialize", {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "test-client", version: "1.0.0" },
        capabilities,
      });
      expect(init.error).toBeUndefined();
      send({ method: "notifications/initialized" });
      return init;
    },
    async waitNotification(method: string, count = 1) {
      await waitUntil(
        () => notifications.filter((n) => n.method === method).length >= count,
        `${count} ${method} notification(s)`,
      );
    },
    async closeByEof() {
      child.stdin.end();
      return closed;
    },
    async closeBySignal(signal: NodeJS.Signals = "SIGTERM") {
      child.kill(signal);
      return closed;
    },
  };
}

function parseToolJson(response: RpcMessage): Record<string, unknown> {
  expect(response.error).toBeUndefined();
  const content = (response.result as { content?: Array<{ type: string; text?: string }> })?.content;
  const block = content?.[0];
  if (!block || block.type !== "text" || typeof block.text !== "string") {
    throw new Error(`Expected text tool result, got: ${JSON.stringify(response)}`);
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

describe("mcp connect unit helpers", () => {
  test("readServiceSettings handles missing, valid, and malformed files without leaking tokens", () => {
    const dir = tempDir();
    expect(readServiceSettings(join(dir, "missing.json"))).toBeUndefined();

    const validFile = join(dir, "valid.json");
    writeFileSync(validFile, JSON.stringify({ port: 3100, token, global: true, projects: [], dashboard: true }));
    expect(readServiceSettings(validFile)).toEqual({
      port: 3100,
      token,
      global: true,
      projects: [],
    });

    const malformed = join(dir, "malformed.json");
    writeFileSync(malformed, `{"token":"${token}","port":"not-a-number"`);
    let errMsg = "";
    try {
      readServiceSettings(malformed);
    } catch (error) {
      errMsg = (error as Error).message;
    }
    expect(errMsg).toContain("Invalid service settings");
    expect(errMsg).not.toContain(token);

    const invalidSchema = join(dir, "bad-schema.json");
    writeFileSync(invalidSchema, JSON.stringify({ port: 0, token }));
    let schemaMsg = "";
    try {
      readServiceSettings(invalidSchema);
    } catch (error) {
      schemaMsg = (error as Error).message;
    }
    expect(schemaMsg).toContain("Invalid service settings");
    expect(schemaMsg).not.toContain(token);

    expect(sanitizeDiagnostic(`Authorization: Bearer ${token} raw=${token}`, token)).toBe(
      "Authorization: Bearer [redacted] raw=[redacted]",
    );
  });

  test("resolveConnectRoute resolves global, default, named project, linked worktree, subdir, symlink, and unmatched routes", () => {
    const repoA = gitRepo({ "agenthaul.config.mjs": "export default {}" });
    const repoB = gitRepo({ "agenthaul.config.mjs": "export default {}" });
    const repoC = gitRepo({ "agenthaul.config.mjs": "export default {}" });
    const worktreeA = join(tempDir(), "wt-a");
    expect(spawnSync("git", ["worktree", "add", "-b", "feat/wt", worktreeA], { cwd: repoA }).status).toBe(0);
    const canonicalWorktreeA = realpathSync(worktreeA);
    const nestedDir = join(worktreeA, "packages", "sub");
    mkdirSync(nestedDir, { recursive: true });
    const symlinkToRepoA = join(tempDir(), "repo-a-link");
    symlinkSync(repoA, symlinkToRepoA);

    // 1. Global mode -> /mcp with canonical workspace root
    expect(resolveConnectRoute(nestedDir, { port: 3100, global: true, projects: [] })).toEqual({
      kind: "route",
      route: {
        url: "http://127.0.0.1:3100/mcp",
        path: "/mcp",
        workspace: canonicalWorktreeA,
        mode: "global",
      },
    });

    // 2. Single-project default mode (!global, projects: []) -> /mcp
    expect(resolveConnectRoute(symlinkToRepoA, { port: 3100, global: false, projects: [] })).toEqual({
      kind: "route",
      route: {
        url: "http://127.0.0.1:3100/mcp",
        path: "/mcp",
        workspace: realpathSync(repoA),
        mode: "default",
      },
    });

    // 3. Named project routes -> match exact root AND linked worktree via trustKey
    const service = {
      port: 3200,
      global: false,
      projects: [`app=${repoA}`, `api=${repoB}`],
    };
    expect(resolveConnectRoute(repoA, service)).toEqual({
      kind: "route",
      route: {
        url: "http://127.0.0.1:3200/mcp/app",
        path: "/mcp/app",
        workspace: realpathSync(repoA),
        mode: "project",
        projectName: "app",
      },
    });
    expect(resolveConnectRoute(nestedDir, service)).toEqual({
      kind: "route",
      route: {
        url: "http://127.0.0.1:3200/mcp/app",
        path: "/mcp/app",
        workspace: canonicalWorktreeA,
        mode: "project",
        projectName: "app",
      },
    });
    expect(resolveConnectRoute(repoB, service)).toEqual({
      kind: "route",
      route: {
        url: "http://127.0.0.1:3200/mcp/api",
        path: "/mcp/api",
        workspace: realpathSync(repoB),
        mode: "project",
        projectName: "api",
      },
    });

    // 4. Unregistered repo -> unmatched
    expect(resolveConnectRoute(repoC, service)).toEqual({
      kind: "unmatched",
      workspace: realpathSync(repoC),
      key: realpathSync(repoC),
      registeredProjects: ["app", "api"],
    });
  });

  test("formatConnectError produces actionable, token-redacted messages for HTTP and network failures", () => {
    const route = { url: "http://127.0.0.1:3100/mcp", path: "/mcp", workspace: "/tmp/repo", mode: "global" as const };
    const baseCtx = { route, settingsPath: "/home/u/.agenthaul/service.json", workspace: "/tmp/repo", token };

    const err403 = formatConnectError({ status: 403 }, { ...baseCtx, localTrusted: false });
    expect(err403.code).toBe(-32602);
    expect(err403.message).toContain("agenthaul mcp trust");
    expect(err403.message).not.toContain(token);

    const err401 = formatConnectError({ status: 401 }, baseCtx);
    expect(err401.code).toBe(-32603);
    expect(err401.message).toContain("HTTP 401");
    expect(err401.message).not.toContain(token);

    const err404 = formatConnectError({ status: 404 }, baseCtx);
    expect(err404.message).toContain("HTTP 404");

    const connErr = formatConnectError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), baseCtx);
    expect(connErr.code).toBe(-32603);
    expect(connErr.message).toContain("agenthaul mcp status");
    expect(connErr.message).toContain("agenthaul mcp serve");

    const driftErr = formatConnectError(new Error(`Config changed. Bearer ${token}`), baseCtx);
    expect(driftErr.code).toBe(-32602);
    expect(driftErr.message).toContain("agenthaul mcp trust");
    expect(driftErr.message).not.toContain(token);
  });
});

describe("mcp connect integration", () => {
  test("injects X-Agenthaul-Workspace for worktrees and records runs in the daemon dashboard", async () => {
    const home = tempDir();
    const config = `export default { tools: { whoami: { description: "Identify checkout", run: (_, ctx) => ({
      root: ctx.root,
      cwd: process.cwd(),
      daemon: Boolean(process.env.AGENTHAUL_DAEMON_ID),
      hasToken: Boolean(process.env.AGENTHAUL_MCP_TOKEN),
    }) } } };`;
    const repo = gitRepo({ "agenthaul.config.mjs": config });
    const worktree = join(tempDir(), "linked-wt");
    expect(spawnSync("git", ["worktree", "add", "-b", "wt-branch", worktree], { cwd: repo }).status).toBe(0);
    const nestedInWorktree = join(worktree, "src", "nested");
    mkdirSync(nestedInWorktree, { recursive: true });
    const canonicalWt = realpathSync(worktree);

    const daemon = await startDaemon([repo], home, ["--global", "--dashboard"]);
    writeServiceFile(home, { port: daemon.port, token, global: true, projects: [] });

    const bridge = startConnectProcess({ cwd: nestedInWorktree, home });
    try {
      await bridge.initialize();
      const toolsResp = await bridge.request("tools/list");
      expect(toolsResp.error).toBeUndefined();
      const toolNames = ((toolsResp.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(toolNames).toContain("agenthaul_tool_whoami");

      const callResp = await bridge.request("tools/call", { name: "agenthaul_tool_whoami", arguments: {} });
      expect(parseToolJson(callResp)).toEqual({
        root: canonicalWt,
        cwd: canonicalWt,
        daemon: true,
        hasToken: false,
      });

      const status = (await (await fetch(`${daemon.origin}/api/status`, { headers: authHeaders })).json()) as {
        runs: Array<{ root: string; tool: string; branch: string; status: string }>;
      };
      expect(status.runs).toMatchObject([
        { root: canonicalWt, tool: "agenthaul_tool_whoami", branch: "wt-branch", status: "done" },
      ]);
      expect(bridge.stderr()).not.toContain(token);
      expect(bridge.stdout()).not.toContain(token);
    } finally {
      expect(await bridge.closeByEof()).toBe(0);
      await daemon.close();
    }
  }, 20_000);

  test("resolves roots/list and reconnects with updated X-Agenthaul-Workspace and route on notifications/roots/list_changed", async () => {
    const home = tempDir();
    const makeConfig = (label: string) =>
      `export default { tools: { info_${label}: { description: "Info", run: (_, ctx) => ({ label: ${JSON.stringify(label)}, root: ctx.root, daemon: Boolean(process.env.AGENTHAUL_DAEMON_ID) }) } } };`;
    const repoA = gitRepo({ "agenthaul.config.mjs": makeConfig("alpha") });
    const repoB = gitRepo({ "agenthaul.config.mjs": makeConfig("beta") });
    const worktreeA = join(tempDir(), "wt-alpha");
    expect(spawnSync("git", ["worktree", "add", "-b", "alpha-wt", worktreeA], { cwd: repoA }).status).toBe(0);
    const canonicalA = realpathSync(repoA);
    const canonicalWtA = realpathSync(worktreeA);
    const canonicalB = realpathSync(repoB);

    const daemon = await startDaemon([repoA, repoB], home);
    writeServiceFile(home, {
      port: daemon.port,
      token,
      global: false,
      projects: [`repo0=${repoA}`, `repo1=${repoB}`],
    });

    let currentRoots = [repoA];
    const bridge = startConnectProcess({
      cwd: tempDir(), // Non-git cwd proves roots/list drives selection.
      home,
      roots: () => currentRoots,
    });
    try {
      await bridge.initialize();

      // 1. Initial root: repoA -> /mcp/repo0
      expect(parseToolJson(await bridge.request("tools/call", { name: "agenthaul_tool_info_alpha", arguments: {} }))).toEqual({
        label: "alpha",
        root: canonicalA,
        daemon: true,
      });

      // 2. Switch to linked worktree of repoA -> still /mcp/repo0, updated X-Agenthaul-Workspace
      currentRoots = [worktreeA];
      bridge.send({ method: "notifications/roots/list_changed" });
      await bridge.waitNotification("notifications/tools/list_changed", 1);
      expect(parseToolJson(await bridge.request("tools/call", { name: "agenthaul_tool_info_alpha", arguments: {} }))).toEqual({
        label: "alpha",
        root: canonicalWtA,
        daemon: true,
      });

      // 3. Switch to repoB -> switches route to /mcp/repo1 and updates X-Agenthaul-Workspace
      currentRoots = [repoB];
      bridge.send({ method: "notifications/roots/list_changed" });
      await bridge.waitNotification("notifications/tools/list_changed", 2);
      const bToolsResp = await bridge.request("tools/list");
      const bTools = ((bToolsResp.result?.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);
      expect(bTools).toContain("agenthaul_tool_info_beta");
      expect(bTools).not.toContain("agenthaul_tool_info_alpha");
      expect(parseToolJson(await bridge.request("tools/call", { name: "agenthaul_tool_info_beta", arguments: {} }))).toEqual({
        label: "beta",
        root: canonicalB,
        daemon: true,
      });
    } finally {
      expect(await bridge.closeBySignal("SIGTERM")).toBe(0);
      await daemon.close();
    }
  }, 20_000);

  test("returns actionable HTTP 403 diagnostics for untrusted checkouts and config-hash drift without leaking the token", async () => {
    const home = tempDir();
    const repo = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { ping: { description: "Ping", run: () => ({ v: 1 }) } } };`,
    });
    const untrusted = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { nope: { description: "Nope", run: () => ({ v: 1 }) } } };`,
    });

    const daemon = await startDaemon([repo], home, ["--global"]);
    writeServiceFile(home, { port: daemon.port, token, global: true, projects: [] });

    // 1. Untrusted checkout -> HTTP 403 diagnostic (even with --fallback-stdio, trust is never bypassed)
    const untrustedBridge = startConnectProcess({ cwd: untrusted, home, args: ["--fallback-stdio"] });
    try {
      await untrustedBridge.initialize();
      const resp = await untrustedBridge.request("tools/list");
      expect(resp.error).toBeDefined();
      expect(resp.error!.message).toContain("403");
      expect(resp.error!.message).toContain("agenthaul mcp trust");
      expect(untrustedBridge.stderr()).toContain("agenthaul mcp trust");
      expect(untrustedBridge.stderr()).not.toContain(token);
      expect(untrustedBridge.stdout()).not.toContain(token);
    } finally {
      expect(await untrustedBridge.closeByEof()).toBe(0);
    }

    // 2. Trusted checkout that drifts mid-session -> HTTP 403 diagnostic on next request
    const driftBridge = startConnectProcess({ cwd: repo, home });
    try {
      await driftBridge.initialize();
      expect(parseToolJson(await driftBridge.request("tools/call", { name: "agenthaul_tool_ping", arguments: {} }))).toEqual({
        v: 1,
      });

      // Edit config without re-trusting -> daemon rejects next request with HTTP 403
      writeFileSync(
        join(repo, "agenthaul.config.mjs"),
        `export default { tools: { ping: { description: "Ping", run: () => ({ v: 2 }) } } };`,
      );
      const drifted = await driftBridge.request("tools/call", { name: "agenthaul_tool_ping", arguments: {} });
      expect(drifted.error).toBeDefined();
      expect(drifted.error!.message).toContain("403");
      expect(drifted.error!.message).toContain("agenthaul mcp trust");
      expect(driftBridge.stderr()).toContain("agenthaul mcp trust");
      expect(driftBridge.stderr()).not.toContain(token);
      expect(driftBridge.stdout()).not.toContain(token);
    } finally {
      expect(await driftBridge.closeByEof()).toBe(0);
      await daemon.close();
    }
  }, 20_000);

  test("reports unreachable daemon clearly without --fallback-stdio and falls back cleanly with --fallback-stdio", async () => {
    const home = tempDir();
    const repo = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { envcheck: { description: "Check mode", run: (_, ctx) => ({
        root: ctx.root,
        daemon: Boolean(process.env.AGENTHAUL_DAEMON_ID),
      }) } } };`,
    });
    trustRepo(repo, home);
    const deadPort = await getUnusedPort();
    writeServiceFile(home, { port: deadPort, token, global: true, projects: [] });

    // 1. Without --fallback-stdio -> actionable unreachable error mentioning status / serve, no token leak
    const strictBridge = startConnectProcess({ cwd: repo, home });
    try {
      await strictBridge.initialize();
      const resp = await strictBridge.request("tools/list");
      expect(resp.error).toBeDefined();
      expect(resp.error!.message).toContain("agenthaul mcp status");
      expect(resp.error!.message).toContain("agenthaul mcp serve");
      expect(strictBridge.stderr()).toContain("agenthaul mcp status");
      expect(strictBridge.stderr()).not.toContain(token);
      expect(strictBridge.stdout()).not.toContain(token);
    } finally {
      expect(await strictBridge.closeByEof()).toBe(0);
    }

    // 2. With --fallback-stdio -> falls back to local stdio worker
    const fallbackBridge = startConnectProcess({ cwd: repo, home, args: ["--fallback-stdio"] });
    try {
      await fallbackBridge.initialize();
      const result = parseToolJson(await fallbackBridge.request("tools/call", { name: "agenthaul_tool_envcheck", arguments: {} }));
      expect(result).toEqual({ root: realpathSync(repo), daemon: false });
      expect(fallbackBridge.stderr()).toContain("falling back to local stdio");
      expect(fallbackBridge.stderr()).not.toContain(token);
    } finally {
      expect(await fallbackBridge.closeByEof()).toBe(0);
    }
  }, 20_000);

  test("--fallback-stdio handles missing service.json and unmatched --project routes", async () => {
    const home = tempDir();
    const routedRepo = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { routed: { description: "Routed", run: () => ({ daemon: Boolean(process.env.AGENTHAUL_DAEMON_ID) }) } } };`,
    });
    const otherRepo = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { local: { description: "Local", run: (_, ctx) => ({ root: ctx.root, daemon: Boolean(process.env.AGENTHAUL_DAEMON_ID) }) } } };`,
    });
    trustRepo(otherRepo, home);

    // 1. Missing service.json with --fallback-stdio -> falls back to local stdio
    const missingBridge = startConnectProcess({ cwd: otherRepo, home, args: ["--fallback-stdio"] });
    try {
      await missingBridge.initialize();
      expect(parseToolJson(await missingBridge.request("tools/call", { name: "agenthaul_tool_local", arguments: {} }))).toEqual({
        root: realpathSync(otherRepo),
        daemon: false,
      });
    } finally {
      expect(await missingBridge.closeByEof()).toBe(0);
    }

    // 2. Daemon serves only routedRepo, otherRepo is unmatched -> strict errors, --fallback-stdio falls back
    const daemon = await startDaemon([routedRepo], home);
    writeServiceFile(home, {
      port: daemon.port,
      token,
      global: false,
      projects: [`repo0=${routedRepo}`],
    });

    const strictUnmatched = startConnectProcess({ cwd: otherRepo, home });
    try {
      await strictUnmatched.initialize();
      const resp = await strictUnmatched.request("tools/list");
      expect(resp.error).toBeDefined();
      expect(resp.error!.message).toContain("not registered");
      expect(strictUnmatched.stderr()).not.toContain(token);
    } finally {
      expect(await strictUnmatched.closeByEof()).toBe(0);
    }

    const fallbackUnmatched = startConnectProcess({ cwd: otherRepo, home, args: ["--fallback-stdio"] });
    try {
      await fallbackUnmatched.initialize();
      expect(parseToolJson(await fallbackUnmatched.request("tools/call", { name: "agenthaul_tool_local", arguments: {} }))).toEqual({
        root: realpathSync(otherRepo),
        daemon: false,
      });
    } finally {
      expect(await fallbackUnmatched.closeByEof()).toBe(0);
    }

    // 3. With --fallback-stdio on a routed repo, it still uses the HTTP daemon (not stdio)
    const fallbackRouted = startConnectProcess({ cwd: routedRepo, home, args: ["--fallback-stdio"] });
    try {
      await fallbackRouted.initialize();
      expect(parseToolJson(await fallbackRouted.request("tools/call", { name: "agenthaul_tool_routed", arguments: {} }))).toEqual({
        daemon: true,
      });
    } finally {
      expect(await fallbackRouted.closeBySignal("SIGINT")).toBe(0);
      await daemon.close();
    }
  }, 20_000);

  test("hot-reloads a linked worktree on the same bridge after mcp trust without invalidating main", async () => {
    const home = tempDir();
    const main = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { ver: { description: "Version", run: () => ({ v: 1 }) } } };`,
    });
    const worktree = join(tempDir(), "linked-wt");
    expect(spawnSync("git", ["worktree", "add", "-b", "wt-reload", worktree], { cwd: main }).status).toBe(0);

    const daemon = await startDaemon([main], home);
    writeServiceFile(home, { port: daemon.port, token, global: false, projects: [`repo0=${main}`] });

    const wtBridge = startConnectProcess({ cwd: worktree, home });
    const mainBridge = startConnectProcess({ cwd: main, home });
    try {
      await wtBridge.initialize();
      await mainBridge.initialize();
      expect(parseToolJson(await wtBridge.request("tools/call", { name: "agenthaul_tool_ver", arguments: {} }))).toEqual({ v: 1 });
      expect(parseToolJson(await mainBridge.request("tools/call", { name: "agenthaul_tool_ver", arguments: {} }))).toEqual({ v: 1 });

      // Modify linked worktree config -> 403 until trusted; main stays trusted at v1.
      writeFileSync(
        join(worktree, "agenthaul.config.mjs"),
        `export default { tools: { ver: { description: "Version", run: () => ({ v: 2 }) } } };`,
      );
      const rejected = await wtBridge.request("tools/call", { name: "agenthaul_tool_ver", arguments: {} });
      expect(rejected.error?.message).toContain("403");
      expect(parseToolJson(await mainBridge.request("tools/call", { name: "agenthaul_tool_ver", arguments: {} }))).toEqual({ v: 1 });

      // Trust linked worktree -> same bridge hot-reloads to v2 while main remains v1.
      trustRepo(worktree, home);
      expect(parseToolJson(await wtBridge.request("tools/call", { name: "agenthaul_tool_ver", arguments: {} }))).toEqual({ v: 2 });
      expect(parseToolJson(await mainBridge.request("tools/call", { name: "agenthaul_tool_ver", arguments: {} }))).toEqual({ v: 1 });
    } finally {
      expect(await wtBridge.closeByEof()).toBe(0);
      expect(await mainBridge.closeByEof()).toBe(0);
      await daemon.close();
    }
  }, 20_000);
});
