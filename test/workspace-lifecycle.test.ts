import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, validateConfig } from "../src/config.js";
import type { MachineState } from "../src/core/provider.js";
import { specsFromConfig } from "../src/core/reaper.js";
import { createMcpServer } from "../src/mcp/server.js";
import { t3IdleCheck } from "../src/presets/t3.js";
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

test("workspace requires a named or identified persistent machine and an idle check", () => {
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

test("T3 guard checks all projects, handles odd paths, waits on background tasks and rejects malformed output", async () => {
  const { home, config, calls } = fixture();
  expect(() => t3IdleCheck([])).toThrow();
  const done = { status: "completed", pendingBackgroundTasks: [], waitingForInput: false, blockedOnThreadWait: false };
  writeFileSync(join(home, "t3"), `#!/bin/bash
if [[ "$4" == /one ]]; then echo '[]'; else cat "$4"; fi\n`, { mode: 0o755 });
  const path = join(home, "project ' with spaces");
  writeFileSync(join(home, "env"), 'export PATH="$HOME:$PATH"\n');
  config.idleCheck = `BASH_ENV="$HOME/env" ${t3IdleCheck(["/one", path])}`;
  for (const changes of [{ status: "running" }, { status: "unknown" }, { pendingBackgroundTasks: [{}] }, { waitingForInput: true }, { blockedOnThreadWait: true }]) {
    writeFileSync(path, JSON.stringify([{ ...done, ...changes }]));
    await expect(workspace(config, "suspend")).rejects.toThrow(/busy/);
  }
  writeFileSync(path, "not json");
  await expect(workspace(config, "suspend")).rejects.toThrow(/failed/);
  writeFileSync(path, JSON.stringify([done]));
  await workspace(config, "suspend");
  expect(calls).toEqual(["suspend local"]);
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
