import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, type IosConfig } from "../src/config.js";
import { runLocal } from "../src/core/proc.js";
import { RunnerError, type RunnerStatus } from "../src/core/runner.js";
import { iosCheck, iosInit, iosRun } from "../src/presets/ios.js";
import { githubActions, type GitHubActionsOptions } from "../src/runners/github-actions.js";
import { gitRepo, tempDir } from "./helpers.js";

interface RecordedCall {
  method: string;
  url: string;
  host: string;
  path: string;
  query: Record<string, string>;
  headers: Headers;
  redirect?: RequestInit["redirect"];
  body?: unknown;
}

function makeZip(entries: Record<string, string>): Uint8Array {
  const dir = tempDir();
  const zipFile = join(dir, "out.zip");
  const script = [
    "import json, sys, zipfile",
    "entries = json.loads(sys.argv[2])",
    "with zipfile.ZipFile(sys.argv[1], 'w') as zf:",
    "    for name, content in entries.items():",
    "        zf.writestr(name, content)",
  ].join("\n");
  const r = runLocal("python3", ["-c", script, zipFile, JSON.stringify(entries)]);
  if (r.code !== 0) throw new Error(r.stderr);
  return new Uint8Array(readFileSync(zipFile));
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function fakeGitHub(
  handler: (call: RecordedCall) => Response | Promise<Response>,
  options: Omit<GitHubActionsOptions, "fetch"> = {},
) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    let body: unknown = raw;
    if (typeof raw === "string") {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      url: url.toString(),
      host: url.host,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
      body,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;

  const runner = githubActions({
    repo: "acme/mobile",
    token: "ghp_test_token_123",
    apiUrl: "https://api.github.test",
    pollIntervalMs: 1,
    discoverTimeoutMs: 200,
    ...options,
    fetch: fetchImpl,
  });

  return { calls, runner };
}

describe("github-actions runner", () => {
  test("trigger encodes env payload, passes compact inputs, and discovers matching run", async () => {
    let dispatchedRunId = "";
    let listCalls = 0;

    const { runner, calls } = fakeGitHub((call) => {
      if (call.method === "POST" && call.path === "/repos/acme/mobile/actions/workflows/agenthaul-ios.yml/dispatches") {
        const body = call.body as { ref: string; inputs: Record<string, string> };
        dispatchedRunId = body.inputs.run_id!;
        return new Response(null, { status: 204 });
      }
      if (call.method === "GET" && call.path === "/repos/acme/mobile/actions/workflows/agenthaul-ios.yml/runs") {
        listCalls++;
        if (listCalls === 1) {
          // First poll only sees an older run.
          return json({
            workflow_runs: [
              {
                id: 100,
                html_url: "https://github.com/acme/mobile/actions/runs/100",
                status: "completed",
                conclusion: "success",
                created_at: "2020-01-01T00:00:00Z",
                display_title: "agenthaul 00000000-0000-0000-0000-000000000000",
                head_branch: "feat/test",
                event: "workflow_dispatch",
              },
            ],
          });
        }
        // Second poll sees a concurrent run AND our run; exact `run_id` in `display_title` must win.
        return json({
          workflow_runs: [
            {
              id: 202,
              html_url: "https://github.com/acme/mobile/actions/runs/202",
              status: "queued",
              conclusion: null,
              created_at: new Date().toISOString(),
              display_title: "agenthaul 11111111-1111-1111-1111-111111111111",
              head_branch: "feat/test",
              event: "workflow_dispatch",
            },
            {
              id: 201,
              html_url: "https://github.com/acme/mobile/actions/runs/201",
              status: "queued",
              conclusion: null,
              created_at: new Date().toISOString(),
              display_title: `agenthaul ${dispatchedRunId}`,
              head_branch: "feat/test",
              event: "workflow_dispatch",
            },
          ],
        });
      }
      return json({ message: "unexpected" }, 500);
    });

    expect(runner.name).toBe("github-actions");
    expect(runner.defaultWorkflow).toBe("agenthaul-ios.yml");

    const triggered = await runner.trigger({
      ref: "feat/test",
      workflow: runner.defaultWorkflow!,
      env: { AGENTHAUL_MODE: "ios", AGENTHAUL_IOS_DEVICE: "iPhone 16 Pro", CUSTOM_VAR: "hello\nworld" },
      machine: "macos-15",
    });

    expect(triggered).toEqual({
      id: "201",
      url: "https://github.com/acme/mobile/actions/runs/201",
    });

    const dispatch = calls[0]!;
    expect(dispatch.headers.get("authorization")).toBe("Bearer ghp_test_token_123");
    const body = dispatch.body as { ref: string; inputs: Record<string, string> };
    expect(body.ref).toBe("feat/test");
    expect(Object.keys(body.inputs).sort()).toEqual(["machine", "payload", "run_id"]);
    expect(body.inputs.machine).toBe("macos-15");
    expect(body.inputs.run_id).toMatch(/^[0-9a-f-]{36}$/);
    const decoded = JSON.parse(Buffer.from(body.inputs.payload!, "base64").toString("utf8")) as Record<string, string>;
    expect(decoded).toEqual({
      AGENTHAUL_MODE: "ios",
      AGENTHAUL_IOS_DEVICE: "iPhone 16 Pro",
      CUSTOM_VAR: "hello\nworld",
    });

    const pollCall = calls[1]!;
    expect(pollCall.query).toEqual({
      event: "workflow_dispatch",
      branch: "feat/test",
      per_page: "10",
    });
  });

  test("trigger falls back to created_at matching when display_title omits run_id", async () => {
    const { runner } = fakeGitHub((call) => {
      if (call.method === "POST") return new Response(null, { status: 204 });
      return json({
        workflow_runs: [
          {
            id: 555,
            html_url: "https://github.com/acme/mobile/actions/runs/555",
            status: "queued",
            conclusion: null,
            created_at: new Date().toISOString(),
            display_title: "Custom Workflow Title",
            head_branch: "main",
            event: "workflow_dispatch",
          },
        ],
      });
    });

    const res = await runner.trigger({ ref: "refs/heads/main", workflow: "ci.yml", env: { A: "1" } });
    expect(res).toEqual({ id: "555", url: "https://github.com/acme/mobile/actions/runs/555" });
  });

  test("trigger rejects oversized payload with RunnerError('invalid') before calling API", async () => {
    const { runner, calls } = fakeGitHub(() => new Response(null, { status: 204 }));
    const huge = "x".repeat(50 * 1024);
    const err = await runner
      .trigger({ ref: "main", workflow: "agenthaul-ios.yml", env: { HUGE: huge } })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("invalid");
    expect((err as RunnerError).runner).toBe("github-actions");
    expect(calls).toHaveLength(0);
  });

  test("trigger times out with RunnerError('timeout') when dispatched run never appears", async () => {
    const { runner } = fakeGitHub(
      (call) => (call.method === "POST" ? new Response(null, { status: 204 }) : json({ workflow_runs: [] })),
      { pollIntervalMs: 5, discoverTimeoutMs: 20 },
    );

    const err = await runner
      .trigger({ ref: "main", workflow: "agenthaul-ios.yml", env: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("timeout");
  });

  test("status maps every GitHub Actions status and conclusion to RunnerStatus", async () => {
    const cases: Array<{ status: string; conclusion: string | null; expected: RunnerStatus; hasMessage?: boolean }> = [
      { status: "queued", conclusion: null, expected: "queued" },
      { status: "waiting", conclusion: null, expected: "queued" },
      { status: "pending", conclusion: null, expected: "queued" },
      { status: "requested", conclusion: null, expected: "queued" },
      { status: "in_progress", conclusion: null, expected: "running" },
      { status: "completed", conclusion: "success", expected: "succeeded" },
      { status: "completed", conclusion: "cancelled", expected: "cancelled", hasMessage: true },
      { status: "completed", conclusion: "timed_out", expected: "timed_out", hasMessage: true },
      { status: "completed", conclusion: "failure", expected: "failed", hasMessage: true },
      { status: "completed", conclusion: "startup_failure", expected: "failed", hasMessage: true },
      { status: "completed", conclusion: "skipped", expected: "failed", hasMessage: true },
      { status: "completed", conclusion: "stale", expected: "failed", hasMessage: true },
      { status: "completed", conclusion: "action_required", expected: "failed", hasMessage: true },
      { status: "completed", conclusion: "neutral", expected: "failed", hasMessage: true },
      { status: "completed", conclusion: null, expected: "failed" },
    ];

    for (const c of cases) {
      const { runner } = fakeGitHub(() =>
        json({
          id: 901,
          html_url: "https://github.com/acme/mobile/actions/runs/901",
          status: c.status,
          conclusion: c.conclusion,
        }),
      );
      const res = await runner.status("901");
      expect(res.id).toBe("901");
      expect(res.status).toBe(c.expected);
      expect(res.url).toBe("https://github.com/acme/mobile/actions/runs/901");
      if (c.hasMessage) {
        expect(res.message).toContain(c.conclusion!);
      } else {
        expect(res.message).toBeUndefined();
      }
    }
  });

  test("cancel succeeds on 202 and treats 404/409 as non-error", async () => {
    for (const status of [202, 404, 409]) {
      const { runner, calls } = fakeGitHub(() => new Response("", { status }));
      await expect(runner.cancel("77")).resolves.toBeUndefined();
      expect(calls[0]!.method).toBe("POST");
      expect(calls[0]!.path).toBe("/repos/acme/mobile/actions/runs/77/cancel");
    }

    const { runner: forbidden } = fakeGitHub(() => json({ message: "bad creds" }, 401));
    const err = await forbidden.cancel("77").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("auth");
  });

  test("artifacts filters expired entries and downloadArtifact drops auth header on redirect", async () => {
    const zipBytes = makeZip({ "opened.png": "PNG", "report.xml": "<ok/>" });
    const { runner, calls } = fakeGitHub((call) => {
      if (call.path === "/repos/acme/mobile/actions/runs/42/artifacts") {
        return json({
          total_count: 2,
          artifacts: [
            { id: 1001, name: "agenthaul-artifacts", size_in_bytes: zipBytes.byteLength, expired: false },
            { id: 1002, name: "old-artifacts", size_in_bytes: 50, expired: true },
          ],
        });
      }
      if (call.path === "/repos/acme/mobile/actions/artifacts/1001/zip") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://pipelines.actions.githubusercontent.test/blob/1001.zip?sig=abc" },
        });
      }
      if (call.host === "pipelines.actions.githubusercontent.test") {
        return new Response(zipBytes, { status: 200, headers: { "content-type": "application/zip" } });
      }
      return json({ message: "not found" }, 404);
    });

    const list = await runner.artifacts("42");
    expect(list).toEqual([{ id: "1001", name: "agenthaul-artifacts", sizeBytes: zipBytes.byteLength }]);

    const downloaded = await runner.downloadArtifact("42", list[0]!);
    expect(downloaded).toEqual(zipBytes);

    const apiDownload = calls.find((c) => c.path === "/repos/acme/mobile/actions/artifacts/1001/zip")!;
    expect(apiDownload.redirect).toBe("manual");
    expect(apiDownload.headers.get("authorization")).toBe("Bearer ghp_test_token_123");

    const blobDownload = calls.find((c) => c.host === "pipelines.actions.githubusercontent.test")!;
    expect(blobDownload.headers.get("authorization")).toBeNull();

    // Direct 200 download works too, and 410 Gone maps to not_found.
    const { runner: direct } = fakeGitHub((call) =>
      call.path.endsWith("/2001/zip") ? new Response(zipBytes, { status: 200 }) : json({ message: "expired" }, 410),
    );
    expect(await direct.downloadArtifact("42", { id: "2001", name: "direct" })).toEqual(zipBytes);
    const goneErr = await direct.downloadArtifact("42", { id: "2002", name: "gone" }).catch((e: unknown) => e);
    expect(goneErr).toBeInstanceOf(RunnerError);
    expect((goneErr as RunnerError).code).toBe("not_found");
  });

  test("artifacts paginates across pages", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      name: `art-${i + 1}`,
      size_in_bytes: 10,
      expired: false,
    }));
    const { runner, calls } = fakeGitHub((call) => {
      if (call.query.page === "1") return json({ total_count: 101, artifacts: page1 });
      return json({
        total_count: 101,
        artifacts: [{ id: 101, name: "art-101", size_in_bytes: 20, expired: false }],
      });
    });

    const list = await runner.artifacts("42");
    expect(list).toHaveLength(101);
    expect(list[100]).toEqual({ id: "101", name: "art-101", sizeBytes: 20 });
    expect(calls.map((c) => c.query.page)).toEqual(["1", "2"]);
  });

  test("workflowTemplate generates valid GitHub Actions YAML and decodes payload without echoing secrets", () => {
    const runner = githubActions();
    const tpl = runner.workflowTemplate!();
    expect(tpl.path).toBe(".github/workflows/agenthaul-ios.yml");
    expect(tpl.content).toContain("workflow_dispatch:");
    expect(tpl.content).toContain("runs-on: ${{ inputs.machine || 'macos-latest' }}");
    expect(tpl.content).toContain("uses: actions/checkout@v4");
    expect(tpl.content).toContain("uses: actions/upload-artifact@v4");
    expect(tpl.content).toContain("if: always()");
    expect(tpl.content).toContain("path: agenthaul-artifacts/");
    expect(tpl.content).toContain("./assets/ios-sim.sh");
    expect(tpl.content).toContain("./node_modules/@jorotodorovv/agenthaul/assets/ios-sim.sh");
    expect(tpl.content).toContain("./node_modules/agenthaul/assets/ios-sim.sh");

    const linuxTpl = runner.workflowTemplate!({ workflow: "agenthaul-check.yml", machine: "ubuntu-latest" });
    expect(linuxTpl.path).toBe(".github/workflows/agenthaul-check.yml");
    expect(linuxTpl.content).toContain("runs-on: ${{ inputs.machine || 'ubuntu-latest' }}");

    expect(() => runner.workflowTemplate!({ machine: "macos-latest; rm -rf /" })).toThrow(RunnerError);

    // Execute the embedded payload loader block from the rendered template to verify multiline + secret handling.
    const match = tpl.content.match(/- name: Load agenthaul payload[\s\S]*?run: \|\n([\s\S]*?)\n\n      - name: Run agenthaul/);
    expect(match).toBeTruthy();
    const script = match![1]!
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");

    const dir = tempDir();
    const envFile = join(dir, "github_env");
    writeFileSync(envFile, "");
    const canary = "AGENTHAUL_CANARY_PAYLOAD_SECRET_42";
    const payload = Buffer.from(
      JSON.stringify({
        AGENTHAUL_MODE: "cmd",
        AGENTHAUL_CMD: "echo line1\necho line2",
        SECRET_KEY: canary,
      }),
      "utf8",
    ).toString("base64");

    const proc = runLocal("bash", ["-c", script], {
      env: { ...process.env, AGENTHAUL_PAYLOAD: payload, GITHUB_ENV: envFile },
    });
    expect(proc.code).toBe(0);
    expect(proc.stdout.toString("utf8")).not.toContain(canary);
    expect(proc.stderr).not.toContain(canary);

    const written = readFileSync(envFile, "utf8");
    expect(written).toContain("AGENTHAUL_MODE<<AGENTHAUL_EOF_");
    expect(written).toContain("echo line1\necho line2");
    expect(written).toContain(`SECRET_KEY<<AGENTHAUL_EOF_`);
    expect(written).toContain(canary);

    // Check bash syntax of the runner script block in the generated workflow.
    const runMatch = tpl.content.match(/- name: Run agenthaul[\s\S]*?run: \|\n([\s\S]*?)\n\n      - name: Upload agenthaul artifacts/);
    expect(runMatch).toBeTruthy();
    const runScript = runMatch![1]!
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");
    expect(runLocal("bash", ["-n"], { input: runScript }).code).toBe(0);
  });

  test("maps HTTP errors, rejects malformed JSON with Zod error, and never leaks canary token", async () => {
    const canary = "ghp_AGENTHAUL_CANARY_TOKEN_987654321";

    // Malformed / unexpected JSON schema
    const { runner: badSchema } = fakeGitHub(() => json({ unexpected: true }), { token: canary });
    const schemaErr = await badSchema.status("1").catch((e: unknown) => e);
    expect(schemaErr).toBeInstanceOf(RunnerError);
    expect((schemaErr as RunnerError).code).toBe("provider");
    expect((schemaErr as RunnerError).message).toMatch(/Invalid GitHub/);
    expect((schemaErr as RunnerError).message).not.toContain(canary);

    // Auth error where upstream echoes the token in the body — canary must be redacted.
    const { runner: authEcho } = fakeGitHub(
      () => new Response(`Bad credentials for token ${canary}`, { status: 401 }),
      { token: canary },
    );
    const authErr = await authEcho.status("1").catch((e: unknown) => e);
    expect(authErr).toBeInstanceOf(RunnerError);
    expect((authErr as RunnerError).code).toBe("auth");
    expect((authErr as RunnerError).message).not.toContain(canary);

    // Rate-limit 403 and 429 map to quota; plain 403 maps to auth.
    const { runner: rateLimited } = fakeGitHub(
      () => json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" }),
      { token: canary },
    );
    const quotaErr = await rateLimited.status("1").catch((e: unknown) => e);
    expect(quotaErr).toBeInstanceOf(RunnerError);
    expect((quotaErr as RunnerError).code).toBe("quota");

    const { runner: tooMany } = fakeGitHub(() => json({ message: "Slow down" }, 429), { token: canary });
    const tooManyErr = await tooMany.status("1").catch((e: unknown) => e);
    expect(tooManyErr).toBeInstanceOf(RunnerError);
    expect((tooManyErr as RunnerError).code).toBe("quota");

    const { runner: denied } = fakeGitHub(() => json({ message: "Resource not accessible by integration" }, 403), {
      token: canary,
    });
    const deniedErr = await denied.status("1").catch((e: unknown) => e);
    expect(deniedErr).toBeInstanceOf(RunnerError);
    expect((deniedErr as RunnerError).code).toBe("auth");

    // 404 maps to not_found.
    const { runner: missing } = fakeGitHub(() => json({ message: "Not Found" }, 404), { token: canary });
    const notFoundErr = await missing.status("999").catch((e: unknown) => e);
    expect(notFoundErr).toBeInstanceOf(RunnerError);
    expect((notFoundErr as RunnerError).code).toBe("not_found");

    // 422 maps to invalid.
    const { runner: invalid } = fakeGitHub(() => json({ message: "Workflow does not have workflow_dispatch" }, 422), {
      token: canary,
    });
    const invalidErr = await invalid
      .trigger({ ref: "main", workflow: "agenthaul-ios.yml", env: {} })
      .catch((e: unknown) => e);
    expect(invalidErr).toBeInstanceOf(RunnerError);
    expect((invalidErr as RunnerError).code).toBe("invalid");
  });

  test("end-to-end iosRun and iosCheck integration with mocked githubActions()", async () => {
    const dispatched: Array<{ ref: string; machine: string; env: Record<string, string> }> = [];
    let nextRunId = 500;
    const statusPolls = new Map<string, number>();
    const runMeta = new Map<string, { title: string; branch: string; mode: string }>();

    const iosZip = makeZip({ "opened.png": "PNGDATA", "final.png": "PNGDATA2", "report.xml": "<testsuite/>" });
    const cmdZip = makeZip({ "command.log": ":: lint ::\nlint ok\n" });

    const { runner } = fakeGitHub((call) => {
      if (call.method === "POST" && call.path.endsWith("/dispatches")) {
        const body = call.body as { ref: string; inputs: { run_id: string; machine: string; payload: string } };
        const env = JSON.parse(Buffer.from(body.inputs.payload, "base64").toString("utf8")) as Record<string, string>;
        dispatched.push({ ref: body.ref, machine: body.inputs.machine, env });
        const id = String(++nextRunId);
        runMeta.set(id, {
          title: `agenthaul ${body.inputs.run_id}`,
          branch: body.ref,
          mode: env.AGENTHAUL_MODE ?? "ios",
        });
        return new Response(null, { status: 204 });
      }
      if (call.method === "GET" && call.path.endsWith("/runs")) {
        const workflow_runs = [...runMeta.entries()].map(([id, meta]) => ({
          id: Number(id),
          html_url: `https://github.com/acme/mobile/actions/runs/${id}`,
          status: "queued",
          conclusion: null,
          created_at: new Date().toISOString(),
          display_title: meta.title,
          head_branch: meta.branch,
          event: "workflow_dispatch",
        }));
        return json({ workflow_runs });
      }
      const statusMatch = call.path.match(/\/actions\/runs\/(\d+)$/);
      if (call.method === "GET" && statusMatch) {
        const id = statusMatch[1]!;
        const count = (statusPolls.get(id) ?? 0) + 1;
        statusPolls.set(id, count);
        return json({
          id: Number(id),
          html_url: `https://github.com/acme/mobile/actions/runs/${id}`,
          status: count === 1 ? "in_progress" : "completed",
          conclusion: count === 1 ? null : "success",
        });
      }
      const artListMatch = call.path.match(/\/actions\/runs\/(\d+)\/artifacts$/);
      if (call.method === "GET" && artListMatch) {
        const id = artListMatch[1]!;
        const mode = runMeta.get(id)?.mode ?? "ios";
        return json({
          total_count: 1,
          artifacts: [
            {
              id: mode === "ios" ? 7001 : 7002,
              name: "agenthaul-artifacts",
              size_in_bytes: mode === "ios" ? iosZip.byteLength : cmdZip.byteLength,
              expired: false,
            },
          ],
        });
      }
      if (call.path === "/repos/acme/mobile/actions/artifacts/7001/zip") {
        return new Response(null, { status: 302, headers: { location: "https://storage.test/ios.zip" } });
      }
      if (call.path === "/repos/acme/mobile/actions/artifacts/7002/zip") {
        return new Response(null, { status: 302, headers: { location: "https://storage.test/cmd.zip" } });
      }
      if (call.url === "https://storage.test/ios.zip") {
        return new Response(iosZip, { status: 200 });
      }
      if (call.url === "https://storage.test/cmd.zip") {
        return new Response(cmdZip, { status: 200 });
      }
      return json({ message: `unhandled ${call.method} ${call.url}` }, 404);
    });

    const repo = gitRepo({ "package.json": "{}" }, { ".env.local": "PUBLIC_URL=https://app.test\nSECRET_LOCAL=hidden\n" });
    const ctx = makeCtx(repo);
    const config: IosConfig = {
      runner,
      device: "iPhone 16",
      setup: "bun install --frozen-lockfile",
      expoGo: { sdk: () => "58" },
      maestro: { dir: ".maestro", appId: "host.exp.Exponent" },
      checks: { lint: "bun run lint", test: "bun test" },
      forwardEnv: ["PUBLIC_URL"],
    };

    // iosInit writes .github/workflows/agenthaul-ios.yml
    const init = iosInit(config, ctx);
    expect(init.written).toEqual([".github/workflows/agenthaul-ios.yml"]);

    // iosRun runs on macos-latest, isolates secrets, and downloads screenshots
    const iosOut = tempDir();
    const runRes = await iosRun(config, ctx, { ref: "main", url: "exp://u.expo.dev/123", out: iosOut, pollMs: 1 });
    expect(runRes.ok).toBe(true);
    expect(runRes.runner).toBe("github-actions");
    expect(runRes.status).toBe("succeeded");
    expect(runRes.screenshots.map((f) => f.slice(iosOut.length + 1))).toEqual(["final.png", "opened.png"]);
    expect(dispatched[0]!.machine).toBe("macos-latest");
    expect(dispatched[0]!.env.AGENTHAUL_MODE).toBe("ios");
    expect(dispatched[0]!.env.AGENTHAUL_IOS_DEVICE).toBe("iPhone 16");
    expect(dispatched[0]!.env.AGENTHAUL_IOS_EXPO_SDK).toBe("58");
    expect(dispatched[0]!.env.AGENTHAUL_IOS_OPEN_URL).toBe("exp://u.expo.dev/123");
    expect(dispatched[0]!.env.PUBLIC_URL).toBe("https://app.test");
    expect(dispatched[0]!.env.SECRET_LOCAL).toBeUndefined();

    // iosCheck runs cmd mode with ubuntu-latest machine override and downloads command.log
    const checkOut = tempDir();
    const checkRes = await iosCheck(config, ctx, ["lint"], {
      ref: "main",
      machine: "ubuntu-latest",
      out: checkOut,
      pollMs: 1,
    });
    expect(checkRes.ok).toBe(true);
    expect(dispatched[1]!.machine).toBe("ubuntu-latest");
    expect(dispatched[1]!.env.AGENTHAUL_MODE).toBe("cmd");
    expect(dispatched[1]!.env.AGENTHAUL_CMD).toContain("bun run lint");
    expect(dispatched[1]!.env.AGENTHAUL_CMD).not.toContain("bun test");
    expect(readFileSync(join(checkOut, "command.log"), "utf8")).toContain("lint ok");
  });
});
