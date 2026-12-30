import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { McpServer } from "../src/mcp/server.js";
import {
  MCP_APP_MIME_TYPE,
  PROGRESS_CARD_URI,
  PROGRESS_STATE_TOOL_NAME,
  ProgressCardTracker,
} from "../src/mcp/progress-card.js";
import { renderProgressCardHtml } from "../src/mcp/progress-card-html.js";
import { Phone, withPhoneProgress, type PhoneActStepEvent, type PhoneShot } from "../src/phone/index.js";
import { startStage } from "../src/phone/timing/stages.js";
import { defineTool, type AgenthaulConfig, type Ctx } from "../src/config.js";
import type { Provider } from "../src/core/provider.js";
import { Machine } from "../src/core/machine.js";
import { localSink } from "../src/sinks/index.js";
import { iosRun } from "../src/presets/ios.js";
import type { BatchRunner } from "../src/core/runner.js";

function makeCtx(root: string, envs: Record<string, string> = {}): Ctx {
  return {
    root,
    env: (name) => envs[name],
  };
}

function fakeProvider(): Provider {
  let seq = 0;
  return {
    name: "fake",
    maxExecMs: 300_000,
    async create() {
      return `vm-${++seq}`;
    },
    async lookup() {
      return { id: "vm-1", state: "running" };
    },
    async wake() {},
    async exec() {
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async write() {},
    async read() {
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
    async destroy() {},
    async list() {
      return [];
    },
  };
}

async function rpcSession(root: string, config: AgenthaulConfig) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new McpServer(config, makeCtx(root), { input, output, handleSignals: false });
  const rl = createInterface({ input: output });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const resolve = pending.get(msg.id)!;
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  const runPromise = server.start();
  let nextId = 1;
  const call = (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  };

  await call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  return {
    call,
    async close() {
      input.end();
      await runPromise;
      rl.close();
    },
  };
}

describe("ProgressCardTracker", () => {
  test("tracks live stages, steps, captures, cost, links, and completion state", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-1", jobId: "job-1", tool: "agenthaul_phone_verify", provider: "instabox" });
    tracker.recordStageMessage("run-1", "Booting cloud phone...");
    tracker.recordEvent("run-1", { type: "machine", machineId: "vm-42", provider: "instabox" });
    tracker.recordStageMessage("run-1", "Running step 1 of 3: launch");
    tracker.recordEvent("run-1", {
      type: "capture",
      name: "01-launch.png",
      caption: "Launch screen",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
    });
    tracker.recordEvent("run-1", { type: "cost", provider: "instabox", phoneHours: 0.05, estimatedUsd: 0.04 });
    tracker.recordEvent("run-1", { type: "link", label: "PR Comment", url: "https://github.com/org/repo/pull/1#issuecomment-1" });

    const running = tracker.getState({ jobId: "job-1" });
    expect(running?.status).toBe("running");
    expect(running?.phase).toBe("running");
    expect(running?.stepIndex).toBe(1);
    expect(running?.stepTotal).toBe(3);
    expect(running?.machineId).toBe("vm-42");
    expect(running?.captures).toHaveLength(1);
    expect(running?.cost?.estimatedUsd).toBe(0.04);

    const enriched = tracker.attachToResult("run-1", {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            machineId: "vm-42",
            screenshots: [{ path: "/tmp/02-home.png", caption: "Home screen" }],
            prCommentUrl: "https://github.com/org/repo/pull/1#issuecomment-2",
          }),
        },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
    });

    // Text fallback is completely preserved
    expect(enriched.content).toHaveLength(2);
    expect(enriched.content[0]?.type).toBe("text");
    expect(enriched.content[1]?.type).toBe("image");

    const meta = enriched["_meta"] as { ui: { resourceUri: string }; progressCard: { status: string; captures: unknown[]; links: unknown[] } };
    expect(meta.ui.resourceUri).toBe(PROGRESS_CARD_URI);
    expect(meta.progressCard.status).toBe("done");
    expect(meta.progressCard.captures).toHaveLength(2);
    expect(meta.progressCard.links).toHaveLength(2);
  });

  test("records failure stage, error reason, and preserves last capture", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-fail", tool: "agenthaul_phone_verify" });
    tracker.recordStageMessage("run-fail", "Running step 2 of 4: checkout");
    tracker.recordEvent("run-fail", {
      type: "capture",
      name: "02-before-crash.png",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    const result = tracker.attachToResult("run-fail", {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "Element 'Submit' not found" }) }],
      isError: true,
    });

    const card = (result["_meta"] as { progressCard: { status: string; failedStage?: string; error?: string; captures: unknown[] } }).progressCard;
    expect(card.status).toBe("failed");
    expect(card.failedStage).toBe("Running step 2 of 4: checkout");
    expect(card.error).toBe("Element 'Submit' not found");
    expect(card.captures).toHaveLength(1);
  });

  test("ignores unsafe non-http(s) URLs in links and captures", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-safe", tool: "agenthaul_publish" });
    tracker.recordEvent("run-safe", { type: "link", label: "Bad", url: "javascript:alert(1)" });
    tracker.recordEvent("run-safe", { type: "capture", name: "x.png", url: "file:///etc/passwd" });

    const state = tracker.getState({ runId: "run-safe" });
    expect(state?.links).toHaveLength(0);
    expect(state?.captures[0]?.url).toBeUndefined();
  });

  test("derives live running phoneHours / machineMinutes when a machine is attached", async () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-phone", tool: "agenthaul_phone_verify" });
    tracker.recordEvent("run-phone", { type: "machine", machineId: "phone-1", provider: "instabox" });
    await new Promise((r) => setTimeout(r, 15));
    const phoneState = tracker.getState({ runId: "run-phone" });
    expect(phoneState?.cost?.provider).toBe("instabox");
    expect(phoneState?.cost?.phoneHours).toBeGreaterThanOrEqual(0);

    tracker.startRun({ runId: "run-check", tool: "agenthaul_check" });
    tracker.recordEvent("run-check", { type: "machine", machineId: "vm-9", provider: "freestyle" });
    await new Promise((r) => setTimeout(r, 15));
    const checkState = tracker.getState({ runId: "run-check" });
    expect(checkState?.cost?.provider).toBe("freestyle");
    expect(checkState?.cost?.machineMinutes).toBeGreaterThanOrEqual(0);
  });

  test("requires runId or jobId in getState instead of falling back to another run", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-only", jobId: "job-only", tool: "agenthaul_check" });
    expect(tracker.getState({})).toBeUndefined();
    expect(tracker.getState({ runId: "run-only" })?.runId).toBe("run-only");
    expect(tracker.getState({ jobId: "job-only" })?.runId).toBe("run-only");
  });

  test("matches explicit step IDs before labels and preserves failed step across successful cleanup", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-steps", tool: "agenthaul_phone_verify" });
    tracker.recordEvent("run-steps", { type: "step", id: "act-1", label: "type (text)", status: "done", index: 1, total: 3 });
    tracker.recordEvent("run-steps", { type: "step", id: "act-2", label: "type (text)", status: "done", index: 2, total: 3 });
    tracker.recordEvent("run-steps", {
      type: "step",
      id: "act-3",
      label: 'tap "Checkout"',
      status: "failed",
      index: 3,
      total: 3,
      detail: 'Element "Checkout" not found',
    });
    tracker.recordStageMessage("run-steps", "cleanup...");
    tracker.recordStageMessage("run-steps", "cleanup ok 0.2s");

    const finished = tracker.finishRun("run-steps", "failed", {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: 'Element "Checkout" not found' }) }],
      isError: true,
    });
    expect(finished?.steps.filter((s) => s.label === "type (text)")).toHaveLength(2);
    expect(finished?.failedStage).toBe('tap "Checkout"');
    expect(finished?.error).toBe('Element "Checkout" not found');
    const cleanupStep = finished?.steps.find((s) => s.label === "cleanup");
    expect(cleanupStep?.status).toBe("done");
    expect(cleanupStep?.durationMs).toBe(200);
  });

  test("retains latest capture past the 24-capture cap and distinguishes identical basenames by key", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-caps", tool: "agenthaul_phone_shard" });
    for (let i = 1; i <= 26; i++) {
      tracker.recordEvent("run-caps", {
        type: "capture",
        key: `/tmp/leg-${i}/home.png`,
        name: "home.png",
        dataUrl: `data:image/png;base64,shot${i}`,
      });
    }
    // Updating an existing capture by key works even at cap
    tracker.recordEvent("run-caps", {
      type: "capture",
      key: "/tmp/leg-26/home.png",
      name: "home.png",
      url: "https://cdn.example.test/leg-26/home.png",
    });

    const state = tracker.getState({ runId: "run-caps" });
    expect(state?.captures).toHaveLength(24);
    expect(state?.captures[0]?.key).toBe("/tmp/leg-3/home.png");
    expect(state?.captures[23]?.key).toBe("/tmp/leg-26/home.png");
    expect(state?.captures[23]?.url).toBe("https://cdn.example.test/leg-26/home.png");
  });

  test("ingests shard leg.id, totalBilledMinutes/totalPhoneHours, and merges published URLs with screenshots", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "run-shard", tool: "agenthaul_phone_shard" });
    const enriched = tracker.attachToResult("run-shard", {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            legs: [
              { id: "flows/auth/login.yaml", ok: true, durationMs: 4200 },
              { id: "flows/billing/login.yaml", ok: false, durationMs: 3100, error: "timeout" },
            ],
            cost: {
              provider: "instabox",
              totalBilledMinutes: 4.5,
              totalPhoneHours: 0.075,
              estimatedUsd: 0.06,
            },
            screenshots: [
              { path: "/tmp/shard/leg1/home.png", caption: "Auth home" },
              { path: "/tmp/shard/leg2/home.png", caption: "Billing home" },
            ],
            published: [
              { file: "/tmp/shard/leg1/home.png", url: "https://cdn.example.test/leg1/home.png" },
              { file: "/tmp/shard/leg2/home.png", url: "https://cdn.example.test/leg2/home.png" },
            ],
          }),
        },
      ],
    });
    const card = (enriched["_meta"] as {
      progressCard: {
        steps: Array<{ id: string; label: string; status: string }>;
        cost?: { machineMinutes?: number; phoneHours?: number; estimatedUsd?: number };
        captures: Array<{ key?: string; name: string; caption?: string; url?: string }>;
      };
    }).progressCard;
    expect(card.steps.map((s) => ({ id: s.id, label: s.label, status: s.status }))).toEqual([
      { id: "leg-flows/auth/login.yaml", label: "login.yaml", status: "done" },
      { id: "leg-flows/billing/login.yaml", label: "login.yaml", status: "failed" },
    ]);
    expect(card.cost?.machineMinutes).toBe(4.5);
    expect(card.cost?.phoneHours).toBe(0.075);
    expect(card.cost?.estimatedUsd).toBe(0.06);
    expect(card.captures).toHaveLength(2);
    expect(card.captures[0]).toMatchObject({
      key: "/tmp/shard/leg1/home.png",
      name: "home.png",
      caption: "Auth home",
      url: "https://cdn.example.test/leg1/home.png",
    });
    expect(card.captures[1]).toMatchObject({
      key: "/tmp/shard/leg2/home.png",
      name: "home.png",
      caption: "Billing home",
      url: "https://cdn.example.test/leg2/home.png",
    });
  });

  test("preserves active running runs when pruning finished runs past retention cap", () => {
    const tracker = new ProgressCardTracker();
    tracker.startRun({ runId: "long-running", jobId: "long-running", tool: "agenthaul_phone_verify" });
    for (let i = 0; i < 60; i++) {
      const id = `short-${i}`;
      tracker.startRun({ runId: id, tool: "agenthaul_usage" });
      tracker.finishRun(id, "done");
    }
    expect(tracker.getState({ runId: "long-running" })?.status).toBe("running");
    expect(tracker.getState({ runId: "short-0" })).toBeUndefined();
    expect(tracker.getState({ runId: "short-59" })?.status).toBe("done");
  });
});

describe("Phone live progress & per-step streaming", () => {
  test("Phone.act streams per-step events, live shots, and redacts sensitive inputs", async () => {
    const root = mkdtempSync(join(tmpdir(), "agenthaul-act-progress-"));
    try {
      const provider = fakeProvider();
      const machine = new Machine(provider, "phone-live-1", true);
      const phone = new Phone(
        machine,
        { machine: { provider, from: "snap", lifetimeMinutes: 10 }, typeEnvAllowlist: ["TEST_PASS"] },
        makeCtx(root, { TEST_PASS: "super-secret-pass-value" }),
      );

      const stepEvents: PhoneActStepEvent[] = [];
      const liveShots: PhoneShot[] = [];
      const progressLines: string[] = [];

      const res = await withPhoneProgress(
        (msg) => progressLines.push(msg),
        () =>
          phone.act(
            [
              { action: "open", url: "https://user:top-secret@example.test:8443/auth?token=secret-token#frag=hash-secret" },
              { action: "type", text: "my-private-input" },
              { action: "typeEnv", name: "TEST_PASS" },
              { action: "shot", caption: "After auth" },
            ],
            {
              outDir: root,
              onStep: (ev) => stepEvents.push(ev),
              onShot: (shot) => liveShots.push(shot),
            },
          ),
      );

      expect(res.ok).toBe(true);
      expect(stepEvents).toHaveLength(8); // 4 running + 4 done
      expect(liveShots).toHaveLength(1);
      expect(liveShots[0]?.caption).toBe("After auth");

      // Sensitive values, URL credentials, query params, and fragments must never appear in progress labels
      const allLabels = [...stepEvents.map((e) => e.label), ...progressLines].join("\n");
      expect(allLabels).toContain("open https://example.test:8443/auth");
      expect(allLabels).not.toContain("top-secret");
      expect(allLabels).not.toContain("user:");
      expect(allLabels).not.toContain("secret-token");
      expect(allLabels).not.toContain("hash-secret");
      expect(allLabels).not.toContain("my-private-input");
      expect(allLabels).not.toContain("super-secret-pass-value");
      expect(allLabels).toContain("type (text)");
      expect(allLabels).toContain("typeEnv (TEST_PASS)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("withPhoneProgress streams startStage events outside timeVerification", async () => {
    const messages: string[] = [];
    await withPhoneProgress(
      (msg) => messages.push(msg),
      async () => {
        const end = startStage("VM create");
        end();
      },
    );
    expect(messages.some((m) => m.startsWith("VM create..."))).toBe(true);
    expect(messages.some((m) => m.startsWith("VM create ok"))).toBe(true);
  });
});

describe("MCP Apps progress card integration", () => {
  test("registers ui:// resource and attaches _meta.ui.resourceUri to every Agenthaul MCP tool", async () => {
    const root = mkdtempSync(join(tmpdir(), "agenthaul-ui-test-"));
    try {
      const provider = fakeProvider();
      const session = await rpcSession(root, {
        workspace: { machine: { provider, persistent: { name: "ws-1" }, queue: false } },
        check: { machine: { provider, persistent: { name: "local" }, queue: false }, steps: { lint: "echo ok" } },
        phone: { machine: { provider, from: "snap", lifetimeMinutes: 10 } },
        sinks: { default: localSink({ dir: join(root, "out") }) },
        cache: { url: "https://cache.example.test", allowAnonymous: true },
        tools: {
          demo: defineTool({
            description: "Demo custom tool",
            input: z.object({}),
            run: () => ({ ok: true }),
          }),
        },
      });
      try {
        const resourcesRes = await session.call("resources/list");
        const resources = (resourcesRes.result as { resources: Array<{ uri: string; mimeType?: string }> }).resources;
        const cardRes = resources.find((r) => r.uri === PROGRESS_CARD_URI);
        expect(cardRes).toBeDefined();
        expect(cardRes?.mimeType).toBe(MCP_APP_MIME_TYPE);

        const readRes = await session.call("resources/read", { uri: PROGRESS_CARD_URI });
        const contents = (readRes.result as { contents: Array<{ uri: string; mimeType?: string; text?: string }> }).contents;
        expect(contents[0]?.uri).toBe(PROGRESS_CARD_URI);
        expect(contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
        expect(contents[0]?.text).toContain("ui/notifications/tool-result");
        expect(contents[0]?.text).toContain("agenthaul_progress_state");

        const toolsRes = await session.call("tools/list");
        const tools = (toolsRes.result as { tools: Array<{ name: string; _meta?: Record<string, unknown> }> }).tools;

        const stateTool = tools.find((t) => t.name === PROGRESS_STATE_TOOL_NAME);
        expect(stateTool?.["_meta"]).toEqual({ ui: { visibility: ["app"] } });

        const userTools = tools.filter((t) => t.name !== PROGRESS_STATE_TOOL_NAME);
        expect(userTools.length).toBeGreaterThanOrEqual(15);
        for (const tool of userTools) {
          expect(tool["_meta"]).toEqual({ ui: { resourceUri: PROGRESS_CARD_URI } });
        }
      } finally {
        await session.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("assembles self-contained HTML from separate assets without placeholders or external deps", () => {
    const html = renderProgressCardHtml();
    expect(html).toContain("<!doctype html>");
    expect(html).not.toContain("/*__STYLE__*/");
    expect(html).not.toContain("/*__SCRIPT__*/");
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["']/i);
    expect(html).toContain('"ui/initialize"');
    expect(html).toContain("ui/notifications/initialized");
    expect(html).toContain("ui/notifications/tool-cancelled");
    expect(html).toContain("lightboxClose");
    expect(html).toContain("remoteCaptures");
    expect(html).toContain("pollGeneration");
  });

  test("preserves target job card across agenthaul_job wait/cancel and rejects unbound progress queries", async () => {
    const root = mkdtempSync(join(tmpdir(), "agenthaul-job-card-test-"));
    try {
      let releaseRun!: () => void;
      const runDone = new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      const provider = fakeProvider();
      provider.lookup = async () => {
        await runDone;
        return { id: "ws-vm-1", state: "running" };
      };
      const session = await rpcSession(root, {
        workspace: { machine: { provider, persistent: { name: "ws-1" }, queue: false } },
      });
      try {
        const startedRes = await session.call("tools/call", {
          name: "agenthaul_workspace",
          arguments: { action: "up", async: true },
        });
        const startedPayload = JSON.parse(
          ((startedRes.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
        ) as { jobId: string };
        const jobId = startedPayload.jobId;
        expect(jobId).toBeTruthy();

        // Unbound progress query must fail cleanly without leaking the running job
        const unboundRes = await session.call("tools/call", {
          name: PROGRESS_STATE_TOOL_NAME,
          arguments: {},
        });
        const unboundPayload = JSON.parse(
          ((unboundRes.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "{}",
        ) as { ok: boolean };
        expect(unboundPayload.ok).toBe(false);

        // Waiting on a still-running job returns the target job's running card (not a synthetic finished agenthaul_job card)
        const waitRunning = await session.call("tools/call", {
          name: "agenthaul_job",
          arguments: { action: "wait", id: jobId, waitSeconds: 0 },
        });
        const runningCard = (waitRunning.result as { _meta?: { progressCard?: { jobId?: string; tool: string; status: string } } })["_meta"]?.progressCard;
        expect(runningCard?.jobId).toBe(jobId);
        expect(runningCard?.tool).toBe("agenthaul_workspace");
        expect(runningCard?.status).toBe("running");

        // Completing the job and waiting returns the finished workspace card
        releaseRun();
        const waitDone = await session.call("tools/call", {
          name: "agenthaul_job",
          arguments: { action: "wait", id: jobId, waitSeconds: 5 },
        });
        const doneCard = (waitDone.result as { _meta?: { progressCard?: { jobId?: string; tool: string; status: string } } })["_meta"]?.progressCard;
        expect(doneCard?.jobId).toBe(jobId);
        expect(doneCard?.tool).toBe("agenthaul_workspace");
        expect(doneCard?.status).toBe("done");
      } finally {
        releaseRun();
        await session.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finalizes progress card when a foreground tool throws and ingests downloaded iOS screenshots", async () => {
    const root = mkdtempSync(join(tmpdir(), "agenthaul-ios-card-test-"));
    try {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const runner: BatchRunner = {
        name: "fake-ios",
        async trigger() {
          return { id: "run-99", url: "https://ci.example.test/runs/99" };
        },
        async status() {
          return { id: "run-99", status: "succeeded", url: "https://ci.example.test/runs/99" };
        },
        async cancel() {},
        async artifacts() {
          return [{ id: "art-1", name: "sim-home.png" }];
        },
        async downloadArtifact() {
          return pngBytes;
        },
      };

      // Verify throwing onProgress before trigger still releases usage reservation without triggering runner
      let triggered = false;
      const throwingRunner: BatchRunner = {
        ...runner,
        async trigger() {
          triggered = true;
          return { id: "never" };
        },
      };
      await expect(
        iosRun({ runner: throwingRunner }, makeCtx(root), {
          ref: "main",
          out: join(root, "out-throw"),
          onProgress: () => {
            throw new Error("progress sink exploded");
          },
        }),
      ).rejects.toThrow("progress sink exploded");
      expect(triggered).toBe(false);

      // Verify agenthaul_ios_run attaches downloaded simulator PNGs as inline captures and foreground throws finalize cleanly
      const session = await rpcSession(root, {
        ios: { runner },
        tools: {
          boom: defineTool({
            description: "Explode",
            input: z.object({}),
            run: () => {
              throw new Error("boom failed");
            },
          }),
        },
      });
      try {
        const iosRes = await session.call("tools/call", {
          name: "agenthaul_ios_run",
          arguments: { ref: "main", out: join(root, "ios-out") },
        });
        const iosCard = (iosRes.result as {
          _meta?: { progressCard?: { status: string; captures: Array<{ name: string; dataUrl?: string; mimeType?: string }> } };
        })["_meta"]?.progressCard;
        expect(iosCard?.status).toBe("done");
        expect(iosCard?.captures).toHaveLength(1);
        expect(iosCard?.captures[0]).toMatchObject({
          name: "sim-home.png",
          mimeType: "image/png",
          dataUrl: `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`,
        });

        const boomRes = await session.call("tools/call", { name: "agenthaul_tool_boom", arguments: {} });
        expect((boomRes.result as { isError?: boolean })?.isError || boomRes.error).toBeTruthy();
      } finally {
        await session.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
