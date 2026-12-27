import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, validateConfig } from "../src/config.js";
import type { MachineState } from "../src/core/provider.js";
import { specsFromConfig } from "../src/core/reaper.js";
import { createMcpServer } from "../src/mcp/server.js";
import { workspace, type WorkspaceConfig } from "../src/presets/workspace.js";
import { connectMcp, localProvider, tempDir } from "./helpers.js";

function fixture(initial: MachineState = "running") {
  const home = tempDir();
  const provider = localProvider(home);
  let state = initial;
  const calls: string[] = [];
  provider.lookup = async () => ({ id: "local", state });
  provider.wake = async id => { calls.push("wake " + id); state = "running"; };
  provider.suspend = async id => { calls.push("suspend " + id); state = "paused"; };
  const config: WorkspaceConfig = {
    machine: { provider, persistent: { name: "dev" } },
    idleCheck: "echo idle",
    idleSeconds: 1,
  };
  return { config, home, calls, provider };
}

test("workspace requires a named or identified persistent machine and validates optional idle settings", () => {
  const { config, provider } = fixture();
  expect(specsFromConfig(validateConfig({ workspace: config }))).toEqual([config.machine]);
  for (const invalid of [{ machine: { provider } }, { idleCheck: "" }, { idleSeconds: -1 }, { timeoutMinutes: 0 }]) {
    expect(() => validateConfig({ workspace: { ...config, ...invalid } })).toThrow();
  }
});

test("status and repeated suspension never wake a machine, and up is idempotent", async () => {
  const { config, calls } = fixture("paused");
  expect((await workspace(config, "status")).state).toBe("paused");
  await workspace(config, "suspend");
  await workspace(config, "watch");
  expect(calls).toEqual([]);
  await workspace(config, "up");
  await workspace(config, "up");
  expect((await workspace(config, "suspend")).state).toBe("paused");
  expect(calls).toEqual(["wake local", "suspend local"]);
});

test("busy, failed, malformed, cancelled and unsupported checks fail closed", async () => {
  const { config, provider, calls } = fixture();
  for (const idleCheck of ["echo busy", "echo idle; exit 1", "false | echo idle", "echo unknown", "true"]) {
    await expect(workspace({ ...config, idleCheck }, "suspend")).rejects.toThrow(/Refusing/);
  }
  const controller = new AbortController();
  await expect(workspace(config, "watch", controller.signal, () => controller.abort())).rejects.toThrow();
  await expect(workspace({ ...config, timeoutMinutes: 0.0005 }, "watch")).rejects.toThrow(/timed out/);
  delete provider.suspend;
  await expect(workspace(config, "suspend")).rejects.toThrow(/does not support/);
  expect(calls).toEqual([]);
});

test("a lease or queued run prevents suspension even when the idle check would pass", async () => {
  const { home, config, calls } = fixture();
  const dir = join(home, ".agenthaul/lease/machine");
  mkdirSync(join(dir, "queue"), { recursive: true });
  writeFileSync(join(dir, "lease"), "9999999999 holder\n");
  await expect(workspace(config, "suspend")).rejects.toThrow(/busy/);
  writeFileSync(join(dir, "lease"), "1 expired\n");
  writeFileSync(join(dir, "queue", "ticket"), "");
  await expect(workspace(config, "suspend")).rejects.toThrow(/busy/);
  expect(calls).toEqual([]);
});

test("watch restarts its idle window after new work and rechecks before suspension", async () => {
  const { config, provider, calls } = fixture();
  const samples = ["idle", "busy", "idle", "idle"];
  provider.exec = async () => ({ stdout: samples.shift() ?? "invalid", stderr: "", code: 0, timedOut: false });
  await workspace({ ...config, idleSeconds: 0.01 }, "watch");
  expect(samples).toEqual([]);
  expect(calls).toEqual(["suspend local"]);
});

test("without a probe only explicit suspension is allowed and the queue still protects active work", async () => {
  const { config, home, calls } = fixture();
  const manual = { machine: config.machine };
  validateConfig({ workspace: manual });
  await expect(workspace(manual, "watch")).rejects.toThrow(/requires workspace.idleCheck/);
  const dir = join(home, ".agenthaul/lease/machine");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "lease"), "9999999999 holder\n");
  await expect(workspace(manual, "suspend")).rejects.toThrow(/busy/);
  expect(calls).toEqual([]);
  writeFileSync(join(dir, "lease"), "1 expired\n");
  expect((await workspace(manual, "suspend")).state).toBe("paused");
  expect(calls).toEqual(["suspend local"]);
});

test("MCP omits watch when the caller owns the idle decision", async () => {
  const { config, home, calls } = fixture();
  const client = await connectMcp(createMcpServer({ workspace: { machine: config.machine } }, makeCtx(home)));
  try {
    const tool = (await client.listTools()).tools.find(t => t.name === "agenthaul_workspace");
    expect(tool?.inputSchema.properties?.action).toMatchObject({ enum: ["status", "up", "suspend"] });
    const result = await client.callTool({ name: "agenthaul_workspace", arguments: { action: "suspend" } });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual(["suspend local"]);
  } finally {
    await client.close();
  }
});

test("workspace-only MCP config supports asynchronous watch and job collection", async () => {
  const { config, home, calls } = fixture();
  const client = await connectMcp(createMcpServer({ workspace: config }, makeCtx(home)));
  try {
    const started = await client.callTool({ name: "agenthaul_workspace", arguments: { action: "watch", async: true } });
    const first = started.content[0];
    if (first?.type !== "text") throw new Error("Missing job response");
    const id = JSON.parse(first.text).jobId;
    expect(id).toBeString();
    const result = await client.callTool({ name: "agenthaul_job", arguments: { action: "wait", id, waitSeconds: 5 } });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual(["suspend local"]);
  } finally {
    await client.close();
  }
});
