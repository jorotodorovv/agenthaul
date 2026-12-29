import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instabox, SseParser, stateOf as instaboxState } from "../src/providers/instabox.js";
import { freestyle, stateOf as freestyleState, type FreestyleClient, type FreestyleVm, type FreestyleVmData } from "../src/providers/freestyle.js";
import { parseClaimMeta, ssh } from "../src/providers/ssh.js";
import { CREATE_ID_LABEL, createIdSuffix } from "../src/core/machine.js";
import { isNotFound, ProviderError } from "../src/core/provider.js";
import { tempDir } from "./helpers.js";

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Headers;
  body?: unknown;
}

/** A fake Instabox API: routes "METHOD /path" to handlers and records every call. */
function fakeInstabox(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    const call: Call = { method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (!route) return new Response(JSON.stringify({ error: { code: "not_found", message: "no route" } }), { status: 404 });
    return route(call);
  }) as typeof fetch;
  return { calls, provider: instabox({ apiKey: "test-key", baseUrl: "https://api.test", fetch: fetchImpl }) };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** An SSE body delivered in awkward chunks (split mid-frame and mid-character). */
function sse(frames: [string, unknown][], chunk = 7): Response {
  const text = frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(bytes.slice(i, i + chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("instabox provider", () => {
  test("suspend waits for the operation and uses an idempotency key", async () => {
    const { provider, calls } = fakeInstabox({
      "POST /v1/machines/m1/suspend": () => json({ id: "op1", machineId: "m1", state: "pending" }),
      "GET /v1/operations/op1": () => json({ id: "op1", machineId: "m1", state: "succeeded" }),
    });
    await provider.suspend!("m1");
    expect(calls[0]!.headers.get("Idempotency-Key")).toBeTruthy();
    expect(calls).toHaveLength(2);
  });

  test("exec streams SSE into stdout, stderr and the exit code", async () => {
    const { provider, calls } = fakeInstabox({
      "POST /v1/machines/m1/exec": () =>
        sse([
          ["stdout", { data: "héllo " }],
          ["stdout", { data: "world\n" }],
          ["stderr", { data: "warn\n" }],
          ["exit", { exitCode: 3, timedOut: false }],
        ]),
    });
    const r = await provider.exec("m1", "echo hi", { timeoutMs: 30_000 });
    expect(r).toEqual({ code: 3, stdout: "héllo world\n", stderr: "warn\n", timedOut: false });
    expect(calls[0]!.body).toEqual({ argv: ["bash", "-c", "echo hi"], timeoutSeconds: 31 });
    expect(calls[0]!.headers.get("X-API-Key")).toBe("test-key");
    expect(calls[0]!.headers.get("Accept")).toBe("text/event-stream");
  });

  test("exec reports the server's timeout and its error events", async () => {
    const timed = fakeInstabox({ "POST /v1/machines/m1/exec": () => sse([["exit", { exitCode: 137, timedOut: true }]]) });
    expect(await timed.provider.exec("m1", "sleep 9", { timeoutMs: 1_000 })).toMatchObject({ code: null, timedOut: true });
    const broken = fakeInstabox({ "POST /v1/machines/m1/exec": () => sse([["error", { error: { code: "machine_not_running" } }]]) });
    await expect(broken.provider.exec("m1", "true", { timeoutMs: 1_000 })).rejects.toThrow(/machine_not_running/);
    const cut = fakeInstabox({ "POST /v1/machines/m1/exec": () => sse([["stdout", { data: "x" }]]) });
    await expect(cut.provider.exec("m1", "true", { timeoutMs: 1_000 })).rejects.toThrow(/without an exit code/);
  });

  test("lookup by name pages through the machine list", async () => {
    const { provider, calls } = fakeInstabox({
      "GET /v1/machines": (call) =>
        call.query.cursor
          ? json({ machines: [{ id: "m2", name: "box", state: "suspended" }], nextCursor: null })
          : json({ machines: [{ id: "m1", name: "other", state: "running" }], nextCursor: "c2" }),
    });
    expect(await provider.lookup({ name: "box" })).toEqual({ id: "m2", state: "paused" });
    expect(calls.map((c) => c.query.cursor)).toEqual([undefined, "c2"]);
    expect(isNotFound(await provider.lookup({ name: "nope" }).catch((e: unknown) => e))).toBe(true);
  });

  test("create settles its operation and sends lifetime, labels and an idempotency key", async () => {
    let polls = 0;
    const { provider, calls } = fakeInstabox({
      "POST /v1/machines": () => json({ id: "op1", machineId: "m9", state: "pending" }),
      "GET /v1/operations/op1": () => json({ id: "op1", machineId: "m9", state: ++polls < 2 ? "running" : "succeeded" }),
    });
    expect(await provider.create({ from: "sn_abc", lifetimeMinutes: 30, labels: { agenthaul: "run" } })).toBe("m9");
    const body = calls[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ snapshotId: "sn_abc", deleteAfterSeconds: 1800, metadata: { agenthaul: "run" } });
    expect(calls[0]!.headers.get("Idempotency-Key")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/operations/op1").every((c) => c.query.wait === "25s")).toBe(true);
  });

  test("a failed create deletes the half-made machine", async () => {
    const { provider, calls } = fakeInstabox({
      "POST /v1/machines": () => json({ id: "op1", machineId: "m9", state: "failed", error: { code: "no_capacity" } }),
      "DELETE /v1/machines/m9": () => json({ id: "op2", machineId: "m9", state: "succeeded" }),
    });
    await expect(provider.create({ labels: {} })).rejects.toThrow(/no_capacity/);
    const del = calls.find((c) => c.method === "DELETE")!;
    expect(del.headers.get("X-Confirm-Delete")).toBe("m9");
  });

  test("wake resumes a suspended machine and starts a stopped one", async () => {
    for (const [state, action] of [["suspended", "resume"], ["stopped", "start"]] as const) {
      const { provider, calls } = fakeInstabox({
        "GET /v1/machines/m1": () => json({ id: "m1", name: "box", state }),
        [`POST /v1/machines/m1/${action}`]: () => json({ id: "op", machineId: "m1", state: "succeeded" }),
      });
      await provider.wake("m1");
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/machines/m1", `POST /v1/machines/m1/${action}`]);
    }
  });

  test("wake accepts a null operation error from Instabox", async () => {
    const { provider } = fakeInstabox({
      "GET /v1/machines/m1": () => json({ id: "m1", name: "box", state: "suspended" }),
      "POST /v1/machines/m1/resume": () => json({ id: "op", machineId: "m1", state: "succeeded", error: null }),
    });
    await provider.wake("m1");
  });

  test("files, missing files and retried rate limits", async () => {
    let limited = true;
    const { provider, calls } = fakeInstabox({
      "PUT /v1/machines/m1/files": () => {
        if (limited) {
          limited = false;
          return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
        }
        return json({});
      },
      "GET /v1/machines/m1/files/content": (call) =>
        call.query.path === "/a.bin" ? new Response(new Uint8Array([1, 2, 255])) : json({ error: { code: "not_found" } }, 404),
    });
    await provider.write("m1", "/x/y.bin", new Uint8Array([9]));
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts.length).toBe(2);
    expect(puts[1]!.query).toEqual({ path: "/x/y.bin", parents: "true" });
    expect([...(await provider.read("m1", "/a.bin"))]).toEqual([1, 2, 255]);
    expect(isNotFound(await provider.read("m1", "/b.bin").catch((e: unknown) => e))).toBe(true);
  });

  test("destroy of a missing machine is fine; a missing key is a clear error", async () => {
    const { provider } = fakeInstabox({});
    await provider.destroy("gone");
    const keyless = instabox({ apiKey: " ", baseUrl: "https://api.test" });
    const saved = process.env.INSTABOX_API_KEY;
    delete process.env.INSTABOX_API_KEY;
    try {
      await expect(keyless.lookup({ id: "m1" })).rejects.toThrow(/INSTABOX_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.INSTABOX_API_KEY = saved;
    }
  });

  test("states and SSE framing", () => {
    expect(["running", "suspending", "resuming", "stopped"].map(instaboxState)).toEqual(["running", "paused", "starting", "stopped"]);
    const events: string[] = [];
    const p = new SseParser((e, d) => events.push(`${e}=${d}`));
    p.push("event: a\r\ndata: 1\r\n\r\n: comment\n\nevent: b\ndata: x\ndata: y\n");
    p.push("\n");
    expect(events).toEqual(["a=1", "b=x\ny"]);
  });

  test("list paginates machines, skips deleting ones, and preserves metadata and timestamps", async () => {
    const { provider, calls } = fakeInstabox({
      "GET /v1/machines": (call) =>
        call.query.cursor
          ? json({
              machines: [
                {
                  id: "m2",
                  name: "agenthaul-2",
                  state: "suspended",
                  metadata: { agenthaul: "run" },
                  createdAt: "2026-12-07T10:00:00.000Z",
                  deleteAt: "2026-12-07T11:00:00.000Z",
                },
                { id: "m3", name: "going", state: "deleting", metadata: { agenthaul: "run" } },
              ],
              nextCursor: null,
            })
          : json({
              machines: [{ id: "m1", name: "ci-box", state: "running", createdAt: "2026-12-01T00:00:00.000Z", deleteAt: null }],
              nextCursor: "c2",
            }),
    });
    const listed = await provider.list!();
    expect(calls.map((c) => c.query.cursor)).toEqual([undefined, "c2"]);
    expect(listed).toEqual([
      { id: "m1", name: "ci-box", state: "running", labels: {}, createdAt: "2026-12-01T00:00:00.000Z" },
      {
        id: "m2",
        name: "agenthaul-2",
        state: "paused",
        labels: { agenthaul: "run" },
        createdAt: "2026-12-07T10:00:00.000Z",
        expiresAt: "2026-12-07T11:00:00.000Z",
      },
    ]);
  });
});

/** A fake Freestyle SDK client recording what the provider asks of it. */
function fakeFreestyle(
  overrides: Partial<FreestyleVm> = {},
  listImpl?: (options?: { limit?: number; offset?: number }) => Promise<{ vms: FreestyleVmData[]; totalCount?: number }>,
) {
  const log: unknown[][] = [];
  const files = new Map<string, Uint8Array>();
  const notFound = () => Object.assign(new Error("not found"), { status: 404 });
  const vm = (id: string): FreestyleVm => ({
    async exec(o) {
      log.push(["exec", id, o]);
      return { stdout: "out", stderr: "", statusCode: 0 };
    },
    async start() {
      log.push(["start", id]);
    },
    async delete() {
      log.push(["delete", id]);
      if (id === "gone") throw notFound();
    },
    async snapshot(o) {
      log.push(["snapshot", id, o]);
      if (o.slug === "taken" && !log.some((l) => l[0] === "update")) throw Object.assign(new Error("slug in use"), { status: 409 });
      return { snapshotId: "sh-staged-1" };
    },
    fs: {
      async writeFile(path, data) {
        files.set(path, data);
      },
      async readFile(path) {
        const f = files.get(path);
        if (!f) throw notFound();
        return f;
      },
    },
    ...overrides,
  });
  const client: FreestyleClient = {
    vms: {
      async create(o) {
        log.push(["create", o]);
        return { vmId: "vm1" };
      },
      async get(idOrSlug) {
        if (idOrSlug === "missing") throw notFound();
        return { id: "vm1", state: "paused" };
      },
      async list(o) {
        log.push(["list", o]);
        return listImpl ? listImpl(o) : { vms: [], totalCount: 0 };
      },
      ref: vm,
      snapshots: {
        async get(slug) {
          if (slug === "none") throw notFound();
          return { id: "sh-1", displayName: "Expo SDK 58" };
        },
        async update(id, o) {
          log.push(["update", id, o]);
        },
        async delete(id) {
          log.push(["deleteSnapshot", id]);
        },
      },
    },
  };
  return { log, files, provider: freestyle({ client, retryDelayMs: 0 }) };
}

describe("freestyle provider", () => {
  test("create asks for a hard lifetime, open egress, no idle pause and short labels", async () => {
    const { provider, log } = fakeFreestyle();
    expect(await provider.create({ from: "zest-android", lifetimeMinutes: 60, labels: { agenthaul: "phone", long: "x".repeat(80) } })).toBe("vm1");
    expect(log[0]).toEqual([
      "create",
      {
        snapshotId: "zest-android",
        ttlSeconds: 3600,
        idleTimeoutSeconds: -1,
        metadata: { agenthaul: "phone", long: "x".repeat(63) },
        firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] },
      },
    ]);
  });

  test("exec runs bash as root and maps a null status to a timeout", async () => {
    const { provider, log } = fakeFreestyle();
    expect(await provider.exec("vm1", "echo $((1+1))", { timeoutMs: 5_000 })).toEqual({ code: 0, stdout: "out", stderr: "", timedOut: false });
    expect(log[0]).toEqual(["exec", "vm1", { command: "bash -c 'echo $((1+1))'", linuxUser: "root", timeoutMs: 5_000 }]);
    const slow = fakeFreestyle({ exec: async () => ({ stdout: "partial", statusCode: null }) });
    expect(await slow.provider.exec("vm1", "sleep 9", { timeoutMs: 1_000 })).toEqual({ code: null, stdout: "partial", stderr: "", timedOut: true });
  });

  test("lookup, wake, files and destroy map Freestyle's 404 to not_found", async () => {
    const { provider, log } = fakeFreestyle();
    expect(await provider.lookup({ name: "zest" })).toEqual({ id: "vm1", state: "paused" });
    expect(isNotFound(await provider.lookup({ name: "missing" }).catch((e: unknown) => e))).toBe(true);
    await provider.wake("vm1");
    expect(log).toContainEqual(["start", "vm1"]);
    await provider.write("vm1", "/tmp/a", new Uint8Array([1]));
    expect([...(await provider.read("vm1", "/tmp/a"))]).toEqual([1]);
    expect(isNotFound(await provider.read("vm1", "/tmp/b").catch((e: unknown) => e))).toBe(true);
    await provider.destroy("gone");
  });

  test("a failed write creates the parent directory and retries once", async () => {
    let first = true;
    const { provider, log, files } = fakeFreestyle({
      fs: {
        async writeFile(path, data) {
          if (first) {
            first = false;
            throw Object.assign(new Error("no such directory"), { status: 400 });
          }
          files.set(path, data);
        },
        async readFile() {
          return new Uint8Array();
        },
      },
    });
    await provider.write("vm1", "/new/dir/f", new Uint8Array([7]));
    expect(log).toContainEqual(["exec", "vm1", { command: "bash -c 'mkdir -p -- /new/dir'", linuxUser: "root", timeoutMs: 30_000 }]);
    expect(files.has("/new/dir/f")).toBe(true);
  });

  test("images: lookup by slug, save frees a taken slug first, remove", async () => {
    const { provider, log } = fakeFreestyle();
    expect(await provider.images.get("zest")).toEqual({ id: "sh-1", label: "Expo SDK 58" });
    expect(await provider.images.get("none")).toBeUndefined();
    await provider.images.save("vm1", "taken", "new label", { id: "sh-old" });
    expect(log.filter((l) => l[0] !== "exec")).toEqual([
      ["snapshot", "vm1", { slug: "taken", displayName: "new label" }],
      ["update", "sh-old", { slug: "" }],
      ["snapshot", "vm1", { slug: "taken", displayName: "new label" }],
    ]);
    // Without an image to take the slug from, a taken slug is an error.
    await expect(fakeFreestyle().provider.images.save("vm1", "taken", "x")).rejects.toBeInstanceOf(ProviderError);
    await provider.images.remove("sh-old");
    expect(log.at(-1)).toEqual(["deleteSnapshot", "sh-old"]);
  });

  test("images: stage captures without slug, promote claims slug and rolls back old slug on failure", async () => {
    const { provider, log } = fakeFreestyle();
    const staged = await provider.images.stage!("vm1", "Expo SDK 58");
    expect(staged).toEqual({ id: "sh-staged-1", label: "Expo SDK 58" });
    expect(log.at(-1)).toEqual(["snapshot", "vm1", { displayName: "Expo SDK 58 (staging)" }]);

    await provider.images.promote!("sh-staged-1", "my-android", "Expo SDK 58", { id: "sh-old" });
    expect(log.at(-1)).toEqual(["update", "sh-staged-1", { slug: "my-android", displayName: "Expo SDK 58" }]);

    // If promote fails after freeing replacing.id's slug, restore replacing.id's slug so known-good is preserved.
    const events: unknown[][] = [];
    let stageUpdateCalls = 0;
    const rollbackProvider = freestyle({
      retryDelayMs: 0,
      client: {
        vms: {
          create: async () => ({ vmId: "vm1" }),
          get: async () => ({ id: "vm1", state: "running" }),
          list: async () => ({ vms: [], totalCount: 0 }),
          ref: () => ({
            exec: async () => ({ stdout: "", stderr: "", statusCode: 0 }),
            start: async () => {},
            delete: async () => {},
            snapshot: async () => ({ snapshotId: "sh-new" }),
            fs: { writeFile: async () => {}, readFile: async () => new Uint8Array() },
          }),
          snapshots: {
            get: async () => ({ id: "sh-old", displayName: "old" }),
            update: async (id, opts) => {
              events.push(["update", id, opts]);
              if (id === "sh-new") {
                stageUpdateCalls += 1;
                throw Object.assign(new Error(stageUpdateCalls === 1 ? "slug in use" : "promote boom"), { status: 409 });
              }
            },
            delete: async () => {},
          },
        },
      },
    });
    await expect(rollbackProvider.images.promote!("sh-new", "live-slug", "new label", { id: "sh-old" })).rejects.toThrow(/promote boom/);
    expect(events).toEqual([
      ["update", "sh-new", { slug: "live-slug", displayName: "new label" }],
      ["update", "sh-old", { slug: "" }],
      ["update", "sh-new", { slug: "live-slug", displayName: "new label" }],
      ["update", "sh-old", { slug: "live-slug" }],
    ]);

    // If rollback restoration ALSO fails, propagate the rollback failure clearly naming the retained old snapshot ID.
    let failedRollbackStageCalls = 0;
    const brokenRollbackProvider = freestyle({
      retryDelayMs: 0,
      client: {
        vms: {
          create: async () => ({ vmId: "vm1" }),
          get: async () => ({ id: "vm1", state: "running" }),
          list: async () => ({ vms: [], totalCount: 0 }),
          ref: () => ({
            exec: async () => ({ stdout: "", stderr: "", statusCode: 0 }),
            start: async () => {},
            delete: async () => {},
            snapshot: async () => ({ snapshotId: "sh-new" }),
            fs: { writeFile: async () => {}, readFile: async () => new Uint8Array() },
          }),
          snapshots: {
            get: async () => ({ id: "sh-old", displayName: "old" }),
            update: async (id, opts) => {
              if (id === "sh-new") {
                failedRollbackStageCalls += 1;
                throw Object.assign(new Error(failedRollbackStageCalls === 1 ? "slug in use" : "promote boom"), { status: 409 });
              }
              if (id === "sh-old" && opts.slug === "live-slug") {
                throw Object.assign(new Error("restore boom"), { status: 500 });
              }
            },
            delete: async () => {},
          },
        },
      },
    });
    await expect(brokenRollbackProvider.images.promote!("sh-new", "live-slug", "new label", { id: "sh-old" })).rejects.toThrow(
      /restoring previous snapshot sh-old to slug "live-slug" also failed.*restore boom/,
    );
  });

  test("states", () => {
    expect(["running", "pausing", "starting", "stopped"].map(freestyleState)).toEqual(["running", "paused", "starting", "stopped"]);
  });

  test("list paginates VMs and computes expiresAt from createdAt + ttlSeconds", async () => {
    const page1: FreestyleVmData[] = Array.from({ length: 100 }, (_, i): FreestyleVmData => ({
      id: `vm-${i}`,
      state: "running",
      slug: i === 0 ? "my-slug" : null,
      metadata: i === 0 ? { agenthaul: "phone" } : {},
      createdAt: "2026-12-07T10:00:00.000Z",
      ttlSeconds: i === 0 ? 3600 : null,
    }));
    const page2: FreestyleVmData[] = [
      {
        id: "vm-100",
        state: "pausing",
        metadata: { agenthaul: "check" },
        createdAt: "2026-12-07T09:00:00.000Z",
        ttlSeconds: 1800,
      },
    ];
    const { provider, log } = fakeFreestyle({}, async (o) => ({
      vms: (o?.offset ?? 0) === 0 ? page1 : page2,
      totalCount: 101,
    }));
    const listed = await provider.list!();
    expect(log).toEqual([
      ["list", { limit: 100, offset: 0 }],
      ["list", { limit: 100, offset: 100 }],
    ]);
    expect(listed.length).toBe(101);
    expect(listed[0]).toEqual({
      id: "vm-0",
      name: "my-slug",
      state: "running",
      labels: { agenthaul: "phone" },
      createdAt: "2026-12-07T10:00:00.000Z",
      expiresAt: "2026-12-07T11:00:00.000Z",
    });
    expect(listed[1]).toEqual({
      id: "vm-1",
      state: "running",
      labels: {},
      createdAt: "2026-12-07T10:00:00.000Z",
    });
    expect(listed[100]).toEqual({
      id: "vm-100",
      state: "paused",
      labels: { agenthaul: "check" },
      createdAt: "2026-12-07T09:00:00.000Z",
      expiresAt: "2026-12-07T09:30:00.000Z",
    });
  });

  test("retries transient 500/503/timeout/transport errors on destroy, lookup, list, read, and exec", async () => {
    let deleteAttempts = 0;
    let lookupAttempts = 0;
    let listAttempts = 0;
    let readAttempts = 0;
    let execAttempts = 0;
    let createAttempts = 0;
    const httpErr = (msg: string, status: number) => Object.assign(new Error(msg), { status });

    const client: FreestyleClient = {
      vms: {
        async create() {
          createAttempts += 1;
          if (createAttempts === 1) throw httpErr("rate limited", 429);
          return { vmId: "vm-retry" };
        },
        async get() {
          lookupAttempts += 1;
          if (lookupAttempts < 3) throw Object.assign(new Error("Request timed out"), { name: "TimeoutError" });
          return { id: "vm-retry", state: "running" };
        },
        async list() {
          listAttempts += 1;
          if (listAttempts === 1) throw httpErr("Bad gateway", 502);
          return { vms: [{ id: "vm-retry", state: "running" }], totalCount: 1 };
        },
        ref: () => ({
          async exec() {
            execAttempts += 1;
            if (execAttempts === 1) throw httpErr("Service unavailable", 503);
            if (execAttempts === 2) throw Object.assign(new TypeError("fetch failed (ECONNRESET)"), { name: "FreestyleTransportError" });
            return { stdout: "ok", stderr: "", statusCode: 0 };
          },
          async start() {},
          async delete() {
            deleteAttempts += 1;
            if (deleteAttempts < 3) throw httpErr("Internal server error", 500);
            // Third attempt returns 404 (earlier attempt actually deleted it): destroy treats as success.
            throw httpErr("not found", 404);
          },
          async snapshot() {},
          fs: {
            async writeFile() {},
            async readFile() {
              readAttempts += 1;
              if (readAttempts === 1) throw httpErr("Gateway timeout", 504);
              return new Uint8Array([42]);
            },
          },
        }),
        snapshots: {
          async get() {
            return { id: "s1", displayName: "d" };
          },
          async update() {},
          async delete() {},
        },
      },
    };

    const provider = freestyle({ client, retryDelayMs: 0 });
    expect(await provider.create({ labels: {} })).toBe("vm-retry");
    expect(createAttempts).toBe(2);

    expect(await provider.lookup({ id: "vm-retry" })).toEqual({ id: "vm-retry", state: "running" });
    expect(lookupAttempts).toBe(3);

    expect((await provider.list!()).map((m) => m.id)).toEqual(["vm-retry"]);
    expect(listAttempts).toBe(2);

    expect([...(await provider.read("vm-retry", "/tmp/x"))]).toEqual([42]);
    expect(readAttempts).toBe(2);

    expect(await provider.exec("vm-retry", "echo ok", { timeoutMs: 5_000 })).toEqual({
      code: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
    });
    expect(execAttempts).toBe(3);

    await provider.destroy("vm-retry");
    expect(deleteAttempts).toBe(3);
  });

  test("bounds retries on persistent 500 and does not retry non-idempotent create 500 or exec timeout", async () => {
    let deleteAttempts = 0;
    let createAttempts = 0;
    let execAttempts = 0;
    const httpErr = (msg: string, status: number) => Object.assign(new Error(msg), { status });

    const client: FreestyleClient = {
      vms: {
        async create() {
          createAttempts += 1;
          throw httpErr("Internal server error", 500);
        },
        async get() {
          return { id: "vm1", state: "running" };
        },
        async list() {
          return { vms: [], totalCount: 0 };
        },
        ref: () => ({
          async exec() {
            execAttempts += 1;
            throw Object.assign(new Error("command timed out"), { name: "TimeoutError" });
          },
          async start() {},
          async delete() {
            deleteAttempts += 1;
            throw httpErr("Internal server error", 500);
          },
          async snapshot() {},
          fs: {
            async writeFile() {},
            async readFile() {
              return new Uint8Array();
            },
          },
        }),
        snapshots: {
          async get() {
            return { id: "s1", displayName: "d" };
          },
          async update() {},
          async delete() {},
        },
      },
    };

    const provider = freestyle({ client, retryDelayMs: 0 });
    const delErr = await provider.destroy("vm1").catch((e: unknown) => e);
    expect(delErr).toBeInstanceOf(ProviderError);
    expect((delErr as ProviderError).code).toBe("unavailable");
    expect(deleteAttempts).toBe(5); // 1 initial + 4 retries

    const createErr = await provider.create({ labels: {} }).catch((e: unknown) => e);
    expect(createErr).toBeInstanceOf(ProviderError);
    expect(createAttempts).toBe(1); // never retries 500 on create

    const execErr = await provider.exec("vm1", "sleep 9", { timeoutMs: 1_000 }).catch((e: unknown) => e);
    expect(execErr).toBeInstanceOf(ProviderError);
    expect((execErr as ProviderError).code).toBe("timeout");
    expect(execAttempts).toBe(1); // never retries TimeoutError on exec
  });

  test("create preserves CREATE_ID_LABEL and adopts existing VM on ambiguous timeout/5xx failures", async () => {
    const createId = "create-uuid-fs-1234";
    const makeClient = (opts: {
      createError: Error;
      vms?: FreestyleVmData[];
    }) => {
      const seen: unknown[][] = [];
      let createCalls = 0;
      let listCalls = 0;
      const client: FreestyleClient = {
        vms: {
          async create(o) {
            createCalls += 1;
            seen.push(["create", o]);
            throw opts.createError;
          },
          async get() {
            return { id: "vm-adopted", state: "running" };
          },
          async list() {
            listCalls += 1;
            return { vms: opts.vms ?? [], totalCount: opts.vms?.length ?? 0 };
          },
          ref: () => ({
            async exec() {
              return { stdout: "", stderr: "", statusCode: 0 };
            },
            async start() {},
            async delete() {},
            async snapshot() {},
            fs: { writeFile: async () => {}, readFile: async () => new Uint8Array() },
          }),
          snapshots: {
            async get() {
              return { id: "s1", displayName: "d" };
            },
            async update() {},
            async delete() {},
          },
        },
      };
      return { provider: freestyle({ client, retryDelayMs: 0 }), seen, getCounts: () => ({ createCalls, listCalls }) };
    };

    // TimeoutError where server created the VM -> adopts it without creating a duplicate.
    const onTimeout = makeClient({
      createError: Object.assign(new Error("request timed out"), { name: "TimeoutError" }),
      vms: [
        { id: "vm-other", state: "running", metadata: { [CREATE_ID_LABEL]: "other-id" } },
        { id: "vm-adopted", state: "running", metadata: { [CREATE_ID_LABEL]: createId } },
      ],
    });
    expect(await onTimeout.provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId })).toBe("vm-adopted");
    expect(onTimeout.getCounts()).toEqual({ createCalls: 1, listCalls: 1 });
    expect((onTimeout.seen[0]![1] as { metadata: Record<string, string> }).metadata[CREATE_ID_LABEL]).toBe(createId);

    // HTTP 500 where server created the VM -> adopts it via CREATE_ID_LABEL even when passed in labels.
    const on500 = makeClient({
      createError: Object.assign(new Error("Internal server error"), { status: 500 }),
      vms: [{ id: "vm-500", state: "running", metadata: { [CREATE_ID_LABEL]: createId } }],
    });
    expect(await on500.provider.create({ labels: { agenthaul: "check", [CREATE_ID_LABEL]: createId } })).toBe("vm-500");
    expect(on500.getCounts()).toEqual({ createCalls: 1, listCalls: 1 });

    // TimeoutError where VM is NOT in list() -> rethrows original timeout error.
    const notFound = makeClient({
      createError: Object.assign(new Error("request timed out"), { name: "TimeoutError" }),
      vms: [],
    });
    const missingErr = await notFound.provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId }).catch((e: unknown) => e);
    expect(missingErr).toBeInstanceOf(ProviderError);
    expect((missingErr as ProviderError).code).toBe("timeout");
    expect(notFound.getCounts()).toEqual({ createCalls: 1, listCalls: 1 });

    // Definitive HTTP 400 invalid error -> never calls list().
    const invalid = makeClient({
      createError: Object.assign(new Error("bad request"), { status: 400 }),
      vms: [{ id: "vm-should-not-adopt", state: "running", metadata: { [CREATE_ID_LABEL]: createId } }],
    });
    const invalidErr = await invalid.provider.create({ labels: { agenthaul: "check" }, idempotencyKey: createId }).catch((e: unknown) => e);
    expect(invalidErr).toBeInstanceOf(ProviderError);
    expect((invalidErr as ProviderError).code).toBe("invalid");
    expect(invalid.getCounts()).toEqual({ createCalls: 1, listCalls: 0 });
  });
});

describe("instabox create idempotency and reconciliation", () => {
  test("forwards idempotencyKey across retries, preserves CREATE_ID_LABEL, and uses deterministic name", async () => {
    const createId = "ib-create-key-42";
    const calls: Call[] = [];
    let attempts = 0;
    const provider = instabox({
      apiKey: "test-key",
      baseUrl: "https://api.test",
      retryDelayMs: 0,
      fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body });
        if (url.pathname === "/v1/machines" && init?.method === "POST") {
          attempts += 1;
          if (attempts < 3) return new Response("unavailable", { status: 503 });
          return json({ id: "op-1", machineId: "m-idem", state: "succeeded" });
        }
        return json({ error: { code: "not_found" } }, 404);
      }) as typeof fetch,
    });

    const id = await provider.create({ labels: { agenthaul: "run" }, idempotencyKey: createId });
    expect(id).toBe("m-idem");
    expect(attempts).toBe(3);
    expect(calls.map((c) => c.headers.get("Idempotency-Key"))).toEqual([createId, createId, createId]);
    for (const c of calls) {
      const body = c.body as { name: string; metadata: Record<string, string> };
      expect(body.name).toBe(`agenthaul-${createIdSuffix(createId)}`);
      expect(body.metadata[CREATE_ID_LABEL]).toBe(createId);
    }
  });

  test("reconciles orphaned machine via list()+destroy() when POST /v1/machines fails ambiguously after retries", async () => {
    const createId = "ib-orphan-99";
    const calls: Call[] = [];
    const provider = instabox({
      apiKey: "test-key",
      baseUrl: "https://api.test",
      retryDelayMs: 0,
      fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body });
        if (url.pathname === "/v1/machines" && init?.method === "POST") {
          return new Response("bad gateway", { status: 503 });
        }
        if (url.pathname === "/v1/machines" && init?.method === "GET") {
          return json({
            machines: [
              { id: "m-other", name: "other", state: "running", metadata: { [CREATE_ID_LABEL]: "other" } },
              { id: "m-orphan", name: "agenthaul-x", state: "running", metadata: { [CREATE_ID_LABEL]: createId } },
            ],
            nextCursor: null,
          });
        }
        if (url.pathname === "/v1/machines/m-orphan" && init?.method === "DELETE") {
          return json({ id: "op-del", machineId: "m-orphan", state: "succeeded" });
        }
        return json({ error: { code: "not_found" } }, 404);
      }) as typeof fetch,
    });

    const err = await provider.create({ labels: { agenthaul: "run" }, idempotencyKey: createId }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("unavailable");
    expect(calls.filter((c) => c.method === "POST" && c.path === "/v1/machines")).toHaveLength(7); // 1 initial + 6 retries
    expect(calls.some((c) => c.method === "GET" && c.path === "/v1/machines")).toBe(true);
    const del = calls.find((c) => c.method === "DELETE" && c.path === "/v1/machines/m-orphan");
    expect(del).toBeDefined();
    expect(del!.headers.get("X-Confirm-Delete")).toBe("m-orphan");
  });

  test("logs loudly when cleanup destroy fails after settle(op) error", async () => {
    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const provider = instabox({
        apiKey: "test-key",
        baseUrl: "https://api.test",
        retryDelayMs: 0,
        fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/machines" && init?.method === "POST") {
            return json({ id: "op-bad", machineId: "m-half", state: "failed", error: { code: "no_capacity" } });
          }
          if (url.pathname === "/v1/machines/m-half" && init?.method === "DELETE") {
            return new Response("server down", { status: 500 });
          }
          return json({ error: { code: "not_found" } }, 404);
        }) as typeof fetch,
      });

      await expect(provider.create({ labels: { agenthaul: "run" } })).rejects.toThrow(/no_capacity/);
      const output = stderr.join("");
      expect(output).toContain("WARNING");
      expect(output).toContain("m-half");
      expect(output).toContain("op-bad");
      expect(output).toContain("agenthaul reap");
    } finally {
      process.stderr.write = origErr;
    }
  });
});

describe("ssh claim metadata", () => {
  test("parses structured, legacy, and malformed claim metadata", () => {
    expect(
      parseClaimMeta(
        JSON.stringify({
          token: "t1",
          labels: { agenthaul: "run", custom: "1" },
          createdAt: "2026-12-07T10:00:00.000Z",
          expiresAt: "2026-12-07T11:00:00.000Z",
        }),
      ),
    ).toEqual({
      labels: { agenthaul: "run", custom: "1" },
      createdAt: "2026-12-07T10:00:00.000Z",
      expiresAt: "2026-12-07T11:00:00.000Z",
    });
    expect(parseClaimMeta(JSON.stringify({ legacy: true, mtime: 1700000000 }))).toEqual({
      labels: { agenthaul: "ssh-claim" },
      createdAt: new Date(1700000000 * 1000).toISOString(),
    });
    expect(parseClaimMeta("corrupt")).toEqual({ labels: { agenthaul: "ssh-claim" } });
  });
});

describe("instabox schema & canary guards", () => {
  test("rejects malformed JSON from Instabox API with a clear schema error", async () => {
    const { provider } = fakeInstabox({
      "GET /v1/machines/m1": () => json({ unexpected: true }),
    });
    await expect(provider.lookup({ id: "m1" })).rejects.toThrow(/Invalid Instabox/);
  });

  test("canary API key never leaks into thrown error messages", async () => {
    const canary = "AGENTHAUL_CANARY_SECRET_987";
    const provider = instabox({
      apiKey: canary,
      baseUrl: "https://api.test",
      fetch: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
    });
    const err = await provider.lookup({ id: "m1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(canary);
  });
});

describe("provider default lifetimes", () => {
  test("freestyle always sets positive ttlSeconds (never null) when lifetimeMinutes is omitted", async () => {
    const { provider, log } = fakeFreestyle();
    await provider.create({ labels: { agenthaul: "check" } });
    expect(log[0]).toEqual([
      "create",
      {
        snapshotId: null,
        ttlSeconds: 3600,
        idleTimeoutSeconds: -1,
        metadata: { agenthaul: "check" },
        firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] },
      },
    ]);
  });

  test("instabox always sets clamped deleteAfterSeconds when lifetimeMinutes is omitted or extreme", async () => {
    const { provider, calls } = fakeInstabox({
      "POST /v1/machines": () => json({ id: "op1", machineId: "m1", state: "succeeded" }),
    });
    await provider.create({ labels: { agenthaul: "run" } });
    expect((calls[0]!.body as Record<string, unknown>).deleteAfterSeconds).toBe(3600);

    await provider.create({ lifetimeMinutes: 0.1, labels: { agenthaul: "run" } });
    expect((calls[1]!.body as Record<string, unknown>).deleteAfterSeconds).toBe(60);

    await provider.create({ lifetimeMinutes: 10_000, labels: { agenthaul: "run" } });
    expect((calls[2]!.body as Record<string, unknown>).deleteAfterSeconds).toBe(86_400);
  });

  test("ssh always writes expiresAt and default lifetimeMinutes into claim meta.json", async () => {
    const binDir = tempDir("agenthaul-ssh-shim-");
    const captureFile = join(binDir, "cmd.txt");
    const shimPath = join(binDir, "ssh");
    writeFileSync(
      shimPath,
      `#!/usr/bin/env bash\nprintf '%s' "\${@: -1}" > ${JSON.stringify(captureFile)}\nexit 0\n`,
    );
    chmodSync(shimPath, 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ""}`;
    try {
      const provider = ssh({ hosts: [{ host: "127.0.0.1", port: 2222, user: "root" }], hostKeyChecking: "no" });
      await provider.create({ labels: { agenthaul: "run" } });
      const remoteScript = readFileSync(captureFile, "utf8");
      const match = /meta\.json/.test(remoteScript) ? remoteScript.match(/'(\{"token":[^']+\})'/) : null;
      expect(match?.[1]).toBeTruthy();
      const meta = JSON.parse(match![1]!) as { createdAt: string; expiresAt: string; lifetimeMinutes: number };
      expect(meta.lifetimeMinutes).toBe(60);
      expect(Date.parse(meta.expiresAt) - Date.parse(meta.createdAt)).toBe(60 * 60_000);
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
