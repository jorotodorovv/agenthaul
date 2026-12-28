import { describe, expect, test } from "bun:test";
import { boat, stateOf } from "../src/providers/boat.js";
import { PROVIDER_CAPABILITIES } from "../src/capabilities.js";
import { CREATED_AT_LABEL, EXPIRES_AT_LABEL, LIFETIME_MINUTES_LABEL } from "../src/core/machine.js";
import { ProviderError } from "../src/core/provider.js";
import { resolveExpiry } from "../src/core/reaper.js";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const asFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  fn as unknown as typeof fetch;

describe("boat provider", () => {
  test("stateOf maps boat.dev sandbox states to MachineState", () => {
    expect(stateOf("ready")).toBe("running");
    expect(stateOf("idle")).toBe("running");
    expect(stateOf("running")).toBe("running");
    expect(stateOf("init")).toBe("starting");
    expect(stateOf("provisioning")).toBe("starting");
    expect(stateOf("provisioned")).toBe("starting");
    expect(stateOf("cloning")).toBe("starting");
    expect(stateOf("archiving")).toBe("stopped");
    expect(stateOf("archived")).toBe("stopped");
    expect(stateOf("error")).toBe("stopped");
    expect(stateOf("cancelled")).toBe("stopped");
  });

  test("declares capability metadata", () => {
    const expected = {
      kvm: true,
      gpu: false,
      macos: false,
      persistent: true,
      snapshots: true,
      regions: false,
      pause: "stop" as const,
      os: "linux" as const,
    };
    expect(PROVIDER_CAPABILITIES.boat).toEqual(expected);
    expect(boat({ apiKey: "boat_test" }).capabilities).toEqual(expected);
  });

  test("throws invalid when API key is missing", async () => {
    const prev = process.env.BOAT_API_KEY;
    delete process.env.BOAT_API_KEY;
    try {
      const p = boat({ baseUrl: "https://boat.test/api/v1" });
      await expect(p.lookup({ id: "bx_12345678" })).rejects.toMatchObject({
        name: "ProviderError",
        code: "invalid",
        provider: "boat",
      });
    } finally {
      if (prev !== undefined) process.env.BOAT_API_KEY = prev;
    }
  });

  test("create sends size, labels, ttlSeconds, noEnv, org header, and polls until ready", async () => {
    const calls: Array<{ method: string; url: string; headers: Headers; body?: unknown }> = [];
    let pollCount = 0;

    const fakeFetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, headers, body });

      if (method === "POST" && url.endsWith("/sandboxes")) {
        return jsonResponse({ sandbox: { id: "bx_23456789", state: "provisioning" } }, 202);
      }
      if (method === "GET" && url.endsWith("/sandboxes/bx_23456789")) {
        pollCount++;
        return jsonResponse({
          sandbox: { id: "bx_23456789", state: pollCount >= 1 ? "ready" : "provisioning" },
        });
      }
      return jsonResponse({ error: { code: "not_found" } }, 404);
    });

    const p = boat({
      apiKey: "boat_test_key_1234567890",
      baseUrl: "https://boat.test/api/v1",
      size: "small",
      org: "acme",
      fetch: fakeFetch,
    });

    const id = await p.create({
      from: "android-base",
      lifetimeMinutes: 30,
      labels: { "agenthaul.managed": "1" },
    });

    expect(id).toBe("bx_23456789");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.get("Authorization")).toBe("Bearer boat_test_key_1234567890");
    expect(calls[0]?.headers.get("X-Boat-Org")).toBe("acme");
    expect(calls[0]?.headers.get("Idempotency-Key")).toBeTruthy();
    expect(calls[0]?.body).toMatchObject({
      type: "small",
      from: "android-base",
      ttlSeconds: 1800,
      noEnv: true,
      labels: { "agenthaul.managed": "1" },
    });
  });

  test("create cleans up sandbox if it enters error state", async () => {
    let deleted = false;
    const fakeFetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/sandboxes")) {
        return jsonResponse({ sandbox: { id: "bx_err12345", state: "init" } }, 202);
      }
      if (method === "GET" && url.endsWith("/sandboxes/bx_err12345")) {
        return jsonResponse({ sandbox: { id: "bx_err12345", state: "error", error: "boot failed" } });
      }
      if (method === "DELETE" && url.endsWith("/sandboxes/bx_err12345")) {
        const headers = new Headers(init?.headers);
        expect(headers.get("X-Ascii-Confirm-Delete")).toBe("bx_err12345");
        deleted = true;
        return jsonResponse({ ok: true }, 202);
      }
      return jsonResponse({}, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    await expect(p.create({ labels: {} })).rejects.toThrow(/boot failed/);
    expect(deleted).toBe(true);
  });

  test("lookup by id and name, wake archived sandbox, and list with pagination", async () => {
    let resumed = false;
    const fakeFetch = asFetch(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/api/v1/sandboxes/bx_wake1234") {
        return jsonResponse({
          sandbox: { id: "bx_wake1234", name: "dev-box", state: resumed ? "ready" : "archived" },
        });
      }
      if (method === "POST" && url.pathname === "/api/v1/sandboxes/bx_wake1234/resume") {
        resumed = true;
        return jsonResponse({ ok: true }, 202);
      }
      if (method === "GET" && url.pathname === "/api/v1/sandboxes") {
        const cursor = url.searchParams.get("cursor");
        if (!cursor) {
          return jsonResponse({
            sandboxes: [
              { id: "bx_11111111", name: "first", state: "ready", labels: { a: "1" }, createdAt: "2026-12-28T00:00:00Z" },
              { id: "bx_cancelled", name: "gone", state: "cancelled" },
            ],
            pageInfo: { hasMore: true, nextCursor: "page2" },
          });
        }
        return jsonResponse({
          sandboxes: [
            {
              id: "bx_22222222",
              name: "second",
              state: "archived",
              labels: { b: "2" },
              archiveAfter: "2026-12-29T00:00:00Z",
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        });
      }
      return jsonResponse({ code: "not_found" }, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });

    expect(await p.lookup({ id: "bx_wake1234" })).toEqual({ id: "bx_wake1234", state: "stopped" });
    await p.wake("bx_wake1234");
    expect(resumed).toBe(true);
    expect(await p.lookup({ id: "bx_wake1234" })).toEqual({ id: "bx_wake1234", state: "running" });

    expect(await p.lookup({ name: "second" })).toEqual({ id: "bx_22222222", state: "stopped" });
    await expect(p.lookup({ name: "missing" })).rejects.toMatchObject({ code: "not_found" });

    const listed = await p.list?.();
    expect(listed).toEqual([
      { id: "bx_11111111", name: "first", state: "running", labels: { a: "1" }, createdAt: "2026-12-28T00:00:00Z" },
      { id: "bx_22222222", name: "second", state: "stopped", labels: { b: "2" }, expiresAt: "2026-12-29T00:00:00Z" },
    ]);
  });

  test("exec quotes script for bash -c and handles exitCode and timeout", async () => {
    let seenCommand = "";
    const fakeFetch = asFetch(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/commands")) {
        const body = JSON.parse(String(init?.body)) as { command: string };
        seenCommand = body.command;
        if (body.command.includes("sleep")) {
          return jsonResponse({ exitCode: null, stdout: "partial", stderr: "", timedOut: true });
        }
        return jsonResponse({ exitCode: 0, stdout: "hello\n", stderr: "", timedOut: false });
      }
      return jsonResponse({}, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    const ok = await p.exec("bx_23456789", "echo 'hello'", { timeoutMs: 10_000 });
    expect(seenCommand).toStartWith("bash -c ");
    expect(ok).toEqual({ code: 0, stdout: "hello\n", stderr: "", timedOut: false });

    const timed = await p.exec("bx_23456789", "sleep 999", { timeoutMs: 5_000 });
    expect(timed).toEqual({ code: null, stdout: "partial", stderr: "", timedOut: true });
  });

  test("write and read handle inline base64 and 404 not_found", async () => {
    const store = new Map<string, string>();
    const fakeFetch = asFetch(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "PUT" && url.pathname.endsWith("/files")) {
        const body = JSON.parse(String(init?.body)) as { path: string; content: string };
        store.set(body.path, body.content);
        return jsonResponse({ ok: true });
      }
      if (method === "GET" && url.pathname.endsWith("/files")) {
        const path = url.searchParams.get("path") ?? "";
        const content = store.get(path);
        if (content === undefined) return jsonResponse({ code: "file_not_found" }, 404);
        return jsonResponse({ content, encoding: "base64" });
      }
      return jsonResponse({}, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    const payload = new Uint8Array([0, 1, 2, 255, 65, 66]);
    await p.write("bx_23456789", "/tmp/bin.dat", payload);
    const readBack = await p.read("bx_23456789", "/tmp/bin.dat");
    expect(Array.from(readBack)).toEqual(Array.from(payload));

    await expect(p.read("bx_23456789", "/tmp/nope")).rejects.toMatchObject({
      name: "ProviderError",
      code: "not_found",
    });
  });

  test("images store preserves durable label and distinct versioned IDs on replacement", async () => {
    const sandboxFiles = new Map<string, Map<string, Uint8Array>>();
    const snapshotFiles = new Map<string, Map<string, Uint8Array>>();
    const snaps = new Map<string, { name: string; status: string; snapshotId: string; createdAt: string }>();
    let snapSeq = 0;

    const fakeFetch = asFetch(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      const fileMatch = url.pathname.match(/^\/api\/v1\/sandboxes\/([^/]+)\/files$/);
      if (method === "PUT" && fileMatch) {
        const sandboxId = decodeURIComponent(fileMatch[1]!);
        const body = JSON.parse(String(init?.body)) as { path: string; content: string; encoding?: string };
        const bytes =
          body.encoding === "base64"
            ? new Uint8Array(Buffer.from(body.content, "base64"))
            : new TextEncoder().encode(body.content);
        let files = sandboxFiles.get(sandboxId);
        if (!files) {
          files = new Map();
          sandboxFiles.set(sandboxId, files);
        }
        files.set(body.path, bytes);
        return jsonResponse({ ok: true });
      }

      if (method === "POST" && url.pathname === "/api/v1/saved-snapshots") {
        const body = JSON.parse(String(init?.body)) as { sandboxId: string; name: string };
        const snapshotId = `snap_${++snapSeq}`;
        const files = sandboxFiles.get(body.sandboxId);
        if (files) {
          const copied = new Map<string, Uint8Array>();
          for (const [k, v] of files) copied.set(k.replace(/^\/home\/user\//, ""), new Uint8Array(v));
          snapshotFiles.set(snapshotId, copied);
        }
        snaps.set(body.name, {
          name: body.name,
          status: "ready",
          snapshotId,
          createdAt: new Date(Date.UTC(2026, 11, 28, 0, snapSeq, 0)).toISOString(),
        });
        return jsonResponse({ snapshot: snaps.get(body.name) }, 202);
      }

      if (method === "GET" && url.pathname === "/api/v1/saved-snapshots") {
        const prefix = url.searchParams.get("namePrefix") ?? "";
        const matching = [...snaps.values()].filter((s) => s.name.startsWith(prefix)).reverse();
        return jsonResponse({ snapshots: matching });
      }

      if (method === "GET" && url.pathname.startsWith("/api/v1/saved-snapshots/")) {
        const name = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        const hit = snaps.get(name);
        if (!hit) return jsonResponse({ code: "not_found" }, 404);
        return jsonResponse({ snapshot: hit });
      }

      const snapFileMatch = url.pathname.match(/^\/api\/v1\/snapshots\/([^/]+)\/files$/);
      if (method === "GET" && snapFileMatch) {
        const snapshotId = decodeURIComponent(snapFileMatch[1]!);
        const path = url.searchParams.get("path") ?? "";
        const data = snapshotFiles.get(snapshotId)?.get(path);
        if (!data) return jsonResponse({ code: "not_found" }, 404);
        return new Response(new Uint8Array(data), { status: 200 });
      }

      if (method === "DELETE" && url.pathname.startsWith("/api/v1/saved-snapshots/")) {
        const name = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        if (!snaps.delete(name)) return jsonResponse({ code: "not_found" }, 404);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    });

    const p1 = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    expect(p1.images).toBeDefined();
    expect(await p1.images!.get("android-v1")).toBeUndefined();

    // First save stores the exact supplied label durably inside the snapshot.
    await p1.images!.save("bx_23456789", "android-v1", "Android 35");
    // A brand-new provider instance reads the exact same label and versioned ID from boat.dev.
    const p2 = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    const first = await p2.images!.get("android-v1");
    expect(first).toBeDefined();
    expect(first!.label).toBe("Android 35");
    expect(first!.id).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);

    // Replacement save + old cleanup removes ONLY the previous artifact and keeps the replacement live.
    await p2.images!.save("bx_98765432", "android-v1", "Android 36", first);
    await p2.images!.remove(first!.id);
    const second = await p2.images!.get("android-v1");
    expect(second).toBeDefined();
    expect(second!.label).toBe("Android 36");
    expect(second!.id).not.toBe(first!.id);

    await p2.images!.remove(second!.id);
    expect(await p2.images!.get("android-v1")).toBeUndefined();
    // Deleting missing snapshot is a no-op.
    await p2.images!.remove(second!.id);
  });

  test("create retries 409 idempotency_in_progress with the same key and fails fast on other 409s", async () => {
    const keys: string[] = [];
    let attempt = 0;
    const retryFetch = asFetch(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/sandboxes")) {
        keys.push(new Headers(init.headers).get("Idempotency-Key") ?? "");
        attempt++;
        if (attempt === 1) throw new Error("socket closed");
        if (attempt === 2) return jsonResponse({ code: "idempotency_in_progress", message: "still creating" }, 409);
        return jsonResponse({ sandbox: { id: "bx_idem1234", state: "ready" } }, 202);
      }
      return jsonResponse({}, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: retryFetch });
    expect(await p.create({ labels: {} })).toBe("bx_idem1234");
    expect(keys.length).toBe(3);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);

    let conflictCalls = 0;
    const otherConflictFetch = asFetch(async () => {
      conflictCalls++;
      return jsonResponse({ code: "idempotency_key_reused", message: "body mismatch" }, 409);
    });
    const p2 = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: otherConflictFetch });
    await expect(p2.create({ labels: {} })).rejects.toThrow(/idempotency_key_reused/);
    expect(conflictCalls).toBe(1);
  });

  test("idempotency_in_progress retries enforce overall deadline on both backoff and in-flight attempts", async () => {
    let calls = 0;
    const hangingRetryFetch = asFetch(async (_input, init) => {
      calls++;
      if (calls === 1) {
        return jsonResponse({ code: "idempotency_in_progress", message: "still creating" }, 409);
      }
      // Second attempt hangs until its per-attempt signal (bounded by remaining overall deadline) aborts.
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new Error("aborted"));
          return;
        }
        sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("aborted")), { once: true });
      });
    });

    const p = boat({
      apiKey: "boat_test_key",
      baseUrl: "https://boat.test/api/v1",
      requestTimeoutMs: 700,
      fetch: hangingRetryFetch,
    });
    const started = Date.now();
    await expect(p.create({ labels: {} })).rejects.toMatchObject({
      name: "ProviderError",
      code: "timeout",
    });
    const elapsed = Date.now() - started;
    expect(calls).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(550);
    expect(elapsed).toBeLessThan(1_500);
  });

  test("exec aborts 429 Retry-After wait when execution timeout expires", async () => {
    const fakeFetch = asFetch(async () =>
      jsonResponse({ code: "rate_limited", message: "slow down" }, 429, { "Retry-After": "60" }));

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    const started = Date.now();
    const res = await p.exec("bx_23456789", "echo hi", { timeoutMs: 30 });
    const elapsed = Date.now() - started;

    expect(res).toEqual({ code: null, stdout: "", stderr: "", timedOut: true });
    expect(elapsed).toBeLessThan(300);
  });

  test("create respects fractional sub-minute lifetimeMinutes and rejects durations under 1s", async () => {
    let seenTtl: number | undefined;
    const fakeFetch = asFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { ttlSeconds?: number };
      seenTtl = body.ttlSeconds;
      return jsonResponse({ sandbox: { id: "bx_ttl12345", state: "ready" } }, 202);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    await p.create({ lifetimeMinutes: 0.5, labels: {} });
    expect(seenTtl).toBe(30);

    await expect(p.create({ lifetimeMinutes: 0.005, labels: {} })).rejects.toMatchObject({
      name: "ProviderError",
      code: "invalid",
    });
  });

  test("wake stops sandbox if readiness fails after this call resumed it", async () => {
    const calls: string[] = [];
    let resumed = false;
    const fakeFetch = asFetch(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      if (method === "GET" && url.pathname === "/api/v1/sandboxes/bx_wakefail") {
        return jsonResponse({
          sandbox: { id: "bx_wakefail", state: resumed ? "error" : "archived", error: resumed ? "boom" : null },
        });
      }
      if (method === "POST" && url.pathname === "/api/v1/sandboxes/bx_wakefail/resume") {
        resumed = true;
        return jsonResponse({ ok: true }, 202);
      }
      if (method === "POST" && url.pathname === "/api/v1/sandboxes/bx_wakefail/stop") {
        return jsonResponse({ ok: true }, 202);
      }
      return jsonResponse({}, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    await expect(p.wake("bx_wakefail")).rejects.toThrow(/boom/);
    expect(calls).toContain("POST /api/v1/sandboxes/bx_wakefail/stop");
    expect(calls.some((c) => c.startsWith("DELETE "))).toBe(false);
  });

  test("exec rejects omitted exitCode when not timed out while preserving explicit null", async () => {
    let mode: "omitted" | "null" = "omitted";
    const fakeFetch = asFetch(async () =>
      mode === "omitted"
        ? jsonResponse({ stdout: "hi", stderr: "", timedOut: false })
        : jsonResponse({ exitCode: null, stdout: "", stderr: "", timedOut: false }));

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    await expect(p.exec("bx_23456789", "echo hi", { timeoutMs: 5_000 })).rejects.toThrow(/exitCode/);

    mode = "null";
    expect(await p.exec("bx_23456789", "echo hi", { timeoutMs: 5_000 })).toEqual({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
    });
  });

  test("list preserves fixed agenthaul_expires_at deadline over extended archiveAfter", async () => {
    const fakeFetch = asFetch(async () =>
      jsonResponse({
        sandboxes: [
          {
            id: "bx_extended1",
            name: "managed-extended",
            state: "ready",
            createdAt: "2026-12-28T00:00:00.000Z",
            archiveAfter: "2026-12-28T01:00:00.000Z",
            labels: {
              [EXPIRES_AT_LABEL]: "2026-12-28T00:30:00.000Z",
            },
          },
          {
            id: "bx_shorter1",
            name: "managed-shorter-archive",
            state: "ready",
            createdAt: "2026-12-28T00:00:00.000Z",
            archiveAfter: "2026-12-28T00:20:00.000Z",
            labels: {
              [EXPIRES_AT_LABEL]: "2026-12-28T00:30:00.000Z",
            },
          },
          {
            id: "bx_lifetime1",
            name: "managed-lifetime-label",
            state: "ready",
            createdAt: "2026-12-28T00:00:00.000Z",
            archiveAfter: "2026-12-28T01:00:00.000Z",
            labels: {
              [CREATED_AT_LABEL]: "2026-12-28T00:00:00.000Z",
              [LIFETIME_MINUTES_LABEL]: "30",
            },
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }));

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    const machines = await p.list!();

    expect(machines[0]?.expiresAt).toBe("2026-12-28T00:30:00.000Z");
    expect(resolveExpiry(machines[0]!, Date.parse("2026-12-28T00:45:00.000Z")).expired).toBe(true);
    expect(machines[1]?.expiresAt).toBe("2026-12-28T00:20:00.000Z");
    expect(machines[2]?.expiresAt).toBe("2026-12-28T00:30:00.000Z");
  });

  test("destroy ignores 404 and sends X-Ascii-Confirm-Delete", async () => {
    let confirmHeader: string | null = null;
    const fakeFetch = asFetch(async (_input, init) => {
      confirmHeader = new Headers(init?.headers).get("X-Ascii-Confirm-Delete");
      return jsonResponse({ code: "not_found" }, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    await p.destroy("bx_missing1");
    expect(confirmHeader === "bx_missing1").toBe(true);
  });

  test("maps 400 invalid_path to ProviderError invalid", async () => {
    const fakeFetch = asFetch(async () =>
      jsonResponse({ code: "invalid_path", message: "must be under /home/user or /tmp" }, 400));

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    try {
      await p.read("bx_23456789", "/etc/passwd");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe("invalid");
    }
  });
});
