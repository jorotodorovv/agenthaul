import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, validateConfig, type IosConfig } from "../src/config.js";
import { git, runLocal } from "../src/core/proc.js";
import {
  extractArtifact,
  isTerminalStatus,
  RunnerError,
  waitForRun,
  withTempBranch,
  type BatchRunner,
  type RunStatus,
  type RunnerArtifact,
  type TriggerInput,
} from "../src/core/runner.js";
import { listActiveSessions, openLedger, readUsageLedger, summarizeUsage, withUsageLedger, withUsagePolicy } from "../src/core/usage.js";
import { iosCheck, iosExec, iosInit, iosRun, pickRunner } from "../src/presets/ios.js";
import { gitRepo, tempDir } from "./helpers.js";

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

function fakeRunner(overrides: Partial<BatchRunner> = {}): BatchRunner & {
  triggers: TriggerInput[];
  cancelled: string[];
} {
  const triggers: TriggerInput[] = [];
  const cancelled: string[] = [];
  let polls = 0;
  return {
    name: "fake-ci",
    defaultWorkflow: "agenthaul-ios.yml",
    triggers,
    cancelled,
    async trigger(input) {
      triggers.push(input);
      return { id: "run-1", url: "https://ci.example/runs/1" };
    },
    async status(id) {
      polls++;
      return {
        id,
        status: polls === 1 ? "running" : "succeeded",
        url: "https://ci.example/runs/1",
      };
    },
    async cancel(id) {
      cancelled.push(id);
    },
    async artifacts() {
      return [{ id: "art-1", name: "agenthaul-ios-artifacts" }];
    },
    async downloadArtifact() {
      return makeZip({ "opened.png": "PNGDATA", "report.xml": "<testsuite/>" });
    },
    workflowTemplate() {
      return { path: ".fake-ci/ios.yml", content: "name: ios\n" };
    },
    ...overrides,
  };
}

describe("runner core", () => {
  test("isTerminalStatus classifies statuses", () => {
    expect(isTerminalStatus("queued")).toBe(false);
    expect(isTerminalStatus("running")).toBe(false);
    expect(isTerminalStatus("succeeded")).toBe(true);
    expect(isTerminalStatus("failed")).toBe(true);
    expect(isTerminalStatus("cancelled")).toBe(true);
    expect(isTerminalStatus("timed_out")).toBe(true);
  });

  test("waitForRun polls until terminal and cancels on timeout", async () => {
    const r = fakeRunner();
    const seen: RunStatus["status"][] = [];
    const done = await waitForRun(r, "run-1", { pollMs: 10, handleSignals: false, onStatus: (s) => seen.push(s.status) });
    expect(done.status).toBe("succeeded");
    expect(seen).toEqual(["running", "succeeded"]);

    const stuck = fakeRunner({
      async status(id) {
        return { id, status: "running" };
      },
    });
    const timed = await waitForRun(stuck, "run-2", { timeoutMs: 25, pollMs: 5, handleSignals: false });
    expect(timed.status).toBe("timed_out");
    expect(stuck.cancelled).toEqual(["run-2"]);
  });

  test("extractArtifact unpacks zip, tgz, and raw files while rejecting path traversal", () => {
    const outZip = tempDir();
    const zipFiles = extractArtifact(makeZip({ "shots/home.png": "abc", "report.xml": "<ok/>" }), outZip, "artifacts");
    expect(zipFiles.map((f) => f.slice(outZip.length + 1))).toEqual(["report.xml", "shots/home.png"]);

    const outRaw = tempDir();
    const rawFiles = extractArtifact(new TextEncoder().encode("hello"), outRaw, "build.log");
    expect(rawFiles).toEqual([join(outRaw, "build.log")]);
    expect(readFileSync(join(outRaw, "build.log"), "utf8")).toBe("hello");

    const badZip = makeZip({ "../escape.txt": "nope" });
    expect(() => extractArtifact(badZip, tempDir(), "bad.zip")).toThrow(/unsafe zip entry/);
  });

  test("withTempBranch reuses clean pushed branch and pushes filtered snapshot for dirty trees", async () => {
    const bare = tempDir();
    git(bare, ["init", "--bare"]);
    const repo = gitRepo({ "app.ts": "export const x = 1;\n" }, { ".env.local": "SECRET=CANARY_DO_NOT_PUSH\n" });
    git(repo, ["remote", "add", "origin", bare]);
    const branch = git(repo, ["symbolic-ref", "--short", "HEAD"]).trim();
    git(repo, ["push", "-u", "origin", branch]);

    // Clean and pushed (even with untracked .env.local): reuses branch without pushing a temp ref.
    let reusedRef = "";
    let wasTemp = true;
    await withTempBranch(repo, {}, async (ref, temp) => {
      reusedRef = ref;
      wasTemp = temp;
    });
    expect(reusedRef).toBe(branch);
    expect(wasTemp).toBe(false);

    // Dirty edit: pushes a temporary snapshot without .env.local and deletes the remote ref afterwards.
    writeFileSync(join(repo, "app.ts"), "export const x = 2;\n");
    writeFileSync(join(repo, "new-file.ts"), "export const y = 3;\n");
    let snapRef = "";
    let remoteFiles: string[] = [];
    await withTempBranch(repo, {}, async (ref, temp) => {
      snapRef = ref;
      expect(temp).toBe(true);
      expect(ref).toMatch(/^agenthaul\/tmp\//);
      remoteFiles = git(bare, ["ls-tree", "-r", "--name-only", ref]).trim().split("\n");
    });
    expect(remoteFiles).toContain("app.ts");
    expect(remoteFiles).toContain("new-file.ts");
    expect(remoteFiles).not.toContain(".env.local");
    // Remote temp ref must be deleted in finally.
    expect(git(bare, ["rev-parse", "--verify", `refs/heads/${snapRef}`], { allowFail: true }).trim()).toBe("");
  });
});

describe("ios preset", () => {
  test("validateConfig accepts ios runner/runners and rejects missing runner", () => {
    const r = fakeRunner();
    expect(() => validateConfig({ ios: { runner: r, device: "iPhone 16" } }, "ok.ts")).not.toThrow();
    expect(() => validateConfig({ ios: { runners: { gha: r }, defaultRunner: "gha" } }, "ok.ts")).not.toThrow();
    expect(() => validateConfig({ ios: { device: "iPhone 16" } }, "bad.ts")).toThrow(/ios config needs runner or runners/);
  });

  test("pickRunner resolves single or named runners", () => {
    const gha = fakeRunner({ name: "github-actions" });
    const cm = fakeRunner({ name: "codemagic" });
    expect(pickRunner({ runner: gha })).toBe(gha);
    expect(pickRunner({ runners: { gha, cm }, defaultRunner: "cm" })).toBe(cm);
    expect(pickRunner({ runners: { gha, cm } }, "gha")).toBe(gha);
    expect(() => pickRunner({ runners: { gha } }, "nope")).toThrow(/Unknown iOS runner: nope/);
  });

  test("iosRun triggers workflow with iOS env, isolates secrets, and extracts screenshots", async () => {
    const repo = gitRepo({ "package.json": "{}" }, { ".env.local": "ALLOWED=yes\nHIDDEN=no\n" });
    const runner = fakeRunner();
    const out = tempDir();
    const config: IosConfig = {
      runner,
      device: "iPhone 16 Pro",
      setup: "bun install --frozen-lockfile",
      expoGo: { sdk: () => "58" },
      maestro: { dir: ".maestro", appId: "host.exp.Exponent", env: () => ({ FLOW_VAR: "hello" }) },
      forwardEnv: ["ALLOWED"],
    };

    const res = await iosRun(config, makeCtx(repo), { ref: "main", url: "exp://example", out, pollMs: 5 });
    expect(res.ok).toBe(true);
    expect(res.screenshots.length).toBe(1);
    expect(res.screenshots[0]).toEndWith("opened.png");
    expect(runner.triggers).toHaveLength(1);
    const env = runner.triggers[0]!.env;
    expect(env.AGENTHAUL_MODE).toBe("ios");
    expect(env.AGENTHAUL_IOS_DEVICE).toBe("iPhone 16 Pro");
    expect(env.AGENTHAUL_IOS_EXPO_SDK).toBe("58");
    expect(env.AGENTHAUL_IOS_OPEN_URL).toBe("exp://example");
    expect(env.AGENTHAUL_MAESTRO_TARGET).toBe(".maestro");
    expect(env.ALLOWED).toBeUndefined();
    expect(env.HIDDEN).toBeUndefined();
    expect(runner.triggers[0]!.secretEnv).toEqual({ ALLOWED: "yes" });
    expect(JSON.parse(Buffer.from(env.AGENTHAUL_MAESTRO_ENV_B64!, "base64").toString("utf8"))).toEqual({
      FLOW_VAR: "hello",
    });
  });

  test("routes secret-bearing ios.env, iosExec env, and maestro.env entries into secretEnv", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const runner = fakeRunner();
    const leakedToken = "ghp_123456789012345678901234567890123456";
    const smuggledB64 = Buffer.from(JSON.stringify({ API_SECRET: "hidden-val" }), "utf8").toString("base64");

    const runConfig: IosConfig = {
      runner,
      env: {
        APP_MODE: "staging",
        MY_API_TOKEN: "tok-val",
        CUSTOM_VALUE: leakedToken,
        AGENTHAUL_MAESTRO_ENV_B64: smuggledB64,
      },
      maestro: {
        dir: ".maestro",
        env: () => ({ FLOW_LABEL: "home", FLOW_PASSWORD: "secret-password" }),
      },
    };
    await iosRun(runConfig, makeCtx(repo), { ref: "main", out: tempDir(), pollMs: 5 });
    const trigger1 = runner.triggers[0]!;
    expect(trigger1.env.APP_MODE).toBe("staging");
    expect(trigger1.env.MY_API_TOKEN).toBeUndefined();
    expect(trigger1.env.CUSTOM_VALUE).toBeUndefined();
    expect(trigger1.env.AGENTHAUL_MAESTRO_ENV_B64).toBeUndefined();
    expect(trigger1.secretEnv?.MY_API_TOKEN).toBe("tok-val");
    expect(trigger1.secretEnv?.CUSTOM_VALUE).toBe(leakedToken);
    expect(JSON.parse(Buffer.from(trigger1.secretEnv!.AGENTHAUL_MAESTRO_ENV_B64!, "base64").toString("utf8"))).toEqual({
      FLOW_LABEL: "home",
      FLOW_PASSWORD: "secret-password",
    });

    // iosExec routes secret-bearing options.env entries into secretEnv and keeps plain env in env.
    await iosExec({ runner }, makeCtx(repo), {
      ref: "main",
      command: "echo ok",
      env: { PLAIN_FLAG: "1", EXTRA_CREDENTIAL: "cred-val" },
      out: tempDir(),
      pollMs: 5,
    });
    expect(runner.triggers[1]!.env.PLAIN_FLAG).toBe("1");
    expect(runner.triggers[1]!.env.EXTRA_CREDENTIAL).toBeUndefined();
    expect(runner.triggers[1]!.secretEnv).toEqual({ EXTRA_CREDENTIAL: "cred-val" });

    // Non-secret maestro.env and config.env omit secretEnv entirely.
    await iosRun(
      { runner, env: { APP_MODE: "dev" }, maestro: { dir: ".maestro", env: () => ({ FLOW_FLAG: "yes" }) } },
      makeCtx(repo),
      { ref: "main", out: tempDir(), pollMs: 5 },
    );
    expect(runner.triggers[2]!.secretEnv).toBeUndefined();
    expect(runner.triggers[2]!.env.AGENTHAUL_MAESTRO_ENV_B64).toBeTruthy();

    // Config-level smuggled AGENTHAUL_MAESTRO_ENV_B64 without maestro.env override also moves into secretEnv.
    await iosRun({ runner, env: { AGENTHAUL_MAESTRO_ENV_B64: smuggledB64 } }, makeCtx(repo), {
      ref: "main",
      out: tempDir(),
      pollMs: 5,
    });
    expect(runner.triggers[3]!.env.AGENTHAUL_MAESTRO_ENV_B64).toBeUndefined();
    expect(runner.triggers[3]!.secretEnv).toEqual({ AGENTHAUL_MAESTRO_ENV_B64: smuggledB64 });
  });

  test("iosInit passes forwardEnv as secretNames to workflowTemplate", () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const seen: Array<{ workflow?: string; machine?: string; secretNames?: readonly string[] } | undefined> = [];
    const runner = fakeRunner({
      workflowTemplate(opts) {
        seen.push(opts);
        return { path: ".fake-ci/ios.yml", content: "name: ios\n" };
      },
    });

    iosInit({ runner, forwardEnv: ["API_KEY", "SESSION_TOKEN"] }, makeCtx(repo), { force: true });
    expect(seen[0]).toEqual({ secretNames: ["API_KEY", "SESSION_TOKEN"] });

    iosInit({ runner, forwardEnv: [] }, makeCtx(repo), { force: true });
    expect(seen[1]).toEqual({});
    expect("secretNames" in (seen[1] ?? {})).toBe(false);
  });

  test("iosCheck and iosExec run cmd mode and collect artifacts", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const runner = fakeRunner({
      async artifacts(): Promise<RunnerArtifact[]> {
        return [{ id: "a", name: "command.log" }];
      },
      async downloadArtifact() {
        return new TextEncoder().encode("lint ok\n");
      },
    });
    const config: IosConfig = {
      runner,
      checks: { lint: "bun run lint", test: "bun test" },
    };

    const r1 = await iosCheck(config, makeCtx(repo), ["lint"], { ref: "main", out: tempDir(), pollMs: 5 });
    expect(r1.ok).toBe(true);
    expect(runner.triggers[0]!.env.AGENTHAUL_MODE).toBe("cmd");
    expect(runner.triggers[0]!.env.AGENTHAUL_CMD).toContain("bun run lint");
    expect(runner.triggers[0]!.env.AGENTHAUL_CMD).not.toContain("bun test");

    const r2 = await iosExec(config, makeCtx(repo), {
      ref: "main",
      command: "xcodebuild -version",
      artifacts: ["build/**/*.app"],
      out: tempDir(),
      pollMs: 5,
    });
    expect(r2.ok).toBe(true);
    expect(runner.triggers[1]!.env.AGENTHAUL_CMD).toBe("xcodebuild -version");
    expect(runner.triggers[1]!.env.AGENTHAUL_ARTIFACTS).toBe("build/**/*.app");
  });

  test("iosInit writes templates and respects --force", () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    mkdirSync(repo, { recursive: true });
    const runner = fakeRunner();
    const first = iosInit({ runner }, makeCtx(repo));
    expect(first.written).toEqual([".fake-ci/ios.yml"]);
    expect(first.skipped).toEqual([]);
    expect(existsSync(join(repo, ".fake-ci/ios.yml"))).toBe(true);

    const second = iosInit({ runner }, makeCtx(repo));
    expect(second.written).toEqual([]);
    expect(second.skipped).toEqual([".fake-ci/ios.yml"]);

    const forced = iosInit({ runner }, makeCtx(repo), { force: true });
    expect(forced.written).toEqual([".fake-ci/ios.yml"]);
  });

  test("assets/ios-sim.sh passes bash syntax check", () => {
    const r = runLocal("bash", ["-n", "assets/ios-sim.sh"]);
    expect(r.code).toBe(0);
  });

  test("harness mode skips withTempBranch, secret-scans inline flows, and flattens raw multi-artifacts", async () => {
    const repo = gitRepo({
      ".maestro/01-home.yaml": "appId: host.exp.Exponent\n---\n- takeScreenshot: home\n",
      ".maestro/subflows/dismiss.yaml": "appId: host.exp.Exponent\n---\n",
    });
    const out = tempDir();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
    const runner = fakeRunner({
      async artifacts(): Promise<RunnerArtifact[]> {
        return [
          { id: "a1", name: "opened.png" },
          { id: "a2", name: "final.png" },
          { id: "a3", name: "report.xml" },
          { id: "a4", name: "bundle.zip" },
        ];
      },
      async downloadArtifact(_runId, art) {
        if (art.name === "bundle.zip") return makeZip({ "extra.png": "EXTRA" });
        if (art.name === "report.xml") return new TextEncoder().encode("<testsuite/>");
        return pngBytes;
      },
    });
    const config: IosConfig = {
      runner,
      harnessRef: "main",
      expoGo: { sdk: () => "58" },
      maestro: { dir: ".maestro", appId: "host.exp.Exponent" },
    };

    const res = await iosRun(config, makeCtx(repo), {
      url: "exp://u.expo.dev/example",
      out,
      pollMs: 5,
    });
    expect(res.ok).toBe(true);
    expect(runner.triggers).toHaveLength(1);
    expect(runner.triggers[0]!.ref).toBe("main");
    expect(runner.triggers[0]!.env.AGENTHAUL_HARNESS_REF).toBeUndefined();
    expect(runner.triggers[0]!.env.AGENTHAUL_MAESTRO_TARGET).toBe(".");
    expect(runner.triggers[0]!.env.AGENTHAUL_MAESTRO_FLOWS_B64).toBeTruthy();

    // Raw multi-artifacts land directly inside outDir (not outDir/opened.png/opened.png).
    expect(res.files).toContain(join(out, "opened.png"));
    expect(res.files).toContain(join(out, "final.png"));
    expect(res.files).toContain(join(out, "report.xml"));
    expect(res.files).toContain(join(out, "bundle.zip", "extra.png"));
    expect(res.screenshots).toEqual([
      join(out, "bundle.zip", "extra.png"),
      join(out, "final.png"),
      join(out, "opened.png"),
    ]);

    // Backwards-compatible env.AGENTHAUL_HARNESS_REF triggers harness mode and is stripped from remote env.
    const envHarnessConfig: IosConfig = {
      runner,
      env: { AGENTHAUL_HARNESS_REF: "fix/harness" },
      maestro: { dir: ".maestro" },
    };
    await iosRun(envHarnessConfig, makeCtx(repo), { out: tempDir(), pollMs: 5 });
    expect(runner.triggers[1]!.ref).toBe("fix/harness");
    expect(runner.triggers[1]!.env.AGENTHAUL_HARNESS_REF).toBeUndefined();

    // Secret scanner blocks inline flows containing credentials.
    writeFileSync(join(repo, ".maestro/leak.yaml"), 'inputText: "ghp_123456789012345678901234567890123456"\n');
    await expect(iosRun(config, makeCtx(repo), { out: tempDir(), pollMs: 5 })).rejects.toThrow(/secret scan/i);
  });

  test("iosRun records usage outside MCP observer context", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const ledgerPath = join(tempDir(), "usage.db");
    const runner = fakeRunner({ name: "codemagic" });

    await withUsageLedger(ledgerPath, async () => {
      const res = await iosRun({ runner }, makeCtx(repo), { ref: "main", out: tempDir(), pollMs: 5 });
      expect(res.ok).toBe(true);
    });

    const { records } = readUsageLedger(ledgerPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "codemagic",
      purpose: "ios",
      outcome: "destroyed",
      mode: "ephemeral",
    });
  });

  test("meters active iOS run immediately after trigger and settles cleanly on finish", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const ledgerPath = join(tempDir(), "usage.db");
    let sawActiveDuringPoll = false;
    const runner = fakeRunner({
      name: "github-actions",
      billingMultiplier(machine) {
        return machine?.startsWith("windows") ? 2 : 10;
      },
      async status(id) {
        if (!sawActiveDuringPoll) {
          sawActiveDuringPoll = true;
          expect(listActiveSessions(ledgerPath)).toMatchObject([
            { provider: "github-actions", machineId: id, billingMultiplier: 10 },
          ]);
          const inFlight = summarizeUsage({ ledgerPath });
          expect(inFlight.totalSessions).toBe(1);
          expect(inFlight.providers[0]?.provider).toBe("github-actions");
        }
        return { id, status: "succeeded" };
      },
    });

    await withUsageLedger(ledgerPath, async () => {
      const res = await iosRun({ runner }, makeCtx(repo), { ref: "main", out: tempDir(), pollMs: 1 });
      expect(res.ok).toBe(true);
    });

    expect(sawActiveDuringPoll).toBe(true);
    expect(listActiveSessions(ledgerPath)).toHaveLength(0);
    const { records } = readUsageLedger(ledgerPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "github-actions",
      purpose: "ios",
      outcome: "destroyed",
      billingMultiplier: 10,
    });
    expect(summarizeUsage({ ledgerPath }).totalSessions).toBe(1);
  });

  test("settles active session on RunnerError('not_found') and keeps active session alive on transport errors", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const notFoundLedger = join(tempDir(), "not-found.db");
    const notFoundRunner = fakeRunner({
      name: "github-actions",
      billingMultiplier: () => 10,
      async status() {
        throw new RunnerError("Run disappeared", "not_found", "github-actions");
      },
    });

    await withUsageLedger(notFoundLedger, async () => {
      await expect(
        iosRun({ runner: notFoundRunner }, makeCtx(repo), { ref: "main", out: tempDir(), pollMs: 1 }),
      ).rejects.toThrow("Run disappeared");
    });
    expect(listActiveSessions(notFoundLedger)).toHaveLength(0);
    expect(readUsageLedger(notFoundLedger).records).toMatchObject([
      { provider: "github-actions", outcome: "destroyed", billingMultiplier: 10 },
    ]);

    const transportLedger = join(tempDir(), "transport.db");
    const transportRunner = fakeRunner({
      name: "github-actions",
      billingMultiplier: () => 10,
      async status() {
        await new Promise((r) => setTimeout(r, 25));
        throw new Error("socket hang up");
      },
    });

    await withUsageLedger(transportLedger, async () => {
      await expect(
        iosRun({ runner: transportRunner }, makeCtx(repo), { ref: "main", out: tempDir(), pollMs: 1 }),
      ).rejects.toThrow("socket hang up");
    });
    expect(readUsageLedger(transportLedger).records).toHaveLength(0);
    expect(listActiveSessions(transportLedger)).toMatchObject([
      { provider: "github-actions", machineId: "run-1", billingMultiplier: 10 },
    ]);
    const activeSummary = summarizeUsage({ ledgerPath: transportLedger });
    expect(activeSummary.totalSessions).toBe(1);
    expect(activeSummary.providers[0]?.provider).toBe("github-actions");
    expect(activeSummary.providers[0]?.durationMs).toBeGreaterThanOrEqual(20);
  });

  test("iosExec passes machine override to runner.billingMultiplier", async () => {
    const repo = gitRepo({ "package.json": "{}" });
    const ledgerPath = join(tempDir(), "exec.db");
    const seenMachines: Array<string | undefined> = [];
    const runner = fakeRunner({
      name: "github-actions",
      billingMultiplier(machine) {
        seenMachines.push(machine);
        return machine === "windows-latest" ? 2 : 1;
      },
    });

    await withUsageLedger(ledgerPath, async () => {
      const res = await iosExec({ runner }, makeCtx(repo), {
        ref: "main",
        machine: "windows-latest",
        command: "echo hi",
        out: tempDir(),
        pollMs: 1,
      });
      expect(res.ok).toBe(true);
    });

    expect(seenMachines).toEqual(["windows-latest"]);
    expect(readUsageLedger(ledgerPath).records).toMatchObject([
      { provider: "github-actions", billingMultiplier: 2 },
    ]);
  });
});

test("a cancellation request is retried and only the runner can confirm termination", async () => {
  let attempts = 0;
  const runner = fakeRunner({
    async cancel() {
      if (++attempts === 1) throw new Error("unavailable");
    },
    async status(id) {
      return { id, status: attempts < 2 ? "running" : "succeeded" };
    },
  });
  const options = { signal: AbortSignal.abort(), confirmCancellation: true, handleSignals: false, pollMs: 1 };
  expect(await waitForRun(runner, "finished", options)).toMatchObject({ status: "succeeded" });
  expect(attempts).toBe(2);
  const stuck = fakeRunner({ async status(id) { return { id, status: "running" }; } });
  await expect(waitForRun(stuck, "ci-42", options)).rejects.toThrow("Cancellation unconfirmed for fake-ci run ci-42");
});

test("batch admission reserves multiplied minutes before dispatch and releases on failure or promotion", async () => {
  const ledgerPath = join(tempDir(), "runner.db");
  const db = openLedger(ledgerPath);
  const ctx = makeCtx(gitRepo({ "README.md": "hello" }));
  let calls = 0;
  const runner = fakeRunner({
    billingMultiplier: () => 10,
    async trigger() {
      calls++;
      expect(db.all("SELECT estimated_minutes, multiplier FROM budget_reservations"))
        .toEqual([{ estimated_minutes: 2, multiplier: 10 }]);
      if (calls === 1) throw Error("dispatch failed");
      return { id: "batch" };
    },
    async status(id) {
      expect(db.all("SELECT id FROM budget_reservations")).toEqual([]);
      expect(listActiveSessions()).toMatchObject([{ machineId: id, estimatedMinutes: 2, billingMultiplier: 10 }]);
      return { id, status: "succeeded" };
    },
    async artifacts() { return []; },
  });
  await withUsagePolicy({
    ledgerPath, budgets: { "fake-ci": { unit: "machineMinutes", limit: 20 } },
  }, async () => {
    const run = (timeoutMinutes: number) => iosRun({ runner }, ctx, { ref: "main", out: tempDir(), timeoutMinutes });
    await expect(run(3)).rejects.toThrow("budget exhausted");
    expect(calls).toBe(0);
    await expect(run(2)).rejects.toThrow("dispatch failed");
    expect(db.all("SELECT id FROM budget_reservations")).toEqual([]);
    expect((await run(2)).ok).toBe(true);
    expect(listActiveSessions()).toEqual([]);
    expect(readUsageLedger().records).toHaveLength(1);
  });
});

test("aborting a pending batch dispatch releases its reservation and cancels a late run", async () => {
  const ledgerPath = join(tempDir(), "abort.db");
  const db = openLedger(ledgerPath);
  const ctx = makeCtx(gitRepo({ "README.md": "hello" }));
  const controller = new AbortController();
  const late = Promise.withResolvers<{ id: string }>();
  const cancelled = Promise.withResolvers<string>();
  const runner = fakeRunner({
    async trigger() { controller.abort(Error("stop")); return late.promise; },
    async cancel(id) { cancelled.resolve(id); },
  });
  await withUsageLedger(ledgerPath, async () => {
    await expect(iosRun({ runner }, ctx, { ref: "main", out: tempDir(), signal: controller.signal })).rejects.toThrow("stop");
    expect(db.all("SELECT id FROM budget_reservations")).toEqual([]);
    late.resolve({ id: "late" });
    expect(await cancelled.promise).toBe("late");
    expect(listActiveSessions()).toMatchObject([{ machineId: "late" }]);
  });
});

test("iosRun forwards arbitrary simulator command via AGENTHAUL_IOS_CMD", async () => {
  const ctx = makeCtx(gitRepo({ "README.md": "hello" }));
  let receivedEnv: Record<string, string> | undefined;
  const runner = fakeRunner({
    async trigger(req) {
      receivedEnv = req.env;
      return { id: "run-cmd" };
    },
    async status(id) {
      return { id, status: "succeeded", url: "https://ci.example/runs/cmd" };
    },
  });
  const res = await iosRun({ runner }, ctx, { ref: "main", out: tempDir(), command: "xcrun simctl listapps booted" });
  expect(res.ok).toBe(true);
  expect(receivedEnv?.AGENTHAUL_IOS_CMD).toBe("xcrun simctl listapps booted");
});
