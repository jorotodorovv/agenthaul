import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { main, parseKeyValueArgs } from "../src/cli.js";
import { makeCtx, validateConfig, type AgenthaulConfig, type PhoneConfig } from "../src/config.js";
import { AGENTHAUL_LABEL, Machine } from "../src/core/machine.js";
import { Phone, PROJECT_LABEL, phoneUp, phoneVerify, projectIsolationKey } from "../src/phone/index.js";
import { githubPrArtifactSink, localSink } from "../src/sinks/index.js";
import { createMcpServer } from "../src/mcp/server.js";
import { FAKE_PNG, connectMcp, fakePhoneProvider, tempDir } from "./helpers.js";

describe("phone.prepare", () => {
  test("runs after boot and ensureExpoGo, receives args, and is skipped with skipPrepare", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({ expoGoSdk: "58" });
    const receivedArgs: Array<Record<string, string> | undefined> = [];

    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 15 },
      expoGo: { sdk: () => "58" },
      prepare: async (phone, ctx) => {
        fake.events.push("prepare");
        receivedArgs.push(ctx.args);
        await phone.open("exp://example.test/app");
      },
    };

    const p1 = await phoneUp(config, makeCtx(root), { args: { url: "exp://example.test/app", mode: "dark" } });
    expect(receivedArgs).toEqual([{ url: "exp://example.test/app", mode: "dark" }]);
    const bootIdx = fake.events.indexOf("boot:ready");
    const expoIdx = fake.events.indexOf("ensureExpoGo");
    const prepIdx = fake.events.indexOf("prepare");
    expect(bootIdx).toBeGreaterThanOrEqual(0);
    expect(expoIdx).toBeGreaterThan(bootIdx);
    expect(prepIdx).toBeGreaterThan(expoIdx);
    await p1.machine.destroy();

    const p2 = await phoneUp(config, makeCtx(root), { skipPrepare: true, args: { url: "ignored" } });
    expect(receivedArgs).toHaveLength(1);
    await p2.machine.destroy();
  });

  test("destroys VM when prepare throws", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 15 },
      prepare: async () => {
        throw new Error("sign-in failed in prepare");
      },
    };

    await expect(phoneUp(config, makeCtx(root))).rejects.toThrow(/sign-in failed in prepare/);
    expect(fake.created).toEqual(["phone-vm-1"]);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
  });

  test("validateConfig accepts phone.prepare function and rejects non-functions", () => {
    const fake = fakePhoneProvider();
    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
            prepare: () => undefined,
          },
        },
        "test.ts",
      ),
    ).not.toThrow();

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
            prepare: "not-a-fn",
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts: phone\.prepare/);
  });

  test("parseKeyValueArgs parses --arg key=value pairs and rejects malformed entries", () => {
    expect(parseKeyValueArgs(undefined)).toBeUndefined();
    expect(parseKeyValueArgs(["url=exp://a?b=1&c=2", "env=staging"])).toEqual({
      url: "exp://a?b=1&c=2",
      env: "staging",
    });
    expect(() => parseKeyValueArgs(["noequals"])).toThrow(/expected key=value/);
    expect(() => parseKeyValueArgs(["=emptykey"])).toThrow(/expected key=value/);
  });
});

describe("phone.typeEnvAllowlist", () => {
  test("denies by default before reading the environment or sending input", async () => {
    const fake = fakePhoneProvider();
    const machine = { provider: fake.provider, from: "snap", lifetimeMinutes: 10 };
    const reads: string[] = [];
    const ctx = { root: tempDir(), env: (name: string) => { reads.push(name); return "fixture"; } };
    for (const config of [{ machine }, { machine, typeEnvAllowlist: [] }, { machine, typeEnvAllowlist: ["TEST_PASSWORD"] }]) {
      const phone = new Phone(new Machine(fake.provider, "phone-vm-1", true), config, ctx);
      const result = await phone.act([{ action: "typeEnv", name: "TEST_PASS" }]);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("phone.typeEnvAllowlist");
    }
    expect(reads).toEqual([]);
    expect(fake.scripts).toEqual([]);
    for (const typeEnvAllowlist of ["TEST_PASS", ["*"], [""], ["INVALID NAME"]]) {
      expect(() => validateConfig({ phone: { machine, typeEnvAllowlist } })).toThrow(/typeEnvAllowlist/);
    }
  });

  test("CLI type-env requires exact phone permission even when run forwards the variable", async () => {
    const config = join(tempDir(), "agenthaul.config.ts");
    const helpers = pathToFileURL(join(process.cwd(), "test/helpers.ts")).href;
    writeFileSync(config, `
      import { fakePhoneProvider } from ${JSON.stringify(helpers)};
      const fake = fakePhoneProvider();
      fake.created.push("vm");
      const machine = { provider: fake.provider, from: "snap", lifetimeMinutes: 10 };
      export default {
        run: { machine, forwardEnv: ["AGENTHAUL_TEST_DENIED"] },
        phone: { machine, typeEnvAllowlist: ["AGENTHAUL_TEST_ALLOWED"] },
      };
    `);
    const args = ["--config", config, "phone", "type-env", "vm"];
    await expect(main([...args, "AGENTHAUL_TEST_DENIED"])).rejects.toThrow(/phone.typeEnvAllowlist/);
    const previous = process.env.AGENTHAUL_TEST_ALLOWED;
    try {
      process.env.AGENTHAUL_TEST_ALLOWED = "fixture";
      expect(await main([...args, "AGENTHAUL_TEST_ALLOWED"])).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.AGENTHAUL_TEST_ALLOWED;
      else process.env.AGENTHAUL_TEST_ALLOWED = previous;
    }
  });

  test("MCP actions and verification share the phone allowlist", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const interactiveId = await fake.provider.create({
      from: "snap",
      lifetimeMinutes: 10,
      labels: { [AGENTHAUL_LABEL]: "phone", [PROJECT_LABEL]: projectIsolationKey(root) },
    });
    const phone = {
      machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 },
      typeEnvAllowlist: ["LOGIN_PIN"],
    };
    const reads: string[] = [];
    const server = createMcpServer({ phone }, {
      root,
      env: (name) => { reads.push(name); return "fixture-pin"; },
    }, { handleSignals: false });
    const client = await connectMcp(server);
    try {
      for (const tool of ["agenthaul_phone_act", "agenthaul_phone_verify"]) {
        const call = (name: string) => client.callTool({
          name: tool,
          arguments: {
            ...(tool === "agenthaul_phone_act" ? { id: interactiveId } : {}),
            steps: [{ action: "typeEnv", name }],
          },
        });
        const denied = await call("login_pin");
        expect(denied.isError).toBe(true);
        expect(JSON.stringify(denied)).toContain("phone.typeEnvAllowlist");
        const allowed = await call("LOGIN_PIN");
        expect(allowed.isError).toBeFalsy();
        expect(JSON.stringify(allowed)).not.toContain("fixture-pin");
      }
      expect(reads).toEqual(["LOGIN_PIN", "LOGIN_PIN"]);
      expect(fake.events.filter(event => event === "adb:type")).toHaveLength(2);
    } finally {
      await client.close();
      await server.cleanup();
    }
  });
});

describe("phone.act", () => {
  test("executes all step types and returns inline shots and latest UI tree", async () => {
    const root = tempDir();
    const outDir = tempDir("agenthaul-act-out-");
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Sign in" bounds="[10,20][110,120]" /><node text="Email" bounds="[10,150][210,250]" /></hierarchy>',
    });
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 }, typeEnvAllowlist: ["TEST_SECRET"] },
      { root, env: (name) => (name === "TEST_SECRET" ? "s3cr3t@pass" : undefined) },
    );

    const r = await phone.act(
      [
        { action: "open", url: "exp://example.test" },
        { action: "open", url: "https://example.test", browser: true },
        { action: "tap", label: "Sign in", nth: 1, retries: 2, delayMs: 1 },
        { action: "type", text: "user@example.com" },
        { action: "typeEnv", name: "TEST_SECRET" },
        { action: "wait", ms: 1 },
        { action: "adb", args: ["shell", "echo", "hello"] },
        { action: "ui" },
        { action: "shot", path: "custom.png", caption: "Signed in" },
        { action: "shot", caption: "Auto path" },
      ],
      { outDir },
    );

    expect(r.ok).toBe(true);
    expect(r.completed).toBe(10);
    expect(r.error).toBeUndefined();
    expect(r.ui).toContain("60 70 Sign in");
    expect(r.shots).toHaveLength(2);
    expect(r.shots[0]!.path).toBe(join(outDir, "custom.png"));
    expect(r.shots[0]!.caption).toBe("Signed in");
    expect(Buffer.from(r.shots[0]!.bytes)).toEqual(Buffer.from(FAKE_PNG));
    expect(r.shots[1]!.path).toBe(join(outDir, "shot-02.png"));
    expect(r.shots[1]!.caption).toBe("Auto path");
    expect(existsSync(r.shots[0]!.path)).toBe(true);
    expect(existsSync(r.shots[1]!.path)).toBe(true);
    // Secret never appears in serialized result.
    expect(JSON.stringify(r)).not.toContain("s3cr3t@pass");
  });

  test("stops on first failed step and preserves prior ui and shots", async () => {
    const root = tempDir();
    const outDir = tempDir("agenthaul-act-fail-");
    const fake = fakePhoneProvider({
      uiXml: '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>',
    });
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 } },
      { root, env: () => undefined },
    );

    const r = await phone.act(
      [
        { action: "ui" },
        { action: "shot", path: "before.png" },
        { action: "tap", label: "DoesNotExist", retries: 1, delayMs: 1 },
        { action: "shot", path: "after.png" },
      ],
      { outDir },
    );

    expect(r.ok).toBe(false);
    expect(r.completed).toBe(2);
    expect(r.ui).toContain("50 50 Home");
    expect(r.shots).toHaveLength(1);
    expect(r.shots[0]!.path).toBe(join(outDir, "before.png"));
    expect(existsSync(join(outDir, "after.png"))).toBe(false);
    expect(r.error).toContain("Step 3 (tap) failed");
  });

  test("typeEnv never leaks secret value into errors or stderr", async () => {
    const canary = "CANARY_PHONE_SECRET_424299";
    const root = tempDir();
    const fake = fakePhoneProvider();
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 }, typeEnvAllowlist: ["SECRET_PW", "UNSET_VAR"] },
      { root, env: (name) => (name === "SECRET_PW" ? canary : undefined) },
    );
    phone.type = async (value) => {
      throw new Error(`adb input text '${value}' crashed`);
    };

    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      const r = await phone.act([{ action: "typeEnv", name: "SECRET_PW" }]);
      expect(r.ok).toBe(false);
      expect(r.completed).toBe(0);
      expect(r.error).toContain("[REDACTED]");
      expect(r.error).not.toContain(canary);
      expect(stderrChunks.join("")).not.toContain(canary);
    } finally {
      process.stderr.write = origWrite;
    }

    const missing = await phone.act([{ action: "typeEnv", name: "UNSET_VAR" }]);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("Missing UNSET_VAR");
  });
});

describe("phoneVerify", () => {
  test("runs full flow, publishes screenshots to sink, and destroys VM on success", async () => {
    const root = tempDir("agenthaul-verify-repo-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/01-smoke.yaml"), "appId: ${APP_ID}\n");
    const publishDir = tempDir("agenthaul-verify-pub-");
    const outDir = tempDir("agenthaul-verify-out-");
    const fake = fakePhoneProvider({
      maestroExitCode: 0,
      maestroShots: ["01-home.png"],
      logcat: "ReactNativeJS: App mounted cleanly\n",
    });

    let prepareRan = false;
    const config: AgenthaulConfig = {
      phone: {
        machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 20 },
        prepare: async (phone, ctx) => {
          prepareRan = true;
          expect(ctx.args?.branch).toBe("feat-1");
          await phone.open("exp://preview.test");
        },
      },
      sinks: {
        default: localSink({ dir: publishDir }),
      },
    };

    const r = await phoneVerify(config, makeCtx(root), {
      flow: ".maestro/01-smoke.yaml",
      steps: [{ action: "shot", path: "act-shot.png", caption: "Before Maestro" }],
      failOn: ["Font loading failed"],
      sink: "default",
      out: outDir,
      args: { branch: "feat-1" },
    });

    expect(r.ok).toBe(true);
    expect(prepareRan).toBe(true);
    expect(r.act?.ok).toBe(true);
    expect(r.maestro?.code).toBe(0);
    expect(r.logcat?.hits).toEqual([]);
    expect(r.shots).toHaveLength(2);
    expect(r.published).toHaveLength(2);
    expect(fake.created).toEqual(["phone-vm-1"]);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
    expect(existsSync(join(outDir, "act-shot.png"))).toBe(true);
    expect(existsSync(join(outDir, "01-home.png"))).toBe(true);
    expect(readFileSync(join(outDir, "01-home.png"))).toEqual(Buffer.from(FAKE_PNG));
  });

  test("publishes to PR Artifacts tab when sink is githubPrArtifactSink", async () => {
    const root = tempDir("agenthaul-verify-pr-artifact-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/01-smoke.yaml"), "appId: ${APP_ID}\n");
    const fake = fakePhoneProvider({ maestroExitCode: 0, maestroShots: ["01-home.png"] });

    let publishedBody = "";
    const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.method === "GET" && req.url.endsWith("/pulls/88")) {
        return new Response(JSON.stringify({ head: { sha: "feedface" }, base: { repo: { id: 123 } } }), { status: 200 });
      }
      if (req.method === "POST" && req.url.endsWith("/attachment-uploads")) {
        return new Response(JSON.stringify({ upload_token: "grant-1" }), { status: 201 });
      }
      if (req.method === "POST" && req.url.startsWith("https://uploads.github.com/user-attachments/assets?")) {
        return new Response(JSON.stringify({ url: "https://github.com/user-attachments/assets/shot-1" }), { status: 201 });
      }
      if (req.method === "PUT" && req.url.endsWith("/pulls/88/artifacts/Android%20Smoke")) {
        publishedBody = ((await req.json()) as { body: string }).body;
        return new Response(JSON.stringify({ number: 4, name: "Android Smoke", type: "generic" }), { status: 201 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 20 } },
      sinks: {
        default: githubPrArtifactSink({ repo: "me/app", token: "t", fetch: fakeFetch }),
      },
    };

    const r = await phoneVerify(config, makeCtx(root), {
      flow: ".maestro/01-smoke.yaml",
      pr: 88,
      title: "Android Smoke",
    });

    expect(r.ok).toBe(true);
    expect(r.published).toHaveLength(1);
    expect(r.published![0]!.url).toBe("https://github.com/user-attachments/assets/shot-1");
    expect(r.prArtifactUrl).toBe("https://github.com/me/app/pull/88/artifacts/4");
    expect(r.prCommentUrl).toBeUndefined();
    expect(publishedBody).toContain("https://github.com/user-attachments/assets/shot-1");
  });

  test("guarantees VM destroy on prepare failure", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 20 },
      prepare: async () => {
        throw new Error("prepare exploded");
      },
    };

    await expect(phoneVerify(config, makeCtx(root))).rejects.toThrow(/prepare exploded/);
    expect(fake.created).toEqual(["phone-vm-1"]);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
  });

  test("guarantees VM destroy on Maestro failure", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/fail.yaml"), "appId: ${APP_ID}\n");
    const fake = fakePhoneProvider({ maestroExitCode: 1, maestroShots: ["failure.png"] });
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 20 },
    };

    const r = await phoneVerify(config, makeCtx(root), { flow: ".maestro/fail.yaml" });
    expect(r.ok).toBe(false);
    expect(r.maestro?.code).toBe(1);
    expect(r.error).toContain("Maestro exited with code 1");
    expect(r.shots).toHaveLength(1);
    expect(fake.created).toEqual(["phone-vm-1"]);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
  });

  test("guarantees VM destroy on logcat --fail-on failure", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");
    const fake = fakePhoneProvider({
      maestroExitCode: 0,
      logcat: "ReactNativeJS: OK\nReactNativeJS: Font loading failed for Inter\n",
    });
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 20 },
    };

    const r = await phoneVerify(config, makeCtx(root), {
      flow: ".maestro/smoke.yaml",
      failOn: ["Font loading failed"],
    });
    expect(r.ok).toBe(false);
    expect(r.maestro?.code).toBe(0);
    expect(r.logcat?.hits).toEqual(["ReactNativeJS: Font loading failed for Inter"]);
    expect(r.error).toContain("1 logcat line(s) matching failOn");
    expect(fake.created).toEqual(["phone-vm-1"]);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
  });

  test("respects skipPrepare in phoneVerify", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    let prepareCalled = false;
    const config: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 20 },
      prepare: () => {
        prepareCalled = true;
      },
    };

    const r = await phoneVerify(config, makeCtx(root), {
      skipPrepare: true,
      steps: [{ action: "ui" }],
    });
    expect(r.ok).toBe(true);
    expect(prepareCalled).toBe(false);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
  });

  test("CLI `agenthaul phone verify` parses flags, runs prepare/maestro/logcat/publish, and returns exit code", async () => {
    const root = tempDir("agenthaul-cli-verify-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");
    const outDir = join(root, "out");
    const pubDir = join(root, "pub");
    const helpersUrl = pathToFileURL(join(process.cwd(), "test/helpers.ts")).href;
    const indexUrl = pathToFileURL(join(process.cwd(), "src/index.ts")).href;
    const configPath = join(root, "agenthaul.config.ts");
    const markerPath = join(root, "prepare-args.json");

    writeFileSync(
      configPath,
      `
import { writeFileSync } from "node:fs";
import { fakePhoneProvider } from ${JSON.stringify(helpersUrl)};
import { localSink } from ${JSON.stringify(indexUrl)};

const fake = fakePhoneProvider({
  maestroExitCode: 0,
  maestroShots: ["screen.png"],
  logcat: "ReactNativeJS: OK\\n",
});

export default {
  phone: {
    machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 },
    prepare: (_phone, ctx) => {
      writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(ctx.args ?? {}));
    },
  },
  sinks: {
    local: localSink({ dir: ${JSON.stringify(pubDir)} }),
  },
};
`,
    );

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const code = await main([
        "--config",
        configPath,
        "phone",
        "verify",
        join(root, ".maestro/smoke.yaml"),
        "--sink",
        "local",
        "--title",
        "Verify Shots",
        "--prefix",
        "verify-run",
        "--fail-on",
        "Font loading failed",
        "--out",
        outDir,
        "--arg",
        "env=staging",
        "--arg",
        "mode=dark",
      ]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({ env: "staging", mode: "dark" });
    expect(stdoutChunks.join("").trim()).toContain("screen.png");
    expect(existsSync(join(outDir, "screen.png"))).toBe(true);
  });

  test("logs loudly when destroy() fails in phoneUp and phoneVerify cleanup paths", async () => {
    const root = tempDir();
    const fake1 = fakePhoneProvider();
    fake1.provider.destroy = async () => {
      throw new Error("Freestyle VM delete failed: Internal server error");
    };

    const stderrChunks: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      await expect(
        phoneUp(
          {
            machine: { provider: fake1.provider, from: "snap-1", lifetimeMinutes: 15 },
            prepare: () => {
              throw new Error("prepare boom");
            },
          },
          makeCtx(root),
        ),
      ).rejects.toThrow(/prepare boom/);
      expect(stderrChunks.join("")).toContain("WARNING: Failed to destroy phone VM phone-vm-1");
      expect(stderrChunks.join("")).toContain("Internal server error");

      stderrChunks.length = 0;
      const fake2 = fakePhoneProvider();
      fake2.provider.destroy = async () => {
        throw new Error("delete still 500");
      };
      const r = await phoneVerify(
        { machine: { provider: fake2.provider, from: "snap-1", lifetimeMinutes: 15 } },
        makeCtx(root),
        { steps: [{ action: "ui" }] },
      );
      expect(r.ok).toBe(true);
      expect(stderrChunks.join("")).toContain("WARNING: Failed to destroy phone VM phone-vm-1");
      expect(stderrChunks.join("")).toContain("delete still 500");
    } finally {
      process.stderr.write = origErr;
    }
  });

  test("keepOnFailure preserves VM on verification failure and destroys VM on success", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/fail.yaml"), "appId: ${APP_ID}\n");

    const stderrChunks: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      const failing = fakePhoneProvider({ maestroExitCode: 1 });
      const failed = await phoneVerify(
        { machine: { provider: failing.provider, from: "snap-1", lifetimeMinutes: 15 } },
        makeCtx(root),
        { flow: ".maestro/fail.yaml", keepOnFailure: true },
      );
      expect(failed.ok).toBe(false);
      expect(failed.kept).toBe(true);
      expect(failed.machineId).toBe("phone-vm-1");
      expect(failing.destroyed).toEqual([]);
      expect(stderrChunks.join("")).toContain("Keeping phone VM phone-vm-1 running (--keep-on-failure)");

      const passing = fakePhoneProvider({ maestroExitCode: 0 });
      const ok = await phoneVerify(
        { machine: { provider: passing.provider, from: "snap-1", lifetimeMinutes: 15 } },
        makeCtx(root),
        { flow: ".maestro/fail.yaml", keepOnFailure: true },
      );
      expect(ok.ok).toBe(true);
      expect(ok.kept).toBeUndefined();
      expect(ok.machineId).toBeUndefined();
      expect(passing.destroyed).toEqual(["phone-vm-1"]);
    } finally {
      process.stderr.write = origErr;
    }
  });

  test("CLI `agenthaul phone verify --keep-on-failure` keeps VM on failure and exits 1", async () => {
    const root = tempDir("agenthaul-cli-keep-");
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/fail.yaml"), "appId: ${APP_ID}\n");
    const helpersUrl = pathToFileURL(join(process.cwd(), "test/helpers.ts")).href;
    const configPath = join(root, "agenthaul.config.ts");
    const statePath = join(root, "destroyed.json");

    writeFileSync(
      configPath,
      `
import { writeFileSync } from "node:fs";
import { fakePhoneProvider } from ${JSON.stringify(helpersUrl)};

const fake = fakePhoneProvider({ maestroExitCode: 1 });
const origDestroy = fake.provider.destroy.bind(fake.provider);
fake.provider.destroy = async (id) => {
  await origDestroy(id);
  writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(fake.destroyed));
};

export default {
  phone: {
    machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 },
  },
};
`,
    );

    const stderrChunks: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      const code = await main([
        "--config",
        configPath,
        "phone",
        "verify",
        join(root, ".maestro/fail.yaml"),
        "--keep-on-failure",
      ]);
      expect(code).toBe(1);
    } finally {
      process.stderr.write = origErr;
    }

    expect(existsSync(statePath)).toBe(false);
    expect(stderrChunks.join("")).toContain("Keeping phone VM phone-vm-1 running (--keep-on-failure)");
  });

  test("aborting phoneVerify destroys the VM even when keepOnFailure is true", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: host.exp.exponent\n");
    let releaseMaestro!: () => void;
    let maestroStarted!: () => void;
    const started = new Promise<void>((r) => {
      maestroStarted = r;
    });
    const fake = fakePhoneProvider();
    const origExec = fake.provider.exec;
    fake.provider.exec = (id, script, opts) => {
      if (script.includes('echo "AGENTHAUL-JOB')) {
        maestroStarted();
        return new Promise((r) => {
          releaseMaestro = () => r({ code: 0, stdout: "AGENTHAUL-JOB 0 0 0 0\n\n\n", stderr: "", timedOut: false });
        });
      }
      return origExec(id, script, opts);
    };
    const seen: string[] = [];
    const controller = new AbortController();
    const pending = phoneVerify(
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 } },
      makeCtx(root),
      {
        flow: ".maestro/smoke.yaml",
        keepOnFailure: true,
        signal: controller.signal,
        onMachine: (m) => seen.push(m.id),
      },
    );
    await started;
    controller.abort("timed out");
    await expect(pending).rejects.toThrow("timed out");
    expect(seen).toEqual(["phone-vm-1"]);
    expect(fake.destroyed).toEqual(["phone-vm-1"]);
    releaseMaestro();
  });

  test("aborting phoneUp while provider.create is pending destroys the VM once create resolves", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    let resolveCreate!: (id: string) => void;
    let createStarted!: () => void;
    const started = new Promise<void>((r) => {
      createStarted = r;
    });
    fake.provider.create = () => {
      createStarted();
      return new Promise<string>((r) => {
        resolveCreate = r;
      });
    };
    const controller = new AbortController();
    const pending = phoneUp(
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 10 } },
      makeCtx(root),
      { signal: controller.signal },
    );
    await started;
    controller.abort("client gone");
    await expect(pending).rejects.toThrow("client gone");
    expect(fake.destroyed).toEqual([]);
    resolveCreate("late-vm-1");
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.destroyed).toEqual(["late-vm-1"]);
  });
});
