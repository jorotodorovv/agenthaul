// Run against the Wrangler bundle with local SQLite and an intercepted provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare } from "miniflare";

const operator = randomUUID();
const reporter = randomUUID();
const store = mkdtempSync(join(tmpdir(), "agenthaul-controller-"));
const events: string[] = [];
let paused = true;

function runtime() {
  return new Miniflare({
    modules: true,
    scriptPath: ".wrangler/smoke/index.js",
    compatibilityDate: "2026-03-01",
    durableObjects: { CONTROLLERS: { className: "WorkspaceController", useSQLite: true } },
    durableObjectsPersist: store,
    bindings: {
      CONTROLLER_TOKEN: operator,
      REPORT_TOKENS: JSON.stringify({ m_build: reporter }),
      INSTABOX_API_KEY: randomUUID(),
      WORKSPACES: [
        { name: "build", id: "m_build", mode: "on-demand" },
        { name: "main", id: "m_main", mode: "always-on" },
      ],
    },
    outboundService: async (request: { url: string; method: string }) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.instabox.sh");
      events.push(request.method + " " + url.pathname);
      if (url.pathname.endsWith("/wake")) paused = false;
      return Response.json({
        id: "m_build", state: paused ? "suspended" : "running",
        autoSuspendedAt: paused ? new Date().toISOString() : null, runtime: { ready: !paused },
      });
    },
  });
}

let worker = runtime();
async function call(action: string, expected: number, body?: unknown, token: string = operator, name = "build") {
  const response = await worker.dispatchFetch(`https://test.local/v1/workspaces/${name}/${action}`, {
    method: action === "status" ? "GET" : "POST",
    headers: { Authorization: "Bearer " + token, "Idempotency-Key": randomUUID() },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, expected, action);
  return await response.json() as { activity?: string; pending?: { kind: string } };
}

try {
  const report = { activity: "busy", bootId: randomUUID() };
  await call("up", 401, undefined, reporter);
  await call("report", 401, report, operator);
  await call("report", 401, report, reporter, "main");
  await call("status", 200);
  assert.deepEqual(events, ["GET /v1/machines/m_build"]);

  await call("schedule", 202, { at: Date.now() + 3000 });
  await worker.dispose();
  worker = runtime();
  assert.equal((await call("status", 200)).pending?.kind, "schedule");
  const deadline = Date.now() + 10_000;
  while (!events.some(event => event.endsWith("/wake")) && Date.now() < deadline) await sleep(50);
  assert.equal(events.filter(event => event.endsWith("/wake")).length, 1);

  await call("report", 200, report, reporter);
  assert.equal((await call("status", 200)).activity, "busy");
  await call("report", 200, { ...report, activity: "idle" }, reporter);
  assert(events.includes("PUT /v1/machines/m_build/activity-leases/agenthaul-workspace"));
  assert(events.includes("DELETE /v1/machines/m_build/activity-leases/agenthaul-workspace"));
  await call("hold", 202);
  await call("schedule", 409, { at: Date.now() + 2000 });
  const count = events.length;
  await call("report", 200, report, reporter);
  assert.equal(events.length, count);
} finally {
  await worker.dispose();
  rmSync(store, { recursive: true, force: true });
}
