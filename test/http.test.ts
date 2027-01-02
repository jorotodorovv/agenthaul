import { dashboardHost } from "../src/mcp/dashboard.js";
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { definition } from "../src/mcp/service.js";
import { RunStore } from "../dashboard/src/store.js";
import { openLedger } from "../src/core/usage.js";
import { listen } from "../src/mcp/http.js";
import { gitRepo, tempDir } from "./helpers.js";

const token = randomBytes(32).toString("hex");
const headers = {
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function launch(...repos: string[]) {
  return start(repos);
}

async function start(repos: string[], home = tempDir(), extra: string[] = [], extraEnv: Record<string, string> = {}) {
  const env = {
    ...process.env,
    HOME: home,
    AGENTHAUL_USAGE_LEDGER: join(home, "usage.jsonl"),
    AGENTHAUL_MCP_TOKEN: token,
    AGENTHAUL_REAP_INTERVAL_MS: "0",
    ...extraEnv,
  };
  for (const cwd of repos) {
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd, env }).status).toBe(0);
  }
  const projects = repos.flatMap((root, index) => ["--project", `repo${index}=${root}`]);
  const child = spawn(
    process.execPath,
    [cli, "mcp", "serve", "--port", "0", ...(extra.includes("--global") ? [] : projects), ...extra],
    { env },
  );
  const closed = new Promise((resolve) => child.on("close", resolve));
  const urls: string[] = [];
  const stderr: string[] = [];
  const lines = createInterface({ input: child.stderr });
  lines.on("line", (line) => stderr.push(line));
  for await (const line of lines) {
    if (line.startsWith("Agenthaul MCP listening at ")) urls.push(line.split(" ").at(-1)!);
    if (urls.length === repos.length) break;
  }
  expect(urls.length).toBe(repos.length);
  const clients: Client[] = [];
  return {
    url: urls[0]!,
    stderr,
    async connect(index = 0, workspace?: string) {
      const client = new Client({ name: "test", version: "1" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(urls[index]!), {
          requestInit: { headers: { ...headers, ...(workspace && { "X-Agenthaul-Workspace": workspace }) } },
        }),
      );
      return client;
    },
    async close() {
      await Promise.all(clients.map((client) => client.close()));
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

test("HTTP --toolset full overrides inherited AGENTHAUL_MCP_TOOLSET=core on workers", async () => {
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  const repo = gitRepo({
    "agenthaul.config.mjs": `
      import { localProvider, tempDir } from ${JSON.stringify(helpers)};
      const provider = localProvider(tempDir());
      export default {
        check: { machine: { provider, persistent: { name: "local" }, queue: false }, steps: { ok: "true" } },
        run: { machine: { provider, persistent: { name: "local" }, queue: false } },
      };
    `,
  });
  const daemon = await start([repo], tempDir(), ["--toolset", "full"], { AGENTHAUL_MCP_TOOLSET: "core" });
  try {
    const client = await daemon.connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("agenthaul_check");
    expect(names).toContain("agenthaul_reap");
    expect(names).toContain("agenthaul_usage");
  } finally {
    await daemon.close();
  }
}, 15000);

test("HTTP requires a secret and trusted checkouts, and rejects unauthenticated or cross-origin requests", async () => {
  const repo = gitRepo({ "agenthaul.config.mjs": "export default {}" });
  const options = { port: 0, token, projects: [`test=${repo}`], maxPhones: 1 };
  await expect(listen({ ...options, token: "short" })).rejects.toThrow("AGENTHAUL_MCP_TOKEN");
  await expect(listen(options)).rejects.toThrow("trusted config");
  const daemon = await launch(repo);
  try {
    const { url } = daemon;
    for (const path of ["/", "/api/status", "/api/events", "/api/search?q=x"]) {
      expect((await fetch(new URL(path, url), { headers })).status).toBe(404);
    }
    expect((await fetch(url)).status).toBe(401);
    expect((await (await daemon.connect()).listTools()).tools).toEqual([]);
    expect((await fetch(url, { headers: { ...headers, Origin: "https://example.org" } })).status).toBe(403);
    expect((await fetch(url + "/other", { headers })).status).toBe(404);
    expect((await fetch(url, { headers, method: "POST", body: "{" })).status).toBe(400);
    expect((await fetch(url, { headers, method: "POST", body: "x".repeat(4 * 1024 * 1024 + 1) })).status).toBe(413);
  } finally {
    await daemon.close();
  }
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
    const results = await Promise.all(clients.map((client) => tool(client, "agenthaul_tool_echo")));
    expect(results).toEqual([a, a, b].map((root) => ({ root, hasToken: false })));
  } finally {
    await daemon.close();
  }
}, 15000);

test("a workspace watch survives its HTTP client disconnecting and a fresh client can resume the VM", async () => {
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { localProvider } from "${helpers}";
    import { existsSync, unlinkSync, writeFileSync } from "node:fs";
    const home = ${JSON.stringify(home)};
    const provider = localProvider(home);
    const paused = home + "/paused";
    provider.lookup = async () => ({ id: "local", state: existsSync(paused) ? "paused" : "running" });
    provider.suspend = async () => writeFileSync(paused, "");
    provider.wake = async () => unlinkSync(paused);
    export default { workspace: {
      machine: { provider, persistent: { id: "local" } },
      idleCheck: 'if [ -f "$HOME/done" ]; then echo idle; else echo busy; fi',
      idleSeconds: 1
    } };`,
  });
  const daemon = await launch(repo);
  try {
    const first = await daemon.connect();
    const job = await tool(first, "agenthaul_workspace", { action: "watch", async: true });
    expect(job.jobId).toBeString();
    await first.close();

    // Work finishes with no client connected. The daemon owns the idle timer.
    writeFileSync(join(home, "done"), "");
    const paused = join(home, "paused");
    const deadline = Date.now() + 5000;
    while (!existsSync(paused) && Date.now() < deadline) await Bun.sleep(50);
    expect(existsSync(paused)).toBe(true);
    const next = await daemon.connect();
    const { jobs } = await tool(next, "agenthaul_job", { action: "list" });
    expect(jobs).toMatchObject([{ jobId: job.jobId }]);
    const result = await tool(next, "agenthaul_job", { action: "wait", id: job.jobId, waitSeconds: 5 });
    expect(result).toEqual({ id: "local", state: "paused" });
    expect(await tool(next, "agenthaul_workspace", { action: "status" })).toEqual(result);
    expect(await tool(next, "agenthaul_workspace", { action: "up" })).toEqual({ id: "local", state: "running" });
  } finally {
    await daemon.close();
  }
}, 15000);

test("a fresh client can collect a detached job, reuse its phone, observe limits and shut it down", async () => {
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { fakePhoneProvider } from "${helpers}";
    import { writeFileSync } from "node:fs";
    const { provider } = fakePhoneProvider();
    provider.destroy = async id => writeFileSync(id + ".destroyed", "");
    export default { phone: { machine: { provider, from: "snap" }, prepare: () => new Promise(resolve => setTimeout(resolve, 150)) } };
  `,
  });
  const daemon = await launch(repo);
  try {
    const first = await daemon.connect();
    const job = await tool(first, "agenthaul_phone_session", { action: "up", async: true });
    expect(job.jobId).toBeString();
    await first.close();
    const next = await daemon.connect();
    const jobs = await tool(next, "agenthaul_job", { action: "list" });
    expect(jobs.jobs).toMatchObject([{ jobId: job.jobId }]);
    expect(await tool(next, "agenthaul_phone_session", { action: "up" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("limit"),
    });
    const phone = await tool(next, "agenthaul_job", { action: "wait", id: job.jobId, waitSeconds: 5 });
    expect(phone.id).toBe("phone-vm-1");
    expect(await tool(next, "agenthaul_phone_session", { action: "list" })).toMatchObject({ ids: [phone.id] });
    expect(await tool(next, "agenthaul_phone_act", { id: phone.id, steps: [{ action: "ui" }] })).toMatchObject({ ok: true });
    const messages: string[] = [];
    await next.callTool(
      { name: "agenthaul_phone_session", arguments: { action: "down", id: phone.id } },
      { onprogress: (p) => messages.push(p.message ?? "") },
    );
    expect(messages.join(" ")).toContain("Destroying cloud phone");
    expect(existsSync(join(repo, "phone-vm-1.destroyed"))).toBe(true);
    expect(await tool(next, "agenthaul_phone_session", { action: "up" })).toMatchObject({ id: "phone-vm-2" });
    await next.close();
    expect(existsSync(join(repo, "phone-vm-2.destroyed"))).toBe(false);
  } finally {
    await daemon.close();
  }
  expect(existsSync(join(repo, "phone-vm-2.destroyed"))).toBe(true);
}, 15000);

test("linked worktrees share phones and jobs, named routes reject other checkouts", async () => {
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  const config = `import { fakePhoneProvider } from "${helpers}";
    const { provider } = fakePhoneProvider();
    export default { phone: { machine: { provider, from: "snap" } },
      tools: { cwd: { description: 'cwd', run: () => ({ root: process.cwd() }) } } };`;
  const a = gitRepo({ "agenthaul.config.mjs": config });
  const b = gitRepo({ "agenthaul.config.mjs": config });
  const worktree = join(tempDir(), "linked");
  expect(spawnSync("git", ["worktree", "add", "-b", "topic", worktree], { cwd: a }).status).toBe(0);
  const daemon = await launch(a, b);
  try {
    const main = await daemon.connect();
    const linked = await daemon.connect(0, worktree);
    const other = await daemon.connect(1);
    expect(await tool(linked, "agenthaul_tool_cwd")).toEqual({ root: worktree });
    expect((await fetch(daemon.url, { headers: { ...headers, "X-Agenthaul-Workspace": b } })).status).toBe(403);
    const up = await tool(linked, "agenthaul_phone_session", { action: "up", async: true });
    const phone = await tool(main, "agenthaul_job", { action: "wait", id: up.jobId });
    expect(phone.id).toBe("phone-vm-1");
    expect(await tool(main, "agenthaul_phone_session", { action: "list" })).toMatchObject({ ids: [phone.id] });
    expect(await tool(other, "agenthaul_phone_session", { action: "up" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("limit"),
    });
    expect(await tool(main, "agenthaul_phone_session", { action: "down", id: phone.id })).toMatchObject({ ok: true });
    expect(await tool(other, "agenthaul_phone_session", { action: "up" })).toMatchObject({ ok: true });
  } finally {
    await daemon.close();
  }
}, 15000);

test("global mode requires a trusted root and retains redacted, searchable history across restarts", async () => {
  const home = tempDir();
  const repo = gitRepo(
    {
      "agenthaul.config.mjs": `export default { tools: { fail: {
    description:'fail', run:()=>{throw Error('diagnostic '+ 'test-sensitive-value')}
  } } }`,
    },
    { ".env.local": "PASSWORD=test-sensitive-value" },
  );
  const untrusted = gitRepo({ "agenthaul.config.mjs": "export default {}" });
  const first = await start([repo], home, ["--global", "--dashboard"]);
  try {
    for (const workspace of ["", untrusted, "relative"]) {
      expect(
        (await fetch(first.url, { headers: { ...headers, ...(workspace && { "X-Agenthaul-Workspace": workspace }) } }))
          .status,
      ).toBeGreaterThanOrEqual(400);
    }
    const client = await first.connect(0, repo);
    expect((await client.callTool({ name: "agenthaul_tool_fail", arguments: {} })).isError).toBe(true);
  } finally {
    await first.close();
  }
  const daemon = await start([repo], home, ["--global", "--dashboard"]);
  try {
    const base = new URL(daemon.url).origin;
    for (const path of ["/api/status", "/api/events", "/api/search?q=x", "/api/logs/job-abc"]) {
      expect((await fetch(base + path)).status).toBe(401);
    }
    const shell = await (await fetch(base)).text();
    expect(shell).not.toContain(token);
    const script = shell.match(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
    const status = (await (await fetch(base + "/api/status", { headers })).json()) as { runs: { id: string }[] };
    expect(status.runs).toMatchObject([{ root: repo, status: "failed", tool: "agenthaul_tool_fail", branch: "main" }]);
    const id = status.runs[0]!.id;
    const output = await (await fetch(base + "/api/logs/" + id, { headers })).text();
    expect(output).toContain("diagnostic");
    expect(output).not.toContain("test-sensitive-value");
    expect(await (await fetch(base + "/api/search?q=diagnostic", { headers })).json()).toEqual([id]);
    const events = await fetch(base + "/api/events", { headers });
    const reader = events.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(id);
    await reader.cancel();
  } finally {
    await daemon.close();
  }
}, 15000);

test("daemon policy checks the shared ledger before provisioning", async () => {
  const home = tempDir();
  const file = join(home, "budgets.json");
  writeFileSync(file, JSON.stringify({ "fake-phone": { limit: 1, unit: "machineMinutes" } }));
  writeFileSync(
    join(home, "usage.jsonl"),
    JSON.stringify({
      version: 1,
      sessionId: "session",
      machineId: "vm",
      provider: "fake-phone",
      mode: "ephemeral",
      purpose: "phone",
      outcome: "destroyed",
      startedAt: new Date(Date.now() - 120000).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 120000,
      units: { machineMinutes: 2, phoneHours: 0.033 },
    }) + "\n",
  );
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { fakePhoneProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
    export default { usage:{ ledgerPath:"ignore.jsonl", enforce:"warn" },phone:{ machine:{ provider:fakePhoneProvider().provider,from:"snap" } } };`,
  });
  const daemon = await start([repo], home, ["--budgets", file]);
  try {
    const result = await (await daemon.connect()).callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("budget exhausted");
  } finally {
    await daemon.close();
  }
});

test("service definitions escape paths for systemd and launchd", () => {
  const command = ["/opt/node", "/dir with spaces/100%/$cli&.js", "mcp", "serve", "--service"];
  expect(definition("linux", command, "/tmp", "/bin")).toContain('"/dir with spaces/100%%/$$cli&.js"');
  expect(definition("darwin", command, "/tmp", "/bin")).toContain("cli&amp;.js</string>");
  expect(() => definition("linux", command, "/tmp\nExecStart=bad", "/bin")).toThrow();
});

test("dashboard streams both job channels and cancellation reaches the owning worker", async () => {
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { localProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
    export default { run:{ machine:{ provider:localProvider(${JSON.stringify(tempDir())}) } } };`,
  });
  const daemon = await start([repo], tempDir(), ["--dashboard"]);
  try {
    const client = await daemon.connect();
    const result = await tool(client, "agenthaul_run", {
      command: "echo hello-out; echo hello-err >&2; sleep 6",
      async: true,
    });
    const base = new URL(daemon.url).origin;
    const url = base + "/api/logs/" + result.jobId;
    let logs = "";
    for (let i = 0; i < 80; i++) {
      logs = await (await fetch(url, { headers })).text();
      if (logs.includes("hello-err")) break;
      await Bun.sleep(50);
    }
    expect(logs).toContain("[stdout] run hello-out");
    expect(logs).toContain("[stderr] run hello-err");
    const byteOffset = logs.indexOf("hello-err");
    expect(await (await fetch(url + "?offset=" + byteOffset, { headers })).text()).toStartWith("hello-err");
    const action = base + "/api/action?action=cancel&id=" + result.jobId;
    expect((await fetch(action, { method: "POST", headers })).status).toBe(403);
    const cancelled = await fetch(action, {
      method: "POST",
      headers: { ...headers, "X-Agenthaul-Workspace": repo, Origin: base },
    });
    expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
    const state = await (await fetch(base + "/api/status", { headers })).json();
    expect(state).toMatchObject({ runs: [{ status: "cancelled", machine: "local", provider: "local", files: 1 }] });
  } finally {
    await daemon.close();
  }
}, 15000);

test("SQLite migration preserves originals and prunes expired runs and their FTS entries", () => {
  const dir = tempDir();
  const started = Date.now() - 3 * 86400000;
  for (const id of ["job-aaa", "job-bbb"]) {
    writeFileSync(
      join(dir, id + ".json"),
      JSON.stringify({
        id,
        started,
        root: dir,
        project: dir,
        tool: "check",
        status: "running",
        pid: process.pid,
        stages: [],
        ...(id === "job-aaa" && { ended: started + 1 }),
      }),
    );
    writeFileSync(join(dir, id + ".log"), "test");
  }
  writeFileSync(join(dir, "usage.jsonl"), "unrelated");
  const db = openLedger(join(dir, "agenthaul.db"));
  const store = new RunStore(db, "test", dashboardHost);
  store.migrate(dir);
  expect(store.search("tes").sort()).toEqual(["job-aaa", "job-bbb"]);
  store.prune(1);
  store.migrate(dir);
  expect(store.list().map((r) => r.id)).toEqual(["job-bbb"]);
  expect(store.search("tes")).toEqual(["job-bbb"]);
  expect(existsSync(join(dir, "job-aaa.log"))).toBe(true);
  expect(existsSync(join(dir, "job-bbb.log"))).toBe(true);
  expect(existsSync(join(dir, "usage.jsonl"))).toBe(true);
});

test.skipIf(process.platform !== "linux")(
  "user service installs private settings and uninstalls without deleting history",
  () => {
    const home = tempDir();
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: home,
      PATH: home + ":" + process.env.PATH,
      AGENTHAUL_MCP_TOKEN: token,
    };
    writeFileSync(join(home, "systemctl"), '#!/bin/sh\necho "$@" >> "$HOME/commands"\n', { mode: 0o700 });
    const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, "mcp", ...args], { env });
    expect(invoke("install", "--global").status).toBe(0);
    const settings = join(home, ".agenthaul/service.json");
    const unit = join(home, "systemd/user/dev.agenthaul.mcp.service");
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    expect(readFileSync(unit, "utf8")).not.toContain(token);
    expect(invoke("status").status).toBe(0);
    writeFileSync(join(home, ".agenthaul/usage.jsonl"), "test");
    expect(invoke("uninstall").status).toBe(0);
    expect(existsSync(settings)).toBe(false);
    expect(existsSync(unit)).toBe(false);
    expect(existsSync(join(home, ".agenthaul/usage.jsonl"))).toBe(true);
    expect(readFileSync(join(home, "commands"), "utf8")).toContain("--user enable --now dev.agenthaul.mcp.service");
  },
);

test("HTTP startup and service installation reject disabled recording before opening SQLite", () => {
  const home = tempDir();
  for (const setting of ["off", "none", "0", "false"]) {
    const env = { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: setting, AGENTHAUL_MCP_TOKEN: token };
    for (const action of ["serve", "install"]) {
      const result = spawnSync(process.execPath, [cli, "mcp", action, "--global"], { env, timeout: 3000 });
      expect(result.stderr.toString()).toContain("AGENTHAUL_USAGE_LEDGER is disabled");
    }
  }
  expect(existsSync(join(home, ".agenthaul", "agenthaul.db"))).toBe(false);
});

test("detached iOS cancellation retains the provider run until CI confirms termination", async () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `let attempts = 0;
      export default { ios: { runner: {
        name: "test-ci", trigger: async () => ({ id: "build-42" }),
        status: async id => ({ id, status: attempts >= 2 ? "cancelled" : "running" }),
        cancel: async () => { if (++attempts === 1) throw Error("temporary failure"); },
        artifacts: async () => [], downloadArtifact: async () => new Uint8Array()
      } } };`,
  });
  const daemon = await start([repo], home, ["--dashboard"]);
  try {
    const client = await daemon.connect();
    const { jobId } = await tool(client, "agenthaul_ios_run", { ref: "main", async: true });
    const base = new URL(daemon.url).origin;
    const status = async () => (await (await fetch(base + "/api/status", { headers })).json()) as {
      runs: { status: string; machine?: string }[];
    };
    for (let i = 0; i < 50 && !(await status()).runs[0]?.machine; i++) await Bun.sleep(20);
    expect((await status()).runs[0]).toMatchObject({ machine: "build-42", status: "running" });
    const cancel = await tool(client, "agenthaul_job", { action: "cancel", id: jobId });
    if (cancel.status === "running") {
      expect(cancel).toMatchObject({ cancellationRequested: true, remote: { runner: "test-ci", id: "build-42" } });
    }
    const result = await tool(client, "agenthaul_job", { action: "wait", id: jobId, waitSeconds: 8 });
    expect(result).toMatchObject({ status: "cancelled", runner: "test-ci", id: "build-42" });
    expect((await status()).runs[0]).toMatchObject({ machine: "build-42", status: "cancelled" });
  } finally {
    await daemon.close();
  }
}, 20000);

test("failed CI cancellation stays unconfirmed in MCP, history and usage", async () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `export default { ios: { runner: {
      name: "test-ci", trigger: async () => ({ id: "build-99" }),
      status: async id => ({ id, status: "running" }),
      cancel: async () => { throw Error("unavailable"); },
      artifacts: async () => [], downloadArtifact: async () => new Uint8Array()
    } } };`,
  });
  const daemon = await start([repo], home, ["--dashboard"]);
  try {
    const client = await daemon.connect();
    const { jobId } = await tool(client, "agenthaul_ios_run", { ref: "main", async: true });
    const db = openLedger(join(home, "usage.jsonl.db"));
    for (let i = 0; i < 50 && !db.get("SELECT 1 FROM machines"); i++) await Bun.sleep(20);
    const cancel = await tool(client, "agenthaul_job", { action: "cancel", id: jobId });
    expect(cancel).toMatchObject({ status: "running", cancellationRequested: true, remote: { id: "build-99" } });
    const result = await tool(client, "agenthaul_job", { action: "wait", id: jobId, waitSeconds: 10 });
    expect(result).toMatchObject({ ok: false, status: "unknown", runner: "test-ci", id: "build-99" });
    expect(db.get("SELECT status FROM runs WHERE id=?", String(jobId))).toMatchObject({ status: "unknown" });
    expect(db.all("SELECT * FROM usage")).toEqual([]);
    expect(db.all("SELECT * FROM active_sessions")).toHaveLength(1);
  } finally {
    await daemon.close();
  }
}, 20000);

test("daemon without dashboard preserves stderr output while keeping admission active", async () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { localProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
    export default { run: { machine: { provider: localProvider(${JSON.stringify(tempDir())}) } } };`,
  });
  const daemon = await start([repo], home);
  try {
    const client = await daemon.connect();
    const res = await tool(client, "agenthaul_run", { command: "echo stderr-passthrough-marker" });
    expect(res).toMatchObject({ ok: true, code: 0 });
    for (let i = 0; i < 40 && !daemon.stderr.some((l) => l.includes("stderr-passthrough-marker")); i++) {
      await Bun.sleep(25);
    }
    expect(daemon.stderr.some((l) => l.includes("stderr-passthrough-marker"))).toBe(true);
  } finally {
    await daemon.close();
  }
}, 15000);

test("reap releases retained phone reservations for both interactive and keepOnFailure phones", async () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { fakePhoneProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
    const fake = fakePhoneProvider({ uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>' });
    const origList = fake.provider.list;
    fake.provider.list = async () => (await origList()).map((m) => ({ ...m, labels: { agenthaul: "phone" } }));
    export default { phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } } };`,
  });
  const daemon = await start([repo], home, ["--max-phones", "1"]);
  try {
    const client = await daemon.connect();
    // 1. Keep a failed verification phone, then verify capacity is full until reaped.
    const failed = await tool(client, "agenthaul_phone_verify", {
      steps: [{ action: "tap", label: "MissingButton", retries: 1, delayMs: 1 }],
      keepOnFailure: true,
    });
    expect(failed.ok).toBe(false);
    expect(failed.kept).toBe(true);
    expect(typeof failed.machineId).toBe("string");
    const blocked1 = await tool(client, "agenthaul_phone_session", { action: "up" });
    expect(blocked1.ok).toBe(false);
    expect(String(blocked1.error)).toContain("Phone limit reached");

    const reaped1 = await tool(client, "agenthaul_reap", { all: true });
    expect(reaped1.deleted).toHaveLength(1);

    // 2. Boot an interactive phone, reap it, then boot another under maxPhones=1.
    const up1 = await tool(client, "agenthaul_phone_session", { action: "up" });
    expect(up1.ok).toBe(true);
    const blocked2 = await tool(client, "agenthaul_phone_session", { action: "up" });
    expect(blocked2.ok).toBe(false);
    const reaped2 = await tool(client, "agenthaul_reap", { all: true });
    expect(reaped2.deleted).toHaveLength(1);

    const up2 = await tool(client, "agenthaul_phone_session", { action: "up" });
    expect(up2.ok).toBe(true);
    expect(await tool(client, "agenthaul_phone_session", { action: "down", id: up2.id })).toMatchObject({ ok: true });
  } finally {
    await daemon.close();
  }
}, 20000);

test("HTTP daemon returns 403 after config modification and closes stale worker on re-trust", async () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `export default { tools: { version: { description: "v", run: () => ({ v: 1 }) } } };`,
  });
  const daemon = await start([repo], home);
  try {
    const client = await daemon.connect();
    expect(await tool(client, "agenthaul_tool_version")).toEqual({ v: 1 });

    // Modify config on disk without re-trusting: HTTP immediately returns 403.
    writeFileSync(
      join(repo, "agenthaul.config.mjs"),
      `export default { tools: { version: { description: "v", run: () => ({ v: 2 }) } } };`,
    );
    const modifiedRes = await fetch(daemon.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    });
    expect(modifiedRes.status).toBe(403);

    // Re-trust without restarting the daemon: stale worker is closed and call fails until restart.
    const env = { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: join(home, "usage.jsonl"), AGENTHAUL_MCP_TOKEN: token };
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: repo, env }).status).toBe(0);
    await expect(client.listTools()).rejects.toThrow(/Config changed\. Re-trust and restart the server\./);
  } finally {
    await daemon.close();
  }
}, 15000);

test("iOS run preserves active usage when status polling fails without falsely closing the workflow", async () => {
  const home = tempDir();
  const budgets = join(home, "budgets.json");
  writeFileSync(budgets, JSON.stringify({ "flaky-ci": { limit: 0.01, unit: "machineMinutes" } }));
  const repo = gitRepo({
    "agenthaul.config.mjs": `export default { ios: { timeoutMinutes: 0.01, runner: {
      name: "flaky-ci",
      trigger: async () => { await new Promise((r) => setTimeout(r, 650)); return { id: "ci-77" }; },
      status: async () => { throw new Error("poll transport failed"); },
      cancel: async () => {},
      artifacts: async () => [],
      downloadArtifact: async () => new Uint8Array(),
    } } };`,
  });
  const daemon = await start([repo], home, ["--budgets", budgets]);
  try {
    const client = await daemon.connect();
    const first = await tool(client, "agenthaul_ios_run", { ref: "main" });
    expect(first).toMatchObject({ ok: false, status: "unknown", runner: "flaky-ci", id: "ci-77" });
    const db = openLedger(join(home, "usage.jsonl.db"));
    expect(db.all("SELECT * FROM usage")).toEqual([]);
    expect(db.all("SELECT * FROM active_sessions")).toHaveLength(1);
    const second = await client.callTool({ name: "agenthaul_ios_run", arguments: { ref: "main" } });
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).toContain("budget exhausted");
  } finally {
    await daemon.close();
  }
}, 15000);

test("cross-project HTTP clients cannot act, maestro, down, verify, or snapshot another project's phone", async () => {
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  const config = `
    import { fakePhoneProvider } from "${helpers}";
    import { writeFileSync } from "node:fs";
    const { provider } = fakePhoneProvider();
    provider.destroy = async id => writeFileSync(id + ".destroyed", "");
    export default { phone: { machine: { provider, from: "snap" } } };`;
  const a = gitRepo({ "agenthaul.config.mjs": config });
  const b = gitRepo({ "agenthaul.config.mjs": config });
  const daemon = await launch(a, b);
  try {
    const owner = await daemon.connect(0);
    const other = await daemon.connect(1);
    const up = await tool(owner, "agenthaul_phone_session", { action: "up" });
    const phoneId = String(up.id);

    const attempts: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "agenthaul_phone_act", arguments: { id: phoneId, steps: [{ action: "ui" }] } },
      { name: "agenthaul_phone_maestro", arguments: { id: phoneId } },
      { name: "agenthaul_phone_session", arguments: { action: "down", id: phoneId } },
      { name: "agenthaul_phone_snapshot", arguments: { action: "create", phoneId, name: "stolen", validate: false } },
      { name: "agenthaul_phone_verify", arguments: { phoneId, steps: [{ action: "ui" }] } },
    ];
    for (const attempt of attempts) {
      const res = await other.callTool(attempt);
      expect(res.isError).toBe(true);
      const block = res.content[0];
      if (block?.type !== "text") throw new Error("Missing tool result");
      const body = JSON.parse(block.text) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("belongs to a different project");
    }

    expect(existsSync(join(a, `${phoneId}.destroyed`))).toBe(false);
    expect(await tool(owner, "agenthaul_phone_session", { action: "list" })).toMatchObject({ ids: [phoneId] });
    expect(await tool(owner, "agenthaul_phone_act", { id: phoneId, steps: [{ action: "ui" }] })).toMatchObject({ ok: true });
    expect(await tool(owner, "agenthaul_phone_session", { action: "down", id: phoneId })).toMatchObject({ ok: true });
    expect(existsSync(join(a, `${phoneId}.destroyed`))).toBe(true);
  } finally {
    await daemon.close();
  }
}, 15000);

test("listen periodic reaper runs when enabled, protects persistent machines, and stops cleanly on close", async () => {
  const home = tempDir();
  const stateFile = join(home, "reap-state.json");
  writeFileSync(stateFile, JSON.stringify({ listCalls: 0, destroyed: [] }));
  const repo = gitRepo({
    "agenthaul.config.mjs": `
    import { readFileSync, writeFileSync } from "node:fs";
    const stateFile = ${JSON.stringify(stateFile)};
    const read = () => JSON.parse(readFileSync(stateFile, "utf8"));
    const write = (s) => writeFileSync(stateFile, JSON.stringify(s));
    const provider = {
      name: "daemonfake",
      maxExecMs: 60000,
      async create() { return "vm-1"; },
      async lookup({ id, name }) { return { id: id ?? name ?? "vm-persist", state: "running" }; },
      async wake() {},
      async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
      async write() {},
      async read() { return new Uint8Array(); },
      async list() {
        const s = read();
        s.listCalls += 1;
        write(s);
        return [
          { id: "vm-exp", state: "running", labels: { agenthaul: "check" }, expiresAt: "2020-01-01T00:00:00.000Z" },
          { id: "vm-persist", state: "running", labels: { agenthaul: "check" }, expiresAt: "2020-01-01T00:00:00.000Z" },
        ];
      },
      async destroy(id) {
        const s = read();
        s.destroyed.push(id);
        write(s);
      },
    };
    export default {
      check: { machine: { provider, persistent: { id: "vm-persist" } }, steps: { ok: "true" } },
    };`,
  });

  const env = {
    ...process.env,
    HOME: home,
    AGENTHAUL_USAGE_LEDGER: join(home, "agenthaul.db"),
    AGENTHAUL_MCP_TOKEN: token,
    AGENTHAUL_REAP_DISCOVER: "0",
  };
  expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: repo, env }).status).toBe(0);
  const httpModule = fileURLToPath(new URL("../src/mcp/http.ts", import.meta.url));
  const script = `
    import { readFileSync } from "node:fs";
    import { listen } from ${JSON.stringify(httpModule)};
    const stateFile = ${JSON.stringify(stateFile)};
    const read = () => JSON.parse(readFileSync(stateFile, "utf8"));

    const disabled = await listen({ port: 0, token: ${JSON.stringify(token)}, projects: [${JSON.stringify(`p=${repo}`)}], maxPhones: 1, reapIntervalMs: 0 });
    await Bun.sleep(40);
    await disabled.close();
    const afterDisabled = read();

    const enabled = await listen({ port: 0, token: ${JSON.stringify(token)}, projects: [${JSON.stringify(`p=${repo}`)}], maxPhones: 1, reapIntervalMs: 50 });
    for (let i = 0; i < 40 && read().destroyed.length === 0; i++) await Bun.sleep(20);
    await enabled.close();
    const afterClose = read();
    await Bun.sleep(80);
    const afterWait = read();
    console.log(JSON.stringify({ afterDisabled, afterClose, afterWait }));
  `;
  const run = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
  expect(run.status).toBe(0);
  const parsed = JSON.parse(run.stdout.trim()) as {
    afterDisabled: { listCalls: number; destroyed: string[] };
    afterClose: { listCalls: number; destroyed: string[] };
    afterWait: { listCalls: number; destroyed: string[] };
  };
  expect(parsed.afterDisabled.listCalls).toBe(0);
  expect(parsed.afterClose.destroyed).toEqual(["vm-exp"]);
  expect(parsed.afterWait.listCalls).toBe(parsed.afterClose.listCalls);
}, 15000);

test("HTTP daemon enforces billingMultiplier on active/thrown github-actions sessions in agenthaul_usage and admission", async () => {
  const home = tempDir();
  const budgets = join(home, "budgets.json");
  // The 0.01m timeout fits exactly once at 10×. Delay dispatch so the active report reaches the limit.
  writeFileSync(budgets, JSON.stringify({ "github-actions": { limit: 0.1, unit: "machineMinutes" } }));
  const repo = gitRepo({
    "agenthaul.config.mjs": `export default { ios: { timeoutMinutes: 0.01, runner: {
      name: "github-actions",
      billingMultiplier: () => 10,
      trigger: async () => { await new Promise((r) => setTimeout(r, 700)); return { id: "gha-77" }; },
      status: async () => { throw new Error("poll transport failed"); },
      cancel: async () => {},
      artifacts: async () => [],
      downloadArtifact: async () => new Uint8Array(),
    } } };`,
  });
  const daemon = await start([repo], home, ["--budgets", budgets]);
  try {
    const client = await daemon.connect();
    const first = await tool(client, "agenthaul_ios_run", { ref: "main" });
    expect(first).toMatchObject({ ok: false, status: "unknown", runner: "github-actions", id: "gha-77" });

    const usage = (await tool(client, "agenthaul_usage", {})) as {
      totalSessions: number;
      totalMachineMinutes: number;
      providers: Array<{ provider: string; status: string; budget?: { used: number; limit: number } }>;
    };
    expect(usage.totalSessions).toBe(1);
    expect(usage.totalMachineMinutes).toBeGreaterThanOrEqual(0.1);
    expect(usage.providers[0]).toMatchObject({
      provider: "github-actions",
      status: "exceeded",
      budget: { limit: 0.1 },
    });

    const second = await client.callTool({ name: "agenthaul_ios_run", arguments: { ref: "main" } });
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).toContain("budget exhausted");
  } finally {
    await daemon.close();
  }
}, 15000);

test("HTTP warn mode still enforces a shared check/run cap across project workers", async () => {
  const home = tempDir();
  const file = join(home, "budgets.json");
  writeFileSync(file, JSON.stringify({ local: { limit: 1, unit: "machineMinutes" } }));
  const config = `
    import { localProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
    const provider = localProvider(${JSON.stringify(home)});
    provider.create = () => new Promise(() => {});
    export default { check: { machine: { provider }, steps: { ok: "true" } } };`;
  const repos = [gitRepo({ "agenthaul.config.mjs": config }), gitRepo({ "agenthaul.config.mjs": config })];
  const daemon = await start(repos, home, ["--budgets", file, "--budget-mode", "warn", "--max-runs", "1"]);
  try {
    const [a, b] = await Promise.all([daemon.connect(), daemon.connect(1)]);
    const { jobId } = await tool(a, "agenthaul_check", { async: true });
    const db = openLedger(join(home, "usage.jsonl.db"));
    expect(db.all("SELECT purpose FROM budget_reservations")).toEqual([{ purpose: "check" }]);
    const denied = await b.callTool({ name: "agenthaul_run", arguments: { command: "true", waitSeconds: 1 } });
    expect(JSON.stringify(denied.content)).toContain("Concurrent check/run limit");
    await tool(a, "agenthaul_job", { action: "cancel", id: jobId });
    expect(db.all("SELECT * FROM budget_reservations")).toEqual([]);
  } finally {
    await daemon.close();
  }
}, 15000);

test("HTTP daemon routes agenthaul_progress_state to the owning worker and isolates cross-project queries", async () => {
  const home = tempDir();
  const config = `
    import { localProvider } from "${new URL("./helpers.ts", import.meta.url).href}";
    const provider = localProvider(${JSON.stringify(home)});
    provider.create = () => new Promise(() => {});
    export default { check: { machine: { provider }, steps: { ok: "true" } } };`;
  const repoA = gitRepo({ "agenthaul.config.mjs": config });
  const repoB = gitRepo({ "agenthaul.config.mjs": config });
  const worktreeA = join(tempDir(), "wt-a");
  expect(spawnSync("git", ["worktree", "add", "-b", "wt-progress-card", worktreeA], { cwd: repoA }).status).toBe(0);
  const daemon = await start([repoA, repoB], home);
  try {
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], {
      cwd: worktreeA,
      env: { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: join(home, "usage.jsonl") },
    }).status).toBe(0);
    const [mainA, wtA, clientB] = await Promise.all([
      daemon.connect(0),
      daemon.connect(0, worktreeA),
      daemon.connect(1),
    ]);

    const started = await tool(wtA, "agenthaul_check", { async: true });
    const jobId = started.jobId as string;
    expect(jobId).toBeTruthy();

    // Another checkout of the same project can query the owning worktree worker's live progress state
    const sameProjectState = await tool(mainA, "agenthaul_progress_state", { jobId });
    expect(sameProjectState.ok).toBe(true);
    expect((sameProjectState.state as { jobId?: string; status?: string })?.jobId).toBe(jobId);
    expect((sameProjectState.state as { status?: string })?.status).toBe("running");

    // A different project must never see project A's progress card state
    const crossProjectState = await tool(clientB, "agenthaul_progress_state", { jobId });
    expect(crossProjectState.ok).toBe(false);
    expect(crossProjectState.state).toBeUndefined();

    await tool(mainA, "agenthaul_job", { action: "cancel", id: jobId });
  } finally {
    await daemon.close();
  }
}, 20000);
