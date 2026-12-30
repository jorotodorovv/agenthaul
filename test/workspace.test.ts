import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverConfig, loadConfig } from "../src/config.js";
import { gitRepo, tempDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const home = tempDir();
const env = { ...process.env, HOME: home };
function trust(cwd: string, action = "trust") {
  const result = spawnSync(process.execPath, [cli, "mcp", action], { cwd, env });
  expect(result.status).toBe(0);
}

function client(cwd: string) {
  const child = spawn(process.execPath, [cli, "mcp", "--global"], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise(resolve => child.on("close", resolve));
  const send = (packet: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
  async function next() {
    const line = await lines.next();
    if (line.done) throw new Error("Unexpected end of MCP session");
    return JSON.parse(line.value) as { jsonrpc: string; id?: number | string; method?: string; result?: unknown; error?: unknown };
  }
  return {
    send, next,
    async initialize(roots: boolean) {
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: roots ? { roots: { listChanged: true } } : {} } });
      expect(await next()).toMatchObject({ id: 1, result: { capabilities: { tools: { listChanged: true } } } });
      send({ method: "notifications/initialized" });
    },
    async close() {
      child.stdin.end();
      expect(await closed).toBe(0);
    },
  };
}

function fixture(name: string) {
  return `export default { tools: { ${name}: { description: "Location", run(_, ctx) {
    return { root: ctx.root, cwd: process.cwd(), label: ctx.env("LABEL") };
  } } } };`;
}

test("discovery is deterministic and explicit config wins from a subdirectory", async () => {
  const root = gitRepo({ "tools/agenthaul/agenthaul.config.mjs": fixture("tools") });
  const cwd = join(root, "tools");
  expect((await loadConfig(undefined, cwd)).config.tools).toHaveProperty("tools");
  mkdirSync(join(root, ".agenthaul"));
  writeFileSync(join(root, ".agenthaul/agenthaul.config.mjs"), fixture("hidden"));
  expect(discoverConfig(root)).toBe(join(root, ".agenthaul/agenthaul.config.mjs"));
  writeFileSync(join(root, "agenthaul.config.mjs"), fixture("top"));
  expect((await loadConfig(undefined, cwd)).config.tools).toHaveProperty("top");
  expect((await loadConfig("agenthaul/agenthaul.config.mjs", cwd)).config.tools).toHaveProperty("tools");
});

test("global MCP skips untrusted configs, external symlinks, and missing projects without importing them", async () => {
  const dir = tempDir();
  const marker = join(dir, "imported");
  const source = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, "bad"); export default {};`;
  const root = gitRepo({ "agenthaul.config.mjs": source });
  const link = gitRepo({});
  symlinkSync(join(root, "agenthaul.config.mjs"), join(link, "agenthaul.config.mjs"));
  expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: link, env }).status).not.toBe(0);
  trust(root);
  trust(root, "untrust");
  expect(existsSync(marker)).toBe(false);
  for (const cwd of [root, link, dir]) {
    const c = client(cwd);
    try {
      await c.initialize(false);
      c.send({ id: 2, method: "tools/list" });
      expect(await c.next()).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: [] } });
      c.send({ id: 3, method: "ping" });
      expect(await c.next()).toMatchObject({ id: 3, result: {} });
    } finally { await c.close(); }
  }
  expect(existsSync(marker)).toBe(false);
}, 15000);

test("global MCP uses cwd without roots support and serves bundled resources", async () => {
  const root = gitRepo({ "tools/agenthaul/agenthaul.config.mjs": fixture("local") });
  trust(root);
  const c = client(join(root, "tools"));
  try {
    await c.initialize(false);
    c.send({ id: 2, method: "tools/list" });
    expect(await c.next()).toMatchObject({ id: 2, result: { tools: [{ name: "agenthaul_checkout" }, { name: "agenthaul_tool_local" }, { name: "agenthaul_progress_state" }] } });
    c.send({ id: 3, method: "resources/read", params: { uri: "agenthaul://skill/references/pr-comment.md" } });
    expect(JSON.stringify(await c.next())).toContain("Ingredients");
    c.send({ id: 4, method: "resources/read", params: { uri: "agenthaul://skill/../../.env.local" } });
    expect(await c.next()).toMatchObject({ id: 4, error: { code: -32602, data: { uri: "agenthaul://skill/../../.env.local" } } });
  } finally { await c.close(); }
});

test("roots take priority over cwd, switch workers, and fail closed for multiple roots", async () => {
  const a = gitRepo({ "agenthaul.config.mjs": fixture("first") });
  const b = gitRepo({ "agenthaul.config.mjs": fixture("second"), ".env.local": "LABEL=project-b" });
  trust(a);
  trust(b);
  const c = client(a);
  const root = (path: string) => ({ uri: pathToFileURL(path).href });
  try {
    await c.initialize(true);
    const request = await c.next();
    expect(request.method).toBe("roots/list");
    c.send({ id: 2, method: "tools/list" });
    c.send({ id: request.id, result: { roots: [root(b)] } });
    expect(await c.next()).toMatchObject({ id: 2, result: { tools: [{ name: "agenthaul_checkout" }, { name: "agenthaul_tool_second" }, { name: "agenthaul_progress_state" }] } });
    c.send({ id: 3, method: "tools/call", params: { name: "agenthaul_tool_second" } });
    expect(await c.next()).toMatchObject({ id: 3, result: { content: [{ text: JSON.stringify({ root: b, cwd: b, label: "project-b" }, null, 2) }] } });
    c.send({ method: "notifications/roots/list_changed" });
    const refresh = await c.next();
    c.send({ id: 4, method: "tools/call", params: { name: "agenthaul_tool_second" } });
    expect(await c.next()).toMatchObject({ id: 4, error: { code: -32602 } });
    c.send({ id: refresh.id, result: { roots: [root(a)] } });
    expect((await c.next()).method).toBe("notifications/tools/list_changed");
    c.send({ id: 5, method: "tools/list" });
    expect(await c.next()).toMatchObject({ id: 5, result: { tools: [{ name: "agenthaul_checkout" }, { name: "agenthaul_tool_first" }, { name: "agenthaul_progress_state" }] } });
    c.send({ method: "notifications/roots/list_changed" });
    c.send({ id: (await c.next()).id, result: { roots: [root(a), root(b)] } });
    expect((await c.next()).method).toBe("notifications/tools/list_changed");
    c.send({ id: 6, method: "tools/list" });
    expect(await c.next()).toMatchObject({ id: 6, result: { tools: [] } });
  } finally { await c.close(); }
}, 15000);

test("linked worktrees inherit trust from the main repository, while spoofed .git pointers do not", async () => {
  const root = gitRepo({ "agenthaul.config.mjs": fixture("project") });
  const linked = join(tempDir(), "other checkout");
  expect(spawnSync("git", ["worktree", "add", "--detach", linked], { cwd: root }).status).toBe(0);
  const spoofed = tempDir();
  writeFileSync(join(spoofed, ".git"), `gitdir: ${join(root, ".git")}\n`);
  writeFileSync(join(spoofed, "agenthaul.config.mjs"), fixture("spoofed"));
  trust(root);
  const c = client(root);
  try {
    await c.initialize(true);
    c.send({ id: (await c.next()).id, result: { roots: [{ uri: pathToFileURL(linked).href }] } });
    c.send({ id: 2, method: "tools/list" });
    expect(await c.next()).toMatchObject({ id: 2, result: { tools: [{ name: "agenthaul_checkout" }, { name: "agenthaul_tool_project" }, { name: "agenthaul_progress_state" }] } });
    c.send({ id: 3, method: "tools/call", params: { name: "agenthaul_tool_project" } });
    expect(await c.next()).toMatchObject({ id: 3, result: { content: [{ text: JSON.stringify({ root: linked, cwd: linked }, null, 2) }] } });

    c.send({ method: "notifications/roots/list_changed" });
    c.send({ id: (await c.next()).id, result: { roots: [{ uri: pathToFileURL(spoofed).href }] } });
    expect((await c.next()).method).toBe("notifications/tools/list_changed");
    c.send({ id: 4, method: "tools/list" });
    expect(await c.next()).toMatchObject({ id: 4, result: { tools: [] } });

    trust(linked, "untrust");
    c.send({ method: "notifications/roots/list_changed" });
    c.send({ id: (await c.next()).id, result: { roots: [{ uri: pathToFileURL(root).href }] } });
    c.send({ id: 5, method: "tools/list" });
    expect(await c.next()).toMatchObject({ id: 5, result: { tools: [] } });
  } finally { await c.close(); }
});
