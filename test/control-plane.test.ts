import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { authorizedHeader, configuredHosts, redactText, resolveHostToken } from "../assets/cloudflare-control-plane/src/auth.js";
import {
  ControlPlaneStore,
  type LogObjectStore,
  type SqlEngine,
} from "../assets/cloudflare-control-plane/src/store.js";
import {
  authorizeRequest,
  handleControlPlaneRequest,
  runControlPlaneAlarm,
  type ControlPlaneEnv,
} from "../assets/cloudflare-control-plane/src/worker.js";
import { appendLog, insertRun, RunStore } from "../dashboard/src/store.js";
import {
  attachGlobalBudgetReservation,
  CONTROL_PLANE_OPERATOR_TOKEN_ENV,
  ControlPlaneClient,
  coordinateGlobalPhoneSlot,
  resolveHostControlPlane,
  validateControlPlaneToken,
  validateControlPlaneUrl,
  validateHostId,
} from "../src/core/control-plane.js";
import {
  currentUtcMonth,
  openLedger,
  recordUsageSession,
  registerActiveSession,
  reserveUsage,
  withUsagePolicy,
} from "../src/core/usage.js";
import { runDashboardCommand } from "../src/dashboard-cli.js";
import { ControlPlaneSyncer } from "../src/mcp/control-plane-sync.js";
import { dashboardHost } from "../src/mcp/dashboard.js";
import { gitRepo, tempDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function createSqliteEngine(dbPath: string): SqlEngine {
  const req = createRequire(import.meta.url);
  const SqliteDb = process.versions.bun ? req("bun:sqlite").Database : req("node:sqlite").DatabaseSync;
  const conn = new SqliteDb(dbPath) as {
    prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): unknown };
  };
  return {
    exec(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim().toUpperCase();
      const stmt = conn.prepare(query);
      if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
        return { toArray: () => stmt.all(...bindings) };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

function createMemoryR2(): LogObjectStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  return {
    objects,
    async put(key, value) {
      objects.set(key, value);
    },
    async get(key) {
      return objects.get(key) ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

function createTestControlPlane(options: {
  envOverrides?: Partial<ControlPlaneEnv>;
  r2?: LogObjectStore;
  inlineLogChunkBytes?: number;
  now?: () => number;
} = {}) {
  const dir = tempDir();
  const sql = createSqliteEngine(join(dir, "cp.db"));
  const operatorToken = randomBytes(24).toString("hex");
  const laptopToken = randomBytes(24).toString("hex");
  const vmToken = randomBytes(24).toString("hex");
  const env: ControlPlaneEnv = {
    OPERATOR_TOKEN: operatorToken,
    HOST_TOKENS: JSON.stringify({
      "dev-laptop": laptopToken,
      "build-vm": vmToken,
    }),
    HOSTS: [
      { id: "dev-laptop", label: "Dev Laptop", mode: "laptop" },
      { id: "build-vm", label: "Build VM", mode: "vm", workspaceName: "build" },
    ],
    MAX_PHONES: 2,
    MAX_CONCURRENT: 2,
    RETENTION_DAYS: 30,
    BUDGET_MODE: "hard",
    BUDGETS: {},
    ...options.envOverrides,
  };
  const store = new ControlPlaneStore(sql, {
    ...(options.r2 ? { r2Logs: options.r2 } : {}),
    ...(options.inlineLogChunkBytes !== undefined ? { inlineLogChunkBytes: options.inlineLogChunkBytes } : {}),
    controllerHookConfigured: Boolean(env.WORKSPACE_CONTROLLER_URL && env.WORKSPACE_CONTROLLER_TOKEN),
  });

  const dispatch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(typeof input === "string" || input instanceof URL ? String(input) : input.url, init);
    const decision = authorizeRequest(req, env);
    if (decision instanceof Response) return decision;
    return handleControlPlaneRequest(req, store, env, decision, {
      ...(options.now ? { now: options.now } : {}),
      sseDurationMs: 0,
    });
  }) as unknown as typeof fetch;

  return { store, env, operatorToken, laptopToken, vmToken, dispatch };
}

describe("control plane credential isolation and validation", () => {
  test("strictly isolates operator vs per-host tokens and rejects shared or short tokens", async () => {
    const { env, operatorToken, laptopToken, vmToken, dispatch } = createTestControlPlane();

    // Unauthenticated operator & host requests fail closed
    expect((await dispatch("https://cp.example/api/status")).status).toBe(401);
    expect((await dispatch("https://cp.example/v1/hosts/dev-laptop/heartbeat", { method: "POST", body: "{}" })).status).toBe(401);

    // Health and HTML UI are public (UI prompts for operator bearer token client-side)
    expect((await dispatch("https://cp.example/api/health")).status).toBe(200);
    const htmlRes = await dispatch("https://cp.example/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await htmlRes.text()).toContain("Agenthaul");

    // Host token CANNOT access operator endpoints
    expect((await dispatch("https://cp.example/api/status", { headers: { Authorization: `Bearer ${laptopToken}` } })).status).toBe(401);
    expect((await dispatch("https://cp.example/api/hosts", { headers: { Authorization: `Bearer ${vmToken}` } })).status).toBe(401);

    // Operator token CANNOT access host ingest/heartbeat endpoints
    expect(
      (
        await dispatch("https://cp.example/v1/hosts/dev-laptop/heartbeat", {
          method: "POST",
          headers: { Authorization: `Bearer ${operatorToken}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // Host A CANNOT impersonate Host B
    expect(
      (
        await dispatch("https://cp.example/v1/hosts/build-vm/heartbeat", {
          method: "POST",
          headers: { Authorization: `Bearer ${laptopToken}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // Operator cannot execute arbitrary host actions via /api/action
    expect(
      (
        await dispatch("https://cp.example/api/action", {
          method: "POST",
          headers: { Authorization: `Bearer ${operatorToken}` },
        })
      ).status,
    ).toBe(403);

    // Duplicate host tokens invalidate BOTH hosts; host token equal to operator token is rejected
    const shared = randomBytes(24).toString("hex");
    expect(resolveHostToken(JSON.stringify({ a: shared, b: shared }), operatorToken, "a")).toBeUndefined();
    expect(resolveHostToken(JSON.stringify({ a: shared, b: shared }), operatorToken, "b")).toBeUndefined();
    expect(resolveHostToken(JSON.stringify({ a: operatorToken }), operatorToken, "a")).toBeUndefined();
    expect(resolveHostToken(JSON.stringify({ a: "too-short" }), operatorToken, "a")).toBeUndefined();
    expect(authorizedHeader(`Bearer ${operatorToken}`, operatorToken)).toBe(true);
    expect(authorizedHeader(`Bearer ${operatorToken}`, "short")).toBe(false);
    expect(configuredHosts([{ id: "a" }, { id: "a" }])).toEqual([]);
    expect(configuredHosts([{ id: "../bad" }])).toEqual([]);
    expect(configuredHosts(env.HOSTS)).toHaveLength(2);
  });

  test("validates control-plane URLs, host ids, and tokens strictly without leaking secrets", () => {
    expect(validateControlPlaneUrl("https://cp.example.workers.dev").origin).toBe("https://cp.example.workers.dev");
    expect(validateControlPlaneUrl("http://127.0.0.1:8787").origin).toBe("http://127.0.0.1:8787");
    expect(validateControlPlaneUrl("http://localhost:8787/").origin).toBe("http://localhost:8787");
    expect(() => validateControlPlaneUrl("http://cp.example.workers.dev")).toThrow("HTTPS");
    expect(() => validateControlPlaneUrl("https://user:pass@cp.example.workers.dev")).toThrow("HTTPS");
    expect(() => validateControlPlaneUrl("https://cp.example.workers.dev/extra")).toThrow("HTTPS");
    expect(() => validateHostId("../escape")).toThrow("Invalid control-plane host id");
    expect(validateHostId("dev-laptop-1")).toBe("dev-laptop-1");

    const badSecret = "short-secret-value";
    expect(() => validateControlPlaneToken(badSecret, CONTROL_PLANE_OPERATOR_TOKEN_ENV)).toThrow(
      CONTROL_PLANE_OPERATOR_TOKEN_ENV,
    );
    try {
      validateControlPlaneToken(badSecret, CONTROL_PLANE_OPERATOR_TOKEN_ENV);
    } catch (err) {
      expect(String(err)).not.toContain(badSecret);
    }
    expect(resolveHostControlPlane(undefined, {})).toBeUndefined();
  });
});

describe("multi-host idempotent ingest, R2 chunked logs, and dashboard queries", () => {
  test("ingests multi-host runs/logs/usage idempotently, redacts secrets, and queries across hosts", async () => {
    const r2 = createMemoryR2();
    const now = Date.now();
    const month = currentUtcMonth(new Date(now));
    const startedIso = `${month}-02T10:00:00.000Z`;
    const endedIso = `${month}-02T10:30:00.000Z`;

    const { operatorToken, laptopToken, vmToken, dispatch } = createTestControlPlane({
      r2,
      inlineLogChunkBytes: 64,
      now: () => now,
    });

    const laptop = new ControlPlaneClient(new URL("https://cp.example"), laptopToken, { fetchFn: dispatch });
    const vm = new ControlPlaneClient(new URL("https://cp.example"), vmToken, { fetchFn: dispatch });
    const operator = new ControlPlaneClient(new URL("https://cp.example"), operatorToken, { fetchFn: dispatch });

    await laptop.heartbeat("dev-laptop", { label: "Dev Laptop", mode: "laptop", projects: ["/Users/dev/app"], maxPhones: 1 });
    await vm.heartbeat("build-vm", { label: "Build VM", mode: "vm", workspaceName: "build", projects: ["/srv/app"], maxPhones: 2 });

    // Laptop ingests a run + large log chunk (spilled to R2) + usage record
    const secretLine = "2027-01-02T10:00:00.000Z [stdout] test running with Bearer supersecrettoken1234567890 and ghp_abcdefghijklmnopqrstuvwxyz1234\n";
    const secondChunk = "2027-01-02T10:00:02.000Z [stderr] test failure marker-alpha\n";
    const batch = {
      runs: [
        {
          id: "job-1001",
          root: "/Users/dev/app",
          project: "app",
          branch: "feat/cp",
          sha: "abc1234",
          tool: "agenthaul_check",
          started: now - 30_000,
          ended: now - 5_000,
          status: "done",
          provider: "freestyle",
          details: { apiKey: "should-be-redacted", ok: true },
        },
      ],
      steps: [{ runId: "job-1001", seqKey: "s-1", at: now - 20_000, name: "typecheck", durationMs: 4200, status: "done" }],
      logs: [
        { runId: "job-1001", chunkId: "c-1", stream: "stdout", step: "test", offset: 0, text: secretLine },
        {
          runId: "job-1001",
          chunkId: "c-2",
          stream: "stderr",
          step: "test",
          offset: Buffer.byteLength(redactText(secretLine)),
          text: secondChunk,
        },
      ],
      usage: [
        {
          version: 1 as const,
          sessionId: "sess-laptop-1",
          provider: "freestyle",
          machineId: "vm-a",
          purpose: "check",
          mode: "ephemeral" as const,
          outcome: "closed" as const,
          startedAt: startedIso,
          endedAt: endedIso,
          durationMs: 1_800_000,
          units: { machineMinutes: 30, phoneHours: 0, vcpuHours: 2 },
        },
      ],
      snapshotHealth: [
        {
          provider: "freestyle",
          snapshot: "android-api34",
          snapshotId: "snap-1",
          consecutiveFailures: 0,
          rebuildAttempts: 0,
          lastSuccessAt: endedIso,
        },
      ],
    };

    const res1 = await laptop.ingest("dev-laptop", batch, "idem-batch-00000001");
    expect(res1.deduplicated).toBe(false);
    expect(res1.r2OffloadedLogs).toBe(1);
    expect(r2.objects.size).toBe(1);

    // Exact replay with same Idempotency-Key is deduplicated
    const res2 = await laptop.ingest("dev-laptop", batch, "idem-batch-00000001");
    expect(res2.deduplicated).toBe(true);

    // Re-ingesting with a new Idempotency-Key upgrades usage outcome (closed -> destroyed) without duplicating logs/steps
    await laptop.ingest(
      "dev-laptop",
      {
        ...batch,
        usage: [{ ...batch.usage[0]!, outcome: "destroyed" }],
      },
      "idem-batch-00000002",
    );

    // VM ingests its own run + usage + attempts to overwrite laptop's run id (must be ignored!)
    await vm.ingest(
      "build-vm",
      {
        runs: [
          {
            id: "job-1001", // owned by dev-laptop: must NOT be overwritten by build-vm!
            root: "/evil",
            project: "evil",
            tool: "evil",
            started: now,
            status: "failed",
          },
          {
            id: "job-2002",
            root: "/srv/app",
            project: "app",
            branch: "main",
            sha: "def5678",
            tool: "agenthaul_phone_verify",
            started: now - 10_000,
            status: "running",
            provider: "instabox",
          },
        ],
        logs: [{ runId: "job-2002", chunkId: "vm-c1", stream: "stdout", step: "maestro", offset: 0, text: "maestro passed on build-vm\n" }],
        usage: [
          {
            version: 1,
            sessionId: "sess-vm-1",
            provider: "freestyle",
            machineId: "vm-b",
            purpose: "phone",
            mode: "ephemeral",
            outcome: "reaped",
            startedAt: startedIso,
            endedAt: endedIso,
            durationMs: 1_800_000,
            units: { machineMinutes: 30, phoneHours: 0.5, vcpuHours: 2 },
          },
        ],
      },
      "idem-vm-batch-0001",
    );

    // Unified status shows both hosts, both runs (with laptop's job-1001 intact and redacted), and combined usage
    const status = (await operator.status()) as {
      runs: { id: string; host: string; status: string; details?: { apiKey?: string } }[];
      hosts: { id: string; online: boolean; activeRuns: number }[];
      usage: { totalSessions: number; totalMachineMinutes: number; providers: { provider: string; reapedSessions: number }[] };
      resources: { snapshotHealth: { host: string; snapshot: string }[] };
    };
    expect(status.hosts).toHaveLength(2);
    expect(status.hosts.every((h) => h.online)).toBe(true);
    expect(status.runs).toHaveLength(2);
    const run1 = status.runs.find((r) => r.id === "job-1001");
    expect(run1?.host).toBe("dev-laptop");
    expect(run1?.status).toBe("done");
    expect(run1?.details?.apiKey).toBe("[redacted]");
    expect(status.usage.totalSessions).toBe(2);
    expect(status.usage.totalMachineMinutes).toBe(60);
    expect(status.usage.providers[0]?.reapedSessions).toBe(1);
    expect(status.resources.snapshotHealth).toMatchObject([{ host: "dev-laptop", snapshot: "android-api34" }]);

    // Host-filtered status & usage
    const vmOnly = (await operator.status({ host: "build-vm" })) as { runs: { id: string }[] };
    expect(vmOnly.runs.map((r) => r.id)).toEqual(["job-2002"]);

    // R2 + SQLite log reconstruction & offset reads + redaction check
    const fullLogRes = await dispatch("https://cp.example/api/logs/job-1001?offset=0", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    const fullLog = await fullLogRes.text();
    expect(fullLog).not.toContain("supersecrettoken1234567890");
    expect(fullLog).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234");
    expect(fullLog).toContain("[redacted]");
    expect(fullLog).toContain("marker-alpha");

    const halfOffset = Math.floor(Buffer.byteLength(fullLog) / 2);
    const partialRes = await dispatch(`https://cp.example/api/logs/job-1001?offset=${halfOffset}`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(await partialRes.text()).toBe(Buffer.from(fullLog).subarray(halfOffset).toString("utf8"));

    // Cross-host detailed search & SSE stream
    const searchRes = await dispatch("https://cp.example/api/search?detailed=1&q=marker-alpha", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(await searchRes.json()).toMatchObject([{ id: "job-1001", host: "dev-laptop", matchCount: 1 }]);

    const sseRes = await dispatch("https://cp.example/api/events", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    expect(sseRes.headers.get("Content-Type")).toBe("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("data: ");
    expect(sseText).toContain("job-2002");
  });
});

describe("global budget admission, phone slots, and graceful offline fallback", () => {
  test("coordinates monthly budgets and global concurrency across hosts, and falls back when offline", async () => {
    const dir = tempDir();
    const ledger = join(dir, "local.db");
    const { laptopToken, vmToken, dispatch } = createTestControlPlane({
      envOverrides: {
        MAX_CONCURRENT: 1,
        BUDGET_MODE: "hard",
        BUDGETS: { freestyle: { limit: 1, unit: "vcpuHours", vcpus: 4 } },
      },
    });

    const laptopEnv = {
      AGENTHAUL_CONTROL_PLANE_URL: "https://cp.example",
      AGENTHAUL_CONTROL_PLANE_HOST: "dev-laptop",
      AGENTHAUL_CONTROL_PLANE_TOKEN: laptopToken,
    };
    const vmEnv = {
      AGENTHAUL_CONTROL_PLANE_URL: "https://cp.example",
      AGENTHAUL_CONTROL_PLANE_HOST: "build-vm",
      AGENTHAUL_CONTROL_PLANE_TOKEN: vmToken,
    };

    // Host A claims global concurrency slot 1 of 1
    const localA = reserveUsage({ provider: "freestyle", purpose: "check", estimatedMinutes: 5, ledgerPath: ledger });
    const globalA = await attachGlobalBudgetReservation(
      localA,
      { provider: "freestyle", purpose: "check", estimatedMinutes: 5 },
      { env: laptopEnv, fetchFn: dispatch },
    );

    // Host B is rejected by global concurrency limit (1)
    const ledgerB = join(dir, "local-b.db");
    const localB = reserveUsage({ provider: "freestyle", purpose: "check", estimatedMinutes: 5, ledgerPath: ledgerB });
    await expect(
      attachGlobalBudgetReservation(
        localB,
        { provider: "freestyle", purpose: "check", estimatedMinutes: 5 },
        { env: vmEnv, fetchFn: dispatch },
      ),
    ).rejects.toThrow("Global concurrent check/run limit reached");

    // In warn mode, denial becomes a warning instead of throwing
    const localWarn = reserveUsage({ provider: "freestyle", purpose: "check", estimatedMinutes: 5, ledgerPath: ledgerB });
    const warnRes = await withUsagePolicy({ enforce: "warn" }, () =>
      attachGlobalBudgetReservation(
        localWarn,
        { provider: "freestyle", purpose: "check", estimatedMinutes: 5 },
        { env: vmEnv, fetchFn: dispatch },
      ),
    );
    warnRes.release();

    // Release Host A -> Host B can now reserve, but exceeding 1 vCPU-h (20m at 4 vCPU = 1.33 vCPU-h) is rejected
    globalA.release();
    await new Promise((r) => setTimeout(r, 20));
    const localOver = reserveUsage({ provider: "freestyle", purpose: "check", estimatedMinutes: 20, ledgerPath: ledgerB });
    await expect(
      attachGlobalBudgetReservation(
        localOver,
        { provider: "freestyle", purpose: "check", estimatedMinutes: 20 },
        { env: vmEnv, fetchFn: dispatch },
      ),
    ).rejects.toThrow("Global monthly budget exhausted");

    // Offline control plane -> graceful local fallback succeeds!
    const offlineFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const localOffline = reserveUsage({ provider: "freestyle", purpose: "check", estimatedMinutes: 5, ledgerPath: ledgerB });
    const fallback = await attachGlobalBudgetReservation(
      localOffline,
      { provider: "freestyle", purpose: "check", estimatedMinutes: 5 },
      { env: vmEnv, fetchFn: offlineFetch },
    );
    expect(fallback.sessionId).toBe(localOffline.sessionId);
    fallback.release();
  });

  test("coordinates global phone slots across hosts and degrades gracefully when offline", async () => {
    const { laptopToken, vmToken, dispatch } = createTestControlPlane({
      envOverrides: { MAX_PHONES: 1 },
    });
    const laptopEnv = {
      AGENTHAUL_CONTROL_PLANE_URL: "https://cp.example",
      AGENTHAUL_CONTROL_PLANE_HOST: "dev-laptop",
      AGENTHAUL_CONTROL_PLANE_TOKEN: laptopToken,
    };
    const vmEnv = {
      AGENTHAUL_CONTROL_PLANE_URL: "https://cp.example",
      AGENTHAUL_CONTROL_PLANE_HOST: "build-vm",
      AGENTHAUL_CONTROL_PLANE_TOKEN: vmToken,
    };

    let localAReleased = false;
    let heldReleaseA: (() => void) | undefined;
    const leaseA = await coordinateGlobalPhoneSlot(
      {
        keep() {},
        release() {
          localAReleased = true;
        },
      },
      {
        root: "/repo/a",
        onHeldRelease: (_id, releaseRemote) => {
          heldReleaseA = releaseRemote;
        },
      },
      { env: laptopEnv, fetchFn: dispatch },
    );
    expect(leaseA).toBeDefined();
    // Simulate phone boot succeeding -> keep() holds remote slot even after finally calls leaseA.release()
    leaseA!.keep("phone-1");
    leaseA!.release();
    expect(localAReleased).toBe(true);

    // Host B is denied because global phone slot 1/1 is still held by Host A!
    let localBReleased = false;
    const leaseB = await coordinateGlobalPhoneSlot(
      {
        keep() {},
        release() {
          localBReleased = true;
        },
      },
      { root: "/repo/b" },
      { env: vmEnv, fetchFn: dispatch },
    );
    expect(leaseB).toBeUndefined();
    expect(localBReleased).toBe(true);

    // Explicitly releasing Host A's held phone frees global capacity for Host B
    heldReleaseA?.();
    await new Promise((r) => setTimeout(r, 20));
    const leaseB2 = await coordinateGlobalPhoneSlot(
      { keep() {}, release() {} },
      { root: "/repo/b" },
      { env: vmEnv, fetchFn: dispatch },
    );
    expect(leaseB2).toBeDefined();
    leaseB2!.release();

    // Offline control plane falls back gracefully to local slot
    const offlineFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const localSlot = { keep() {}, release() {} };
    const fallback = await coordinateGlobalPhoneSlot(localSlot, { root: "/repo/c" }, { env: vmEnv, fetchFn: offlineFetch });
    expect(fallback).toBe(localSlot);
  });
});

describe("scheduled wake/reap alarm hooks (PR #135 compatible)", () => {
  test("dispatches wake hooks to PR #135 workspace controller and surfaces reap hooks on host heartbeat", async () => {
    let clock = 1_700_000_000_000;
    const controllerToken = randomBytes(24).toString("hex");
    const wakeCalls: { url: string; auth: string | null; idem: string | null }[] = [];
    const { store, env, operatorToken, laptopToken, dispatch } = createTestControlPlane({
      envOverrides: {
        WORKSPACE_CONTROLLER_URL: "https://workspace-ctrl.example",
        WORKSPACE_CONTROLLER_TOKEN: controllerToken,
      },
      now: () => clock,
    });

    const operator = new ControlPlaneClient(new URL("https://cp.example"), operatorToken, { fetchFn: dispatch });
    const laptop = new ControlPlaneClient(new URL("https://cp.example"), laptopToken, { fetchFn: dispatch });

    // Register an expired active session on dev-laptop
    await laptop.ingest("dev-laptop", {
      activeSessions: [
        {
          version: 1,
          sessionId: "stale-1",
          provider: "freestyle",
          machineId: "vm-stale",
          purpose: "phone",
          mode: "ephemeral",
          startedAt: new Date(clock - 7_200_000).toISOString(),
          expiresAt: new Date(clock - 60_000).toISOString(),
        },
      ],
    });

    const wakeHook = (await operator.scheduleHook(
      { kind: "wake", target: "build", dueAt: clock + 5_000 },
      "wake-idem-0000000001",
    )) as { id: string; status: string };
    const reapHook = (await operator.scheduleHook(
      { kind: "reap", target: "dev-laptop", dueAt: clock + 5_000 },
      "reap-idem-0000000001",
    )) as { id: string; status: string };
    const cancelledHook = (await operator.scheduleHook(
      { kind: "wake", target: "main", dueAt: clock + 60_000 },
      "cancel-idem-00000001",
    )) as { id: string };
    await operator.cancelHook(cancelledHook.id);

    // Advance clock past due time and trigger alarm
    clock += 6_000;
    const alarmRes = await runControlPlaneAlarm(store, env, {
      now: () => clock,
      fetchFn: (async (input, init) => {
        const hdrs = new Headers(init?.headers);
        wakeCalls.push({
          url: String(input),
          auth: hdrs.get("Authorization"),
          idem: hdrs.get("Idempotency-Key"),
        });
        return Response.json({ accepted: true }, { status: 202 });
      }) as typeof fetch,
    });
    expect(alarmRes.processedHooks).toBe(2);
    expect(wakeCalls).toEqual([
      {
        url: "https://workspace-ctrl.example/v1/workspaces/build/up",
        auth: `Bearer ${controllerToken}`,
        idem: wakeHook.id,
      },
    ]);

    // Host heartbeat picks up dispatched reap hook declaratively (no RCE) and marks hook completed
    const hb = await laptop.heartbeat("dev-laptop", { projects: ["/repo"] });
    expect(hb.pendingActions).toEqual([{ kind: "reap", hookId: reapHook.id }]);

    const hooksAfter = (await operator.listHooks()) as { hooks: { id: string; status: string }[] };
    expect(hooksAfter.hooks.find((h) => h.id === wakeHook.id)?.status).toBe("completed");
    expect(hooksAfter.hooks.find((h) => h.id === reapHook.id)?.status).toBe("completed");
    expect(hooksAfter.hooks.find((h) => h.id === cancelledHook.id)?.status).toBe("cancelled");
  });

  test("retries transient workspace-controller 503s with backoff and prunes old runs including R2 logs", async () => {
    let clock = 1_700_000_000_000;
    const r2 = createMemoryR2();
    const controllerToken = randomBytes(24).toString("hex");
    const { store, env, operatorToken, laptopToken, dispatch } = createTestControlPlane({
      r2,
      inlineLogChunkBytes: 32,
      envOverrides: {
        RETENTION_DAYS: 7,
        WORKSPACE_CONTROLLER_URL: "https://workspace-ctrl.example",
        WORKSPACE_CONTROLLER_TOKEN: controllerToken,
      },
      now: () => clock,
    });
    const operator = new ControlPlaneClient(new URL("https://cp.example"), operatorToken, { fetchFn: dispatch });
    const laptop = new ControlPlaneClient(new URL("https://cp.example"), laptopToken, { fetchFn: dispatch });

    // Ingest an old run with an R2-backed log chunk
    await laptop.ingest("dev-laptop", {
      runs: [
        {
          id: "job-old-1",
          root: "/repo",
          project: "repo",
          tool: "agenthaul_check",
          started: clock - 10 * 86_400_000,
          ended: clock - 9 * 86_400_000,
          status: "done",
        },
      ],
      logs: [
        {
          runId: "job-old-1",
          chunkId: "c-old",
          stream: "stdout",
          step: "test",
          offset: 0,
          text: "X".repeat(128),
        },
      ],
    });
    expect(r2.objects.size).toBe(1);

    const hook = (await operator.scheduleHook(
      { kind: "wake", target: "build", dueAt: clock + 1_000 },
      "retry-idem-000000001",
    )) as { id: string };

    clock += 2_000;
    const failFetch = (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
    const res1 = await runControlPlaneAlarm(store, env, { now: () => clock, fetchFn: failFetch });
    expect(res1.prunedRuns).toBe(1);
    expect(r2.objects.size).toBe(0);

    // Hook stays pending with backoff after 1st transient 503
    let listed = (await operator.listHooks()) as { hooks: { id: string; status: string; attempts: number; dueAt: number }[] };
    const firstState = listed.hooks.find((h) => h.id === hook.id);
    expect(firstState?.status).toBe("pending");
    expect(firstState?.attempts).toBe(1);
    const firstDueAt = firstState?.dueAt ?? 0;
    expect(firstDueAt).toBeGreaterThan(clock);

    // Exhaust remaining 4 retries -> transitions to failed
    for (let i = 0; i < 4; i++) {
      clock = firstDueAt + 300_000 * (i + 1);
      await runControlPlaneAlarm(store, env, { now: () => clock, fetchFn: failFetch });
    }
    listed = (await operator.listHooks()) as { hooks: { id: string; status: string; attempts: number; dueAt: number }[] };
    expect(listed.hooks.find((h) => h.id === hook.id)?.status).toBe("failed");
    expect(listed.hooks.find((h) => h.id === hook.id)?.attempts).toBe(5);
  });
});

describe("ControlPlaneSyncer, CLI commands, and local daemon integration", () => {
  test("syncs local SQLite runs/logs/usage incrementally with redaction and survives offline periods", async () => {
    const dir = tempDir();
    const ledger = join(dir, "agenthaul.db");
    const db = openLedger(ledger);
    const runStore = new RunStore(db, "scope-sync", dashboardHost);
    expect(runStore).toBeDefined();

    const now = Date.now();
    insertRun(db, "scope-sync", {
      id: "job-local-1",
      root: "/repo/local",
      project: "local",
      branch: "main",
      sha: "1122334",
      tool: "agenthaul_check",
      pid: process.pid,
      cancellable: false,
      started: now - 10_000,
      ended: now,
      status: "done",
      provider: "freestyle",
      stages: [{ at: now - 8_000, name: "sync" }],
    });
    appendLog(db, "job-local-1", "stdout", "check", 0, "hello Bearer local-secret-token-1234567890\n");
    recordUsageSession({
      sessionId: "u-local-1",
      provider: "freestyle",
      machineId: "vm-local",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(now - 60_000),
      endedAt: new Date(now),
      ledgerPath: ledger,
    });
    registerActiveSession({
      sessionId: "act-local-1",
      provider: "instabox",
      machineId: "m-1",
      purpose: "phone",
      mode: "ephemeral",
      startedAt: new Date(now - 5_000).toISOString(),
      ledgerPath: ledger,
    });

    const { operatorToken, laptopToken, dispatch } = createTestControlPlane();
    let offline = true;
    const flakyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (offline) throw new Error("network unreachable");
      return dispatch(input, init);
    }) as unknown as typeof fetch;

    const syncer = new ControlPlaneSyncer({
      db,
      config: { url: new URL("https://cp.example"), hostId: "dev-laptop", token: laptopToken },
      scope: "scope-sync",
      projects: () => ["/repo/local"],
      fetchFn: flakyFetch,
    });

    // Offline attempt degrades cleanly without advancing watermarks
    const failTick = await syncer.syncOnce();
    expect(failTick.ok).toBe(false);

    // Online recovery syncs everything and redacts Bearer token before egress
    offline = false;
    const okTick = await syncer.syncOnce();
    expect(okTick.ok).toBe(true);
    expect(okTick.runsSent).toBe(1);
    expect(okTick.logsSent).toBe(1);
    expect(okTick.usageSent).toBe(1);

    // Second sync with no local changes sends 0 batches
    const noopTick = await syncer.syncOnce();
    expect(noopTick.ok).toBe(true);
    expect(noopTick.batchesSent).toBe(0);

    const logRes = await dispatch("https://cp.example/api/logs/job-local-1?offset=0", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    const syncedLog = await logRes.text();
    expect(syncedLog).toContain("[redacted]");
    expect(syncedLog).not.toContain("local-secret-token-1234567890");
  });

  test("dashboard CLI scaffolds worker safely and executes sync, status, hosts, usage, and hook commands", async () => {
    const dir = join(tempDir(), "cp-worker");
    const initRes = (await runDashboardCommand(["init", dir])) as { dir: string; files: string[] };
    expect(initRes.dir).toBe(dir);
    expect(existsSync(join(dir, "wrangler.jsonc"))).toBe(true);
    expect(existsSync(join(dir, "src/dashboard-html.ts"))).toBe(true);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".dev.vars*");
    await expect(runDashboardCommand(["init", dir])).rejects.toThrow("EEXIST");

    const { operatorToken, laptopToken, dispatch } = createTestControlPlane();
    const ledger = join(tempDir(), "cli.db");
    recordUsageSession({
      sessionId: "cli-u1",
      provider: "freestyle",
      machineId: "vm-cli",
      purpose: "check",
      mode: "ephemeral",
      outcome: "destroyed",
      startedAt: new Date(Date.now() - 120_000),
      endedAt: new Date(),
      ledgerPath: ledger,
    });

    const env = {
      AGENTHAUL_CONTROL_PLANE_URL: "https://cp.example",
      AGENTHAUL_CONTROL_PLANE_HOST: "dev-laptop",
      AGENTHAUL_CONTROL_PLANE_TOKEN: laptopToken,
      AGENTHAUL_CONTROL_PLANE_OPERATOR_TOKEN: operatorToken,
    };

    const syncOut = (await runDashboardCommand(["sync"], { ledger, env, fetchFn: dispatch })) as {
      ok: boolean;
      usageSent: number;
    };
    expect(syncOut.ok).toBe(true);
    expect(syncOut.usageSent).toBe(1);

    const hostsOut = (await runDashboardCommand(["hosts"], { env, fetchFn: dispatch })) as { hosts: { id: string }[] };
    expect(hostsOut.hosts.map((h) => h.id)).toContain("dev-laptop");

    const usageOut = (await runDashboardCommand(["usage"], { env, fetchFn: dispatch })) as {
      usage: { totalSessions: number };
    };
    expect(usageOut.usage.totalSessions).toBe(1);

    const statusOut = (await runDashboardCommand(["status"], { env, fetchFn: dispatch })) as {
      controlPlane: { mode: string };
    };
    expect(statusOut.controlPlane.mode).toBe("remote");

    await expect(
      runDashboardCommand(["hook", "schedule", "wake", "build", "2030-01-03"], { env, fetchFn: dispatch }),
    ).rejects.toThrow("time zone");
    const scheduled = (await runDashboardCommand(
      ["hook", "schedule", "wake", "build", new Date(Date.now() + 3_600_000).toISOString()],
      { env, fetchFn: dispatch },
    )) as { id: string; status: string };
    expect(scheduled.status).toBe("pending");
    const cancelled = (await runDashboardCommand(["hook", "cancel", scheduled.id], { env, fetchFn: dispatch })) as {
      status: string;
    };
    expect(cancelled.status).toBe("cancelled");
  });

  test("local agenthaul mcp serve syncs runs to remote control plane and isolates operator token from workers", async () => {
    const { operatorToken, laptopToken, dispatch } = createTestControlPlane();

    // Spin up a loopback HTTP bridge wrapping the exact Cloudflare control-plane worker handler
    const cpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const url = `http://127.0.0.1${req.url ?? "/"}`;
        void dispatch(url, {
          method: req.method ?? "GET",
          headers,
          ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
        })
          .then(async (response) => {
            res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
            res.end(Buffer.from(await response.arrayBuffer()));
          })
          .catch(() => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
      });
    });
    cpServer.listen(0, "127.0.0.1");
    await once(cpServer, "listening");
    const cpAddr = cpServer.address();
    if (!cpAddr || typeof cpAddr === "string") throw new Error("Missing cp address");
    const cpOrigin = `http://127.0.0.1:${cpAddr.port}`;

    const repo = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { ping: { description: 'Ping', run: async () => ({
        ok: true,
        hasOperatorToken: Boolean(process.env.AGENTHAUL_CONTROL_PLANE_OPERATOR_TOKEN),
        hasHostToken: Boolean(process.env.AGENTHAUL_CONTROL_PLANE_TOKEN),
      }) } } };`,
    });
    const home = tempDir();
    const mcpToken = randomBytes(24).toString("hex");
    const env = {
      ...process.env,
      HOME: home,
      AGENTHAUL_USAGE_LEDGER: join(home, "agenthaul.db"),
      AGENTHAUL_MCP_TOKEN: mcpToken,
      AGENTHAUL_REAP_INTERVAL_MS: "0",
      AGENTHAUL_CONTROL_PLANE_TOKEN: laptopToken,
      AGENTHAUL_CONTROL_PLANE_OPERATOR_TOKEN: operatorToken,
    };
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: repo, env }).status).toBe(0);

    const daemon = spawn(
      process.execPath,
      [
        cli,
        "mcp",
        "serve",
        "--port",
        "0",
        "--dashboard",
        "--project",
        `app=${repo}`,
        "--sync-url",
        cpOrigin,
        "--sync-host",
        "dev-laptop",
        "--sync-interval-ms",
        "1000",
      ],
      { env },
    );
    const closed = new Promise((resolve) => daemon.on("close", resolve));
    let mcpUrl = "";
    const stderrLines: string[] = [];
    const rl = createInterface({ input: daemon.stderr });
    rl.on("line", (line) => stderrLines.push(line));
    for await (const line of rl) {
      if (line.startsWith("Agenthaul MCP listening at ")) {
        mcpUrl = line.split(" ").at(-1)!;
        break;
      }
    }

    const client = new Client({ name: "cp-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: {
            headers: {
              Authorization: `Bearer ${mcpToken}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
          },
        }),
      );
      const res = await client.callTool({ name: "agenthaul_tool_ping", arguments: {} });
      const block = res.content[0];
      expect(block?.type).toBe("text");
      const parsed = JSON.parse((block as { text: string }).text) as {
        ok: boolean;
        hasOperatorToken: boolean;
        hasHostToken: boolean;
      };
      expect(parsed).toEqual({ ok: true, hasOperatorToken: false, hasHostToken: true });
    } finally {
      await client.close();
      daemon.kill("SIGTERM");
      expect(await closed).toBe(0);
      cpServer.close();
    }

    // Verify daemon flushed the run & heartbeat to the control plane and NEVER printed tokens to stderr
    const joinedStderr = stderrLines.join("\n");
    expect(joinedStderr).not.toContain(laptopToken);
    expect(joinedStderr).not.toContain(operatorToken);
    expect(joinedStderr).not.toContain(mcpToken);

    const statusRes = await dispatch("https://cp.example/api/status", {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    const status = (await statusRes.json()) as {
      runs: { tool: string; host: string; status: string }[];
      hosts: { id: string; online: boolean }[];
    };
    expect(status.hosts.find((h) => h.id === "dev-laptop")?.online).toBe(true);
    expect(status.runs.some((r) => r.tool === "agenthaul_tool_ping" && r.host === "dev-laptop" && r.status === "done")).toBe(
      true,
    );
  }, 15_000);

  test("local agenthaul mcp serve keeps serving MCP tools when control plane is offline", async () => {
    const repo = gitRepo({
      "agenthaul.config.mjs": `export default { tools: { echo: { description: 'Echo', run: async () => ({ ok: true, local: true }) } } };`,
    });
    const home = tempDir();
    const mcpToken = randomBytes(24).toString("hex");
    const hostToken = randomBytes(24).toString("hex");
    const env = {
      ...process.env,
      HOME: home,
      AGENTHAUL_USAGE_LEDGER: join(home, "agenthaul.db"),
      AGENTHAUL_MCP_TOKEN: mcpToken,
      AGENTHAUL_REAP_INTERVAL_MS: "0",
      AGENTHAUL_CONTROL_PLANE_TOKEN: hostToken,
    };
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: repo, env }).status).toBe(0);

    // Point sync-url at an unused loopback port that immediately refuses connections
    const daemon = spawn(
      process.execPath,
      [
        cli,
        "mcp",
        "serve",
        "--port",
        "0",
        "--project",
        `app=${repo}`,
        "--sync-url",
        "http://127.0.0.1:1",
        "--sync-host",
        "offline-laptop",
        "--sync-interval-ms",
        "60000",
      ],
      { env },
    );
    const closed = new Promise((resolve) => daemon.on("close", resolve));
    let mcpUrl = "";
    const rl = createInterface({ input: daemon.stderr });
    for await (const line of rl) {
      if (line.startsWith("Agenthaul MCP listening at ")) {
        mcpUrl = line.split(" ").at(-1)!;
        break;
      }
    }

    const client = new Client({ name: "offline-test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: {
            headers: {
              Authorization: `Bearer ${mcpToken}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
          },
        }),
      );
      const res = await client.callTool({ name: "agenthaul_tool_echo", arguments: {} });
      const block = res.content[0];
      expect(block?.type).toBe("text");
      expect(JSON.parse((block as { text: string }).text)).toEqual({ ok: true, local: true });
    } finally {
      await client.close();
      daemon.kill("SIGTERM");
      expect(await closed).toBe(0);
    }
  }, 15_000);
});
