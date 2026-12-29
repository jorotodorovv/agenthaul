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
              { action: "open", url: "https://example.test/auth?token=secret-token" },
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

      // Sensitive values and URL query params must never appear in progress labels
      const allLabels = [...stepEvents.map((e) => e.label), ...progressLines].join("\n");
      expect(allLabels).toContain("open https://example.test/auth");
      expect(allLabels).not.toContain("secret-token");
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
  });
});
