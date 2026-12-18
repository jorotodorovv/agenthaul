import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { listen } from "../src/mcp/http.js";
import { gitRepo, tempDir } from "./helpers.js";

const token = randomBytes(32).toString("hex");
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function launch(...repos: string[]) {
  const env = { ...process.env, HOME: tempDir(), AGENTHAUL_MCP_TOKEN: token };
  for (const cwd of repos) {
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd, env }).status).toBe(0);
  }
  const projects = repos.flatMap((root, index) => ["--project", `repo${index}=${root}`]);
  const child = spawn(process.execPath, [cli, "mcp", "serve", "--port", "0", ...projects], { env });
  const closed = new Promise(resolve => child.on("close", resolve));
  const urls: string[] = [];
  const lines = createInterface({ input: child.stderr });
  for await (const line of lines) {
    if (line.startsWith("Agenthaul MCP listening at ")) urls.push(line.split(" ").at(-1)!);
    if (urls.length === repos.length) break;
  }
  expect(urls.length).toBe(repos.length);
  const clients: Client[] = [];
  return {
    url: urls[0]!,
    async connect(index = 0) {
      const client = new Client({ name: "test", version: "1" });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(urls[index]!), { requestInit: { headers } }));
      return client;
    },
    async close() {
      await Promise.all(clients.map(client => client.close()));
      child.kill("SIGTERM");
      expect(await closed).toBe(0);
    },
  };
}

async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("Missing tool result");
  return JSON.parse(block.text) as Record<string, unknown>;
}

test("HTTP requires a secret and trusted checkouts, and rejects unauthenticated or cross-origin requests", async () => {
  const repo = gitRepo({ "agenthaul.config.mjs": "export default {}" });
  const options = { port: 0, token, projects: [`test=${repo}`], maxPhones: 1 };
  await expect(listen({ ...options, token: "short" })).rejects.toThrow("AGENTHAUL_MCP_TOKEN");
  await expect(listen(options)).rejects.toThrow("trusted config");
  const daemon = await launch(repo);
  try {
    const { url } = daemon;
    expect((await fetch(url)).status).toBe(401);
    expect((await (await daemon.connect()).listTools()).tools).toEqual([]);
    expect((await fetch(url, { headers: { ...headers, Origin: "https://example.org" } })).status).toBe(403);
    expect((await fetch(url + "/other", { headers })).status).toBe(404);
    expect((await fetch(url, { headers, method: "POST", body: "{" })).status).toBe(400);
    expect((await fetch(url, { headers, method: "POST", body: "x".repeat(4 * 1024 * 1024 + 1) })).status).toBe(413);
  } finally { await daemon.close(); }
});

test("concurrent clients can reuse request ids and project workers isolate cwd and credentials", async () => {
  const config = `export default { tools: { echo: { description: 'Echo', run: async (_, ctx) => {
    return { root: ctx.root, hasToken: Boolean(process.env.AGENTHAUL_MCP_TOKEN) };
  } } } };`;
  const a = gitRepo({ "agenthaul.config.mjs": config });
  const b = gitRepo({ "agenthaul.config.mjs": config });
  const daemon = await launch(a, b);
  try {
    const clients = await Promise.all([daemon.connect(), daemon.connect(), daemon.connect(1)]);
    const results = await Promise.all(clients.map(client => tool(client, "agenthaul_tool_echo")));
    expect(results).toEqual([a, a, b].map(root => ({ root, hasToken: false })));
  } finally { await daemon.close(); }
}, 15000);

test("a fresh client can collect a detached job, reuse its phone, observe limits and shut it down", async () => {
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  const repo = gitRepo({ "agenthaul.config.mjs": `
    import { fakePhoneProvider } from "${helpers}";
    import { writeFileSync } from "node:fs";
    const { provider } = fakePhoneProvider();
    provider.destroy = async id => writeFileSync(id + ".destroyed", "");
    export default { phone: { machine: { provider, from: "snap" }, prepare: () => new Promise(resolve => setTimeout(resolve, 150)) } };
  ` });
  const daemon = await launch(repo);
  try {
    const first = await daemon.connect();
    const job = await tool(first, "agenthaul_phone_session", { action: "up", async: true });
    expect(job.jobId).toBeString();
    await first.close();
    const next = await daemon.connect();
    const jobs = await tool(next, "agenthaul_job", { action: "list" });
    expect(jobs.jobs).toMatchObject([{ jobId: job.jobId }]);
    expect(await tool(next, "agenthaul_phone_session", { action: "up" })).toMatchObject({ ok: false, error: expect.stringContaining("limit") });
    const phone = await tool(next, "agenthaul_job", { action: "wait", id: job.jobId, waitSeconds: 5 });
    expect(phone.id).toBe("phone-vm-1");
    expect(await tool(next, "agenthaul_phone_session", { action: "list" })).toMatchObject({ ids: [phone.id] });
    expect(await tool(next, "agenthaul_phone_act", { id: phone.id, steps: [{ action: "ui" }] })).toMatchObject({ ok: true });
    const messages: string[] = [];
    await next.callTool({ name: "agenthaul_phone_session", arguments: { action: "down", id: phone.id } },
      { onprogress: p => messages.push(p.message ?? "") });
    expect(messages.join(" ")).toContain("Destroying cloud phone");
    expect(existsSync(join(repo, "phone-vm-1.destroyed"))).toBe(true);
    expect(await tool(next, "agenthaul_phone_session", { action: "up" })).toMatchObject({ id: "phone-vm-2" });
    await next.close();
    expect(existsSync(join(repo, "phone-vm-2.destroyed"))).toBe(false);
  } finally { await daemon.close(); }
  expect(existsSync(join(repo, "phone-vm-2.destroyed"))).toBe(true);
}, 15000);
