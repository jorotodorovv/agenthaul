import { describe, expect, test } from "bun:test";
import { boat, stateOf } from "../src/providers/boat.js";
import { PROVIDER_CAPABILITIES } from "../src/capabilities.js";
import { ProviderError } from "../src/core/provider.js";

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

  test("images store supports get, save, and remove", async () => {
    const snaps = new Map<string, { name: string; status: string; snapshotId: string }>();
    const fakeFetch = asFetch(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      if (method === "POST" && url.pathname === "/api/v1/saved-snapshots") {
        const body = JSON.parse(String(init?.body)) as { sandboxId: string; name: string };
        snaps.set(body.name, { name: body.name, status: "ready", snapshotId: "snap_abc123" });
        return jsonResponse({ snapshot: snaps.get(body.name) }, 202);
      }
      if (method === "GET" && url.pathname.startsWith("/api/v1/saved-snapshots/")) {
        const name = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        const hit = snaps.get(name);
        if (!hit) return jsonResponse({ code: "not_found" }, 404);
        return jsonResponse({ snapshot: hit });
      }
      if (method === "DELETE" && url.pathname.startsWith("/api/v1/saved-snapshots/")) {
        const name = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        if (!snaps.delete(name)) return jsonResponse({ code: "not_found" }, 404);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    });

    const p = boat({ apiKey: "boat_test_key", baseUrl: "https://boat.test/api/v1", fetch: fakeFetch });
    expect(p.images).toBeDefined();
    expect(await p.images!.get("android-v1")).toBeUndefined();

    await p.images!.save("bx_23456789", "android-v1", "Android 35");
    expect(await p.images!.get("android-v1")).toEqual({ id: "android-v1", label: "snap_abc123" });

    await p.images!.remove("android-v1");
    expect(await p.images!.get("android-v1")).toBeUndefined();
    // Deleting missing snapshot is a no-op.
    await p.images!.remove("android-v1");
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
