import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { controllerCommand } from "../src/controller.js";
import { command, nextAlarm, retryAlarm, tick, type Power, type State } from "../assets/cloudflare-workspace/src/policy.js";
import { ApiFailure, instabox, type Observation } from "../assets/cloudflare-workspace/src/providers/instabox.js";
import { tempDir } from "./helpers.js";

function fixture() {
  const state: State = { id: "m_test", policy: "standby", recent: [] };
  const vm: Observation = {
    state: "suspended", autoPaused: true, ready: false, hostUnreachable: false, processesPreserved: null,
  };
  const calls: string[] = [];
  const api: Power = {
    observe: async () => ({ ...vm }),
    power: async (action, nonce) => { calls.push(action + " " + nonce); return action === "wake" ? null : "operation"; },
    operation: async id => { calls.push("poll " + id); return "running"; },
    activity: async () => { throw new Error("unexpected lease"); },
  };
  return { api, vm, state, calls };
}

test("scheduled wake survives loss of memory, fires once, and finishes when ready", async () => {
  const { state, api, vm, calls } = fixture();
  command(state, { action: "schedule", at: 100 }, "first", 0);
  expect(command(state, { action: "schedule", at: 200 }, "second", 0)).toContain("pending");
  const restored = structuredClone(state);
  await tick(restored, "on-demand", api, 99);
  expect(calls).toEqual([]);
  await tick(restored, "on-demand", api, 100);
  await tick(restored, "on-demand", api, 100);
  await tick(restored, "on-demand", api, 10_100);
  vm.state = "running";
  vm.ready = true;
  await tick(restored, "on-demand", api, 20_100);
  expect(calls).toEqual(["wake first"]);
  expect(restored.lastResult).toBe("ready");
  expect(nextAlarm(restored)).toBeUndefined();
});

test("cancel and hold invalidate stale alarms and replays, only explicit up clears a hold", async () => {
  const { state, api, calls } = fixture();
  command(state, { action: "schedule", at: 50 }, "timer", 0);
  command(state, { action: "cancel" }, "cancel", 1);
  await tick(state, "on-demand", api, 51);
  command(state, { action: "up" }, "old", 52);
  command(state, { action: "hold" }, "off", 53);
  command(state, { action: "up" }, "old", 54);
  expect(command(state, { action: "schedule", at: 70 }, "later", 55)).toContain("held");
  await tick(state, "always-on", api, 60);
  expect(calls).toEqual([]);
  expect(nextAlarm(state)).toBeUndefined();
  command(state, { action: "up" }, "new", 61);
  await tick(state, "always-on", api, 62);
  expect(calls).toEqual(["resume new"]);
});

test("primary observes, recovers idle pauses, and respects a manual stop", async () => {
  const { state, api, vm, calls } = fixture();
  vm.state = "running";
  vm.ready = true;
  command(state, { action: "up" }, "one", 0);
  await tick(state, "always-on", api, 0);
  expect(nextAlarm(state)).toBe(300_000);
  vm.ready = false;
  vm.state = "stopped";
  vm.autoPaused = false;
  await tick(state, "always-on", api, 300_000);
  vm.state = "suspended";
  await tick(state, "always-on", api, 600_000);
  expect(calls).toEqual([]);
  vm.autoPaused = true;
  await tick(state, "always-on", api, 900_000);
  expect(calls.map(call => call.split(" ")[0])).toEqual(["wake"]);
});

test("explicit up polls an accepted operation and retries respect cooldown and preserve the original nonce", async () => {
  const { state, api, vm, calls } = fixture();
  vm.state = "stopped";
  vm.autoPaused = false;
  const power = api.power;
  api.power = async (action, nonce) => {
    const id = await power(action, nonce);
    if (calls.length === 1) throw new ApiFailure(409, 600_000);
    return id;
  };
  command(state, { action: "up" }, "nonce", 0);
  await tick(state, "on-demand", api, 0);
  expect(nextAlarm(state)).toBe(600_000);
  await tick(state, "on-demand", api, 599_999);
  expect(calls).toHaveLength(1);
  await tick(state, "on-demand", api, 600_000);
  await tick(state, "on-demand", api, 610_000);
  expect(calls).toEqual(["start nonce", "start nonce", "poll operation"]);
});

test("unreachable hosts fail closed with bounded retries", async () => {
  const { state, vm, api, calls } = fixture();
  vm.hostUnreachable = true;
  command(state, { action: "up" }, "nonce", 0);
  for (let i = 0; i < 12; i++) await tick(state, "on-demand", api, nextAlarm(state)!);
  expect(calls).toEqual([]);
  expect(nextAlarm(state)).toBeUndefined();
  expect(state.lastResult).toBe("wake retries exhausted");
});

test("controller scaffold is self-contained and cannot overwrite an existing directory", async () => {
  const dir = join(tempDir(), "controller");
  expect(await controllerCommand(["init", dir])).toEqual({ dir });
  expect(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).toContain("new_sqlite_classes");
  expect(existsSync(join(dir, "src/providers/instabox.ts"))).toBe(true);
  expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".dev.vars");
  await expect(controllerCommand(["init", dir])).rejects.toThrow("EEXIST");
});

test("controller client validates destinations, timestamps and action credentials before sending", async () => {
  const token = randomUUID();
  const env = { AGENTHAUL_CONTROLLER_TOKEN: token, AGENTHAUL_CONTROLLER_URL: "http://example.org" };
  const send = (async (input, init) => {
    expect(String(input)).toBe("https://controller.example/v1/workspaces/build/schedule");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
    expect(init?.body).toBe(JSON.stringify({ at: Date.parse("2030-01-03T00:00:00Z") }));
    return Response.json({ accepted: true });
  }) as typeof fetch;
  await expect(controllerCommand(["up", "build"], env, send)).rejects.toThrow("HTTPS");
  env.AGENTHAUL_CONTROLLER_URL = "https://controller.example";
  await expect(controllerCommand(["status", "../"], env, send)).rejects.toThrow("Usage");
  await expect(controllerCommand(["schedule", "build", "2030-01-03"], env, send)).rejects.toThrow("time zone");
  expect(await controllerCommand(["schedule", "build", "2030-01-03T02:00:00+02:00"], env, send)).toEqual({ accepted: true });
});

test("provider status uses only metadata and does not expose a failed response body", async () => {
  const send = (async (url, init) => {
    expect(String(url)).toBe("https://api.instabox.sh/v1/machines/m_test");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    return new Response("sensitive details", { status: 503, headers: { "Retry-After": "45" } });
  }) as typeof fetch;
  await expect(instabox("m_test", randomUUID(), send).observe()).rejects.toMatchObject({
    message: "Provider HTTP 503", retryAfterMs: 45_000,
  });
});

test("activity release treats HTTP 404 as already released and propagates other errors", async () => {
  const send404 = (async (url, init) => {
    expect(String(url)).toBe("https://api.instabox.sh/v1/machines/m_test/activity-leases/agenthaul-workspace");
    expect(init?.method).toBe("DELETE");
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  await expect(instabox("m_test", randomUUID(), send404).activity(false)).resolves.toBeUndefined();

  const send503 = (async (_url: string | URL | Request) => new Response(null, { status: 503 })) as typeof fetch;
  await expect(instabox("m_test", randomUUID(), send503).activity(false)).rejects.toMatchObject({
    message: "Provider HTTP 503",
  });
});

test("always-on retry exhaustion preserves a longer provider Retry-After cooldown", async () => {
  const { state, api } = fixture();
  api.observe = async () => { throw new ApiFailure(429, 600_000); };
  command(state, { action: "up" }, "nonce", 0);
  state.pending!.attempts = 11;
  await tick(state, "always-on", api, 1_000);
  expect(state.pending?.kind).toBe("recover");
  expect(state.pending?.due).toBe(601_000);
  expect(state.lastResult).toBe("wake retries exhausted");
});

test("retryAlarm delays overdue wakes, preserves later wakes, and respects holds", () => {
  const overdue: State = {
    id: "m_test", policy: "enabled", recent: [],
    pending: { kind: "schedule", nonce: "n1", due: 1_000, attempts: 0 },
  };
  expect(retryAlarm(overdue, 10_000)).toBe(310_000);

  const future: State = {
    id: "m_test", policy: "enabled", recent: [],
    pending: { kind: "schedule", nonce: "n2", due: 900_000, attempts: 0 },
  };
  expect(retryAlarm(future, 10_000)).toBe(900_000);

  const held: State = {
    id: "m_test", policy: "held", recent: [],
    pending: { kind: "schedule", nonce: "n3", due: 1_000, attempts: 0 },
  };
  expect(retryAlarm(held, 10_000)).toBeUndefined();

  const idle: State = { id: "m_test", policy: "enabled", recent: [] };
  expect(retryAlarm(idle, 10_000)).toBeUndefined();
});
