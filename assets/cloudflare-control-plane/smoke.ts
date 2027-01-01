import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare } from "miniflare";

const store = mkdtempSync(join(tmpdir(), "agenthaul-cp-smoke-"));
const operatorToken = randomBytes(24).toString("hex");
const laptopToken = randomBytes(24).toString("hex");
const vmToken = randomBytes(24).toString("hex");
const controllerToken = randomBytes(24).toString("hex");
const wakeEvents: string[] = [];

function runtime(overrides: Record<string, unknown> = {}) {
  return new Miniflare({
    modules: true,
    scriptPath: ".wrangler/smoke/index.js",
    compatibilityDate: "2026-03-01",
    durableObjects: { CONTROL_PLANE: { className: "ControlPlane", useSQLite: true } },
    durableObjectsPersist: store,
    r2Buckets: ["LOGS"],
    r2Persist: join(store, "r2"),
    bindings: {
      OPERATOR_TOKEN: operatorToken,
      HOST_TOKENS: JSON.stringify({ "dev-laptop": laptopToken, "build-vm": vmToken }),
      HOSTS: [
        { id: "dev-laptop", label: "Dev Laptop", mode: "laptop" },
        { id: "build-vm", label: "Build VM", mode: "vm", workspaceName: "build" },
      ],
      MAX_PHONES: 1,
      MAX_CONCURRENT: 2,
      RETENTION_DAYS: 30,
      BUDGET_MODE: "hard",
      BUDGETS: { freestyle: { limit: 1, unit: "vcpuHours", vcpus: 4 } },
      WORKSPACE_CONTROLLER_URL: "https://controller.example",
      WORKSPACE_CONTROLLER_TOKEN: controllerToken,
      ...overrides,
    },
    outboundService: async (request: { url: string; method: string }) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://controller.example");
      wakeEvents.push(`${request.method} ${url.pathname}`);
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
}

let worker = runtime();

async function call(
  path: string,
  expected: number,
  options: { method?: string; token?: string; body?: unknown; idem?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.idem) headers["Idempotency-Key"] = options.idem;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.dispatchFetch(`https://cp.local${path}`, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  assert.equal(res.status, expected, `${options.method ?? "GET"} ${path}`);
  const ct = res.headers.get("Content-Type") ?? "";
  if (ct.includes("application/json")) return (await res.json()) as Record<string, unknown>;
  return await res.text();
}

try {
  // 1. Health & HTML UI
  await call("/api/health", 200);
  const html = (await call("/", 200)) as string;
  assert.ok(html.includes("Agenthaul"), "Expected dashboard HTML");

  // 2. Credential isolation
  await call("/api/status", 401);
  await call("/api/status", 401, { token: laptopToken });
  await call("/v1/hosts/dev-laptop/heartbeat", 401, { token: operatorToken, body: {} });
  await call("/v1/hosts/build-vm/heartbeat", 401, { token: laptopToken, body: {} });
  await call("/api/action", 403, { method: "POST", token: operatorToken });

  // 3. Multi-host heartbeat + idempotent ingest + R2 log offloading
  await call("/v1/hosts/dev-laptop/heartbeat", 200, {
    token: laptopToken,
    body: { label: "Dev Laptop", mode: "laptop", projects: ["/repo/app"], maxPhones: 1 },
  });
  await call("/v1/hosts/build-vm/heartbeat", 200, {
    token: vmToken,
    body: { label: "Build VM", mode: "vm", workspaceName: "build", projects: ["/srv/app"], maxPhones: 1 },
  });

  const largeLog = `2027-01-02T00:00:00.000Z [stdout] test ${"A".repeat(20_000)} Bearer secret-token-value-123456\n`;
  const idem = `smoke-${randomUUID()}`;
  const firstIngest = (await call("/v1/hosts/dev-laptop/ingest", 200, {
    token: laptopToken,
    idem,
    body: {
      runs: [
        {
          id: "job-smoke-1",
          root: "/repo/app",
          project: "app",
          tool: "agenthaul_check",
          started: Date.now() - 5000,
          ended: Date.now(),
          status: "done",
          provider: "freestyle",
        },
      ],
      logs: [
        {
          runId: "job-smoke-1",
          chunkId: "chunk-1",
          stream: "stdout",
          step: "test",
          offset: 0,
          text: largeLog,
        },
      ],
      usage: [
        {
          version: 1,
          sessionId: "sess-1",
          provider: "freestyle",
          machineId: "vm-1",
          purpose: "check",
          mode: "ephemeral",
          outcome: "destroyed",
          startedAt: new Date(Date.now() - 600_000).toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: 600_000,
          units: { machineMinutes: 10, phoneHours: 0, vcpuHours: 0.6667 },
        },
      ],
    },
  })) as { r2OffloadedLogs: number; deduplicated: boolean };
  assert.equal(firstIngest.deduplicated, false);
  assert.equal(firstIngest.r2OffloadedLogs, 1);

  const replayIngest = (await call("/v1/hosts/dev-laptop/ingest", 200, {
    token: laptopToken,
    idem,
    body: { runs: [] },
  })) as { deduplicated: boolean };
  assert.equal(replayIngest.deduplicated, true);

  // 4. Verify R2 log retrieval & defensive redaction
  const fetchedLogs = (await call("/api/logs/job-smoke-1?offset=0", 200, { token: operatorToken })) as string;
  assert.ok(fetchedLogs.includes("[redacted]"));
  assert.ok(!fetchedLogs.includes("secret-token-value-123456"));
  assert.ok(fetchedLogs.length > 20_000);

  // 5. Global phone slot & budget coordination across hosts
  await call("/v1/hosts/dev-laptop/phones/reserve", 200, {
    token: laptopToken,
    body: { reservationId: "slot-1", root: "/repo/app" },
  });
  await call("/v1/hosts/build-vm/phones/reserve", 409, {
    token: vmToken,
    body: { reservationId: "slot-2", root: "/srv/app" },
  });
  await call("/v1/hosts/dev-laptop/phones/release", 200, {
    token: laptopToken,
    body: { reservationId: "slot-1" },
  });
  await call("/v1/hosts/build-vm/phones/reserve", 200, {
    token: vmToken,
    body: { reservationId: "slot-2", root: "/srv/app" },
  });

  // Budget limit is 1 vCPU-h (0.6667 already used -> requesting 10m at 4vCPU = 0.6667 exceeds 1.0)
  await call("/v1/hosts/build-vm/budget/reserve", 409, {
    token: vmToken,
    body: { sessionId: "b-over", provider: "freestyle", purpose: "check", estimatedMinutes: 10 },
  });

  // 6. Scheduled wake hook survives Worker restart and triggers alarm dispatch to PR #135 workspace controller
  await call("/api/hooks/schedule", 202, {
    token: operatorToken,
    idem: `wake-${randomUUID()}`,
    body: { kind: "wake", target: "build", dueAt: Date.now() + 1500 },
  });
  await worker.dispose();
  worker = runtime();

  const statusAfterRestart = (await call("/api/status", 200, { token: operatorToken })) as {
    runs: { id: string; host: string }[];
    hosts: { id: string }[];
  };
  assert.equal(statusAfterRestart.runs.length, 1);
  assert.equal(statusAfterRestart.runs[0]?.host, "dev-laptop");
  assert.equal(statusAfterRestart.hosts.length, 2);

  const deadline = Date.now() + 10_000;
  while (wakeEvents.length === 0 && Date.now() < deadline) await sleep(100);
  assert.deepEqual(wakeEvents, ["POST /v1/workspaces/build/up"]);
} finally {
  await worker.dispose();
  rmSync(store, { recursive: true, force: true });
}
