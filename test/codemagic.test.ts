import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, type IosConfig } from "../src/config.js";
import { RunnerError, type RunnerStatus } from "../src/core/runner.js";
import { iosCheck, iosInit, iosRun } from "../src/presets/ios.js";
import { codemagic, mapCodemagicStatus, type CodemagicOptions } from "../src/runners/codemagic.js";
import { gitRepo, tempDir } from "./helpers.js";

interface Call {
  method: string;
  url: string;
  path: string;
  headers: Headers;
  body?: unknown;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function fakeCodemagic(
  routes: Record<string, (call: Call) => Response | Promise<Response>>,
  options: Partial<CodemagicOptions> = {},
) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl);
    const headers = new Headers(init?.headers);
    const rawBody = init?.body;
    const body = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
    const call: Call = {
      method: init?.method ?? "GET",
      url: rawUrl,
      path: url.pathname,
      headers,
      body,
    };
    calls.push(call);
    const exact = routes[`${call.method} ${rawUrl}`] ?? routes[`${call.method} ${call.path}`];
    if (!exact) return json({ error: "not found" }, 404);
    return exact(call);
  }) as typeof fetch;

  const runner = codemagic({
    appId: "app-123",
    apiToken: "cm-test-token",
    apiUrl: "https://api.codemagic.test",
    fetch: fetchImpl,
    ...options,
  });

  return { calls, runner };
}

describe("codemagic runner", () => {
  test("trigger sends x-auth-token and expected payload, parses build_id/_id/id and URL", async () => {
    const { calls, runner } = fakeCodemagic({
      "POST /api/v3/apps/app-123/builds": () => json({ build_id: "b-1" }),
    });

    expect(runner.name).toBe("codemagic");
    expect(runner.defaultWorkflow).toBe("agenthaul-ios");

    const res = await runner.trigger({
      ref: "feat/demo",
      workflow: "agenthaul-ios",
      env: { AGENTHAUL_MODE: "ios", AGENTHAUL_IOS_DEVICE: "iPhone 16" },
    });

    expect(res).toEqual({
      id: "b-1",
      url: "https://codemagic.io/app/app-123/build/b-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get("x-auth-token")).toBe("cm-test-token");
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
    expect(calls[0]!.body).toEqual({
      workflow_id: "agenthaul-ios",
      branch: "feat/demo",
      instance_type: "mac_mini_m2",
      environment: {
        variables: {
          AGENTHAUL_MODE: "ios",
          AGENTHAUL_IOS_DEVICE: "iPhone 16",
        },
      },
    });

    // Supports machine override, `_id`, `id`, and explicit build URL.
    const { calls: calls2, runner: runner2 } = fakeCodemagic(
      {
        "POST /api/v3/apps/app-123/builds": () =>
          json({ _id: "b-2", web_url: "https://codemagic.io/custom/b-2" }),
      },
      { workflow: "custom-wf", instanceType: "linux_x2" },
    );
    expect(runner2.defaultWorkflow).toBe("custom-wf");
    const res2 = await runner2.trigger({
      ref: "main",
      workflow: "custom-wf",
      machine: "mac_mini_m2",
      env: { AGENTHAUL_MODE: "cmd" },
    });
    expect(res2).toEqual({ id: "b-2", url: "https://codemagic.io/custom/b-2" });
    expect((calls2[0]!.body as Record<string, unknown>).instance_type).toBe("mac_mini_m2");

    const { runner: runner3 } = fakeCodemagic({
      "POST /api/v3/apps/app-123/builds": () => json({ id: "b-3" }),
    });
    expect(await runner3.trigger({ ref: "main", workflow: "wf", env: {} })).toEqual({
      id: "b-3",
      url: "https://codemagic.io/app/app-123/build/b-3",
    });
  });

  test("status maps all Codemagic build states cleanly", async () => {
    const cases: Array<[string, RunnerStatus]> = [
      ["queued", "queued"],
      ["preparing", "queued"],
      ["fetching", "queued"],
      ["publishing_wait", "queued"],
      ["building", "running"],
      ["running", "running"],
      ["testing", "running"],
      ["publishing", "running"],
      ["finishing", "running"],
      ["finished", "succeeded"],
      ["canceled", "cancelled"],
      ["cancelled", "cancelled"],
      ["timeout", "timed_out"],
      ["timed_out", "timed_out"],
      ["failed", "failed"],
      ["warning", "failed"],
    ];

    for (const [raw, expected] of cases) {
      expect(mapCodemagicStatus(raw)).toBe(expected);
      const { runner } = fakeCodemagic({
        "GET /api/v3/builds/b-state": () =>
          json({ build: { _id: "b-state", status: raw, message: `msg:${raw}` } }),
      });
      const st = await runner.status("b-state");
      expect(st).toEqual({
        id: "b-state",
        status: expected,
        url: "https://codemagic.io/app/app-123/build/b-state",
        message: `msg:${raw}`,
      });
    }
  });

  test("cancel succeeds on 200, 404, and 409 already-completed builds", async () => {
    for (const status of [200, 404, 409]) {
      const { calls, runner } = fakeCodemagic({
        "POST /api/v3/builds/b-1/cancel": () => json({ message: "done" }, status),
      });
      await expect(runner.cancel("b-1")).resolves.toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.headers.get("x-auth-token")).toBe("cm-test-token");
    }
  });

  test("artifacts and downloadArtifact fetch signed URL without forwarding x-auth-token", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const signedUrl = "https://storage.googleapis.com/cm-artifacts/b-1/final.png?Signature=abc123";
    const { calls, runner } = fakeCodemagic({
      "GET /api/v3/builds/b-1": () =>
        json({
          id: "b-1",
          status: "finished",
          artifacts: [
            { id: "art-1", name: "final.png", size: 7 },
            { artifact_id: "art-2", name: "report.xml", size_bytes: 42 },
          ],
        }),
      "GET /api/v3/artifacts/art-1/download-url": () => json({ url: signedUrl }),
      [`GET ${signedUrl}`]: () => new Response(payload, { status: 200 }),
    });

    const list = await runner.artifacts("b-1");
    expect(list).toEqual([
      { id: "art-1", name: "final.png", sizeBytes: 7 },
      { id: "art-2", name: "report.xml", sizeBytes: 42 },
    ]);

    const bytes = await runner.downloadArtifact("b-1", list[0]!);
    expect([...bytes]).toEqual([...payload]);

    const downloadUrlCall = calls.find((c) => c.path === "/api/v3/artifacts/art-1/download-url")!;
    expect(downloadUrlCall.headers.get("x-auth-token")).toBe("cm-test-token");

    const signedCall = calls.find((c) => c.url === signedUrl)!;
    expect(signedCall.headers.get("x-auth-token")).toBeNull();
    expect(signedCall.headers.get("authorization")).toBeNull();
  });

  test("workflowTemplate generates valid codemagic.yaml for macOS and Linux", () => {
    const runner = codemagic();
    const mac = runner.workflowTemplate!();
    expect(mac.path).toBe("codemagic.yaml");
    expect(mac.content).toContain("workflows:");
    expect(mac.content).toContain("  agenthaul-ios:");
    expect(mac.content).toContain("instance_type: mac_mini_m2");
    expect(mac.content).toContain("xcode: latest");
    expect(mac.content).toContain("./assets/ios-sim.sh");
    expect(mac.content).toContain("./node_modules/agenthaul/assets/ios-sim.sh");
    expect(mac.content).toContain("./node_modules/@jorotodorovv/agenthaul/assets/ios-sim.sh");
    expect(mac.content).toContain("    artifacts:\n      - agenthaul-artifacts/**");

    const linux = runner.workflowTemplate!({ workflow: "agenthaul-checks", machine: "linux_x2" });
    expect(linux.path).toBe("codemagic.yaml");
    expect(linux.content).toContain("  agenthaul-checks:");
    expect(linux.content).toContain("instance_type: linux_x2");
    expect(linux.content).not.toContain("xcode: latest");
  });

  test("validates missing appId (invalid) and apiToken (auth) with clear RunnerError", async () => {
    const savedApp = process.env.CODEMAGIC_APP_ID;
    const savedToken = process.env.CODEMAGIC_API_TOKEN;
    delete process.env.CODEMAGIC_APP_ID;
    delete process.env.CODEMAGIC_API_TOKEN;
    try {
      const noApp = codemagic({ apiToken: "tok", fetch: (async () => json({})) as unknown as typeof fetch });
      const errApp = await noApp.trigger({ ref: "main", workflow: "wf", env: {} }).catch((e: unknown) => e);
      expect(errApp).toBeInstanceOf(RunnerError);
      expect((errApp as RunnerError).code).toBe("invalid");
      expect((errApp as RunnerError).runner).toBe("codemagic");
      expect((errApp as RunnerError).message).toContain("CODEMAGIC_APP_ID");

      const noToken = codemagic({ appId: "app-1", fetch: (async () => json({})) as unknown as typeof fetch });
      const errTok = await noToken.trigger({ ref: "main", workflow: "wf", env: {} }).catch((e: unknown) => e);
      expect(errTok).toBeInstanceOf(RunnerError);
      expect((errTok as RunnerError).code).toBe("auth");
      expect((errTok as RunnerError).runner).toBe("codemagic");
      expect((errTok as RunnerError).message).toContain("CODEMAGIC_API_TOKEN");

      const errStatus = await noToken.status("b-1").catch((e: unknown) => e);
      expect(errStatus).toBeInstanceOf(RunnerError);
      expect((errStatus as RunnerError).code).toBe("auth");
    } finally {
      if (savedApp !== undefined) process.env.CODEMAGIC_APP_ID = savedApp;
      if (savedToken !== undefined) process.env.CODEMAGIC_API_TOKEN = savedToken;
    }
  });

  test("maps HTTP 401/403, 404, 429, and 5xx to typed RunnerError codes", async () => {
    const cases: Array<[number, RunnerError["code"]]> = [
      [401, "auth"],
      [403, "auth"],
      [404, "not_found"],
      [429, "quota"],
      [500, "provider"],
      [503, "provider"],
    ];
    for (const [httpStatus, code] of cases) {
      const { runner } = fakeCodemagic({
        "GET /api/v3/builds/b-err": () => json({ message: `http ${httpStatus}` }, httpStatus),
      });
      const err = await runner.status("b-err").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RunnerError);
      expect((err as RunnerError).code).toBe(code);
      expect((err as RunnerError).runner).toBe("codemagic");
    }
  });

  test("rejects malformed JSON and schema mismatches with clear errors", async () => {
    const badJson = fakeCodemagic({
      "GET /api/v3/builds/b-bad": () => new Response("not-json{", { status: 200 }),
    });
    const err1 = await badJson.runner.status("b-bad").catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(RunnerError);
    expect((err1 as RunnerError).code).toBe("provider");
    expect((err1 as RunnerError).message).toContain("Invalid Codemagic");

    const badShape = fakeCodemagic({
      "POST /api/v3/apps/app-123/builds": () => json({ unexpected: true }),
    });
    const err2 = await badShape.runner.trigger({ ref: "main", workflow: "wf", env: {} }).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(RunnerError);
    expect((err2 as RunnerError).code).toBe("provider");
    expect((err2 as RunnerError).message).toContain("Invalid Codemagic");

    const badDownloadUrl = fakeCodemagic({
      "GET /api/v3/artifacts/art-1/download-url": () => json({ url: "not-a-url" }),
    });
    const err3 = await badDownloadUrl.runner
      .downloadArtifact("b-1", { id: "art-1", name: "final.png" })
      .catch((e: unknown) => e);
    expect(err3).toBeInstanceOf(RunnerError);
    expect((err3 as RunnerError).message).toContain("Invalid Codemagic");
  });

  test("canary API token never leaks into thrown error messages or causes", async () => {
    const canary = "CODEMAGIC_CANARY_TOKEN_SECRET_42";

    // Even if server echoes the token in an HTTP error body:
    const echoed = codemagic({
      appId: "app-123",
      apiToken: canary,
      apiUrl: "https://api.codemagic.test",
      fetch: (async () => json({ error: `bad token ${canary}` }, 401)) as unknown as typeof fetch,
    });
    const err1 = await echoed.status("b-1").catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(RunnerError);
    expect((err1 as RunnerError).code).toBe("auth");
    expect((err1 as RunnerError).message).not.toContain(canary);

    // Even if fetch rejects with an error containing the token:
    const networkErr = codemagic({
      appId: "app-123",
      apiToken: canary,
      apiUrl: "https://api.codemagic.test",
      fetch: (async () => {
        throw new Error(`socket failure with header ${canary}`);
      }) as unknown as typeof fetch,
    });
    const err2 = await networkErr.status("b-1").catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(RunnerError);
    expect((err2 as RunnerError).message).not.toContain(canary);
    expect(String((err2 as RunnerError).cause ?? "")).not.toContain(canary);
  });
});

describe("codemagic end-to-end with ios preset", () => {
  test("iosRun and iosCheck execute full trigger -> poll -> artifact download flow", async () => {
    const repo = gitRepo(
      { "package.json": "{}" },
      { ".env.local": "PUBLIC_FLAG=1\nLOCAL_SECRET=CANARY_DO_NOT_FORWARD\n" },
    );
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const signedShotUrl = "https://storage.codemagic.test/builds/b-ios/final.png?token=exp";
    const signedLogUrl = "https://storage.codemagic.test/builds/b-chk/command.log?token=exp";

    let iosPolls = 0;
    let checkPolls = 0;
    const { calls, runner } = fakeCodemagic({
      "POST /api/v3/apps/app-123/builds": (call) => {
        const body = call.body as { environment: { variables: Record<string, string> } };
        const id = body.environment.variables.AGENTHAUL_MODE === "ios" ? "b-ios" : "b-chk";
        return json({ build_id: id });
      },
      "GET /api/v3/builds/b-ios": () => {
        iosPolls++;
        if (iosPolls === 1) return json({ id: "b-ios", status: "preparing" });
        if (iosPolls === 2) return json({ id: "b-ios", status: "testing" });
        return json({
          id: "b-ios",
          status: "finished",
          artifacts: [{ id: "art-shot", name: "final.png", size: pngBytes.length }],
        });
      },
      "GET /api/v3/artifacts/art-shot/download-url": () => json({ url: signedShotUrl }),
      [`GET ${signedShotUrl}`]: () => new Response(pngBytes, { status: 200 }),
      "GET /api/v3/builds/b-chk": () => {
        checkPolls++;
        if (checkPolls === 1) return json({ id: "b-chk", status: "building" });
        return json({
          id: "b-chk",
          status: "finished",
          artifacts: [{ artifact_id: "art-log", name: "command.log", size: 8 }],
        });
      },
      "GET /api/v3/artifacts/art-log/download-url": () => json({ url: signedLogUrl }),
      [`GET ${signedLogUrl}`]: () => new Response("all ok!\n", { status: 200 }),
    });

    const config: IosConfig = {
      runner,
      device: "iPhone 16 Pro",
      setup: "bun install --frozen-lockfile",
      expoGo: { sdk: () => "58" },
      maestro: { dir: ".maestro" },
      checks: { typecheck: "bun run typecheck", test: "bun test" },
      forwardEnv: ["PUBLIC_FLAG"],
    };

    const iosOut = tempDir();
    const runResult = await iosRun(config, makeCtx(repo), {
      ref: "main",
      url: "exp://u.expo.dev/example",
      out: iosOut,
      pollMs: 5,
    });
    expect(runResult.ok).toBe(true);
    expect(runResult.runner).toBe("codemagic");
    expect(runResult.id).toBe("b-ios");
    expect(runResult.url).toBe("https://codemagic.io/app/app-123/build/b-ios");
    expect(runResult.screenshots).toEqual([join(iosOut, "final.png")]);
    expect([...readFileSync(runResult.screenshots[0]!)]).toEqual([...pngBytes]);

    const iosTriggerBody = calls[0]!.body as {
      workflow_id: string;
      branch: string;
      instance_type: string;
      environment: { variables: Record<string, string> };
    };
    expect(iosTriggerBody.workflow_id).toBe("agenthaul-ios");
    expect(iosTriggerBody.branch).toBe("main");
    expect(iosTriggerBody.instance_type).toBe("mac_mini_m2");
    expect(iosTriggerBody.environment.variables.AGENTHAUL_MODE).toBe("ios");
    expect(iosTriggerBody.environment.variables.AGENTHAUL_IOS_DEVICE).toBe("iPhone 16 Pro");
    expect(iosTriggerBody.environment.variables.PUBLIC_FLAG).toBe("1");
    expect(iosTriggerBody.environment.variables.LOCAL_SECRET).toBeUndefined();

    const checkOut = tempDir();
    const checkResult = await iosCheck(config, makeCtx(repo), ["typecheck"], {
      ref: "main",
      machine: "linux_x2",
      out: checkOut,
      pollMs: 5,
    });
    expect(checkResult.ok).toBe(true);
    expect(checkResult.id).toBe("b-chk");
    expect(checkResult.files).toEqual([join(checkOut, "command.log")]);
    expect(readFileSync(checkResult.files[0]!, "utf8")).toBe("all ok!\n");

    const checkTrigger = calls.find(
      (c) =>
        c.method === "POST" &&
        c.path === "/api/v3/apps/app-123/builds" &&
        (c.body as { instance_type?: string }).instance_type === "linux_x2",
    )!;
    expect((checkTrigger.body as { environment: { variables: Record<string, string> } }).environment.variables.AGENTHAUL_MODE).toBe("cmd");
    expect((checkTrigger.body as { environment: { variables: Record<string, string> } }).environment.variables.AGENTHAUL_CMD).toContain(
      "bun run typecheck",
    );

    // iosInit writes codemagic.yaml
    const initRes = iosInit(config, makeCtx(repo));
    expect(initRes.written).toEqual(["codemagic.yaml"]);
    expect(existsSync(join(repo, "codemagic.yaml"))).toBe(true);
  });
});
