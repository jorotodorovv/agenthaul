import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { discoverConfig, loadConfig, loadConfigFile } from "../src/config.js";
import { normalizeMachineSpecs } from "../src/core/routing.js";
import { localEnv, parseEnvFile } from "../src/core/env.js";
import {
  checkAndProtectGitignore,
  detectExistingImportMode,
  detectRepoDefaults,
  extendConfigSource,
  generateConfigSource,
  INIT_PROVIDERS,
  parseSshHostSpec,
  resolveProviderOption,
  runInit,
  writeEnvVars,
  type InitProviderId,
  type InitSelection,
} from "../src/init/index.js";
import { gitRepo, tempDir } from "./helpers.js";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function makeSelection(overrides: Partial<InitSelection> = {}): InitSelection {
  return {
    provider: "instabox",
    preset: "checks",
    section: "check",
    importMode: "standalone",
    format: "auto",
    supportsTs: true,
    defaults: {
      setup: "bun install --frozen-lockfile",
      steps: { typecheck: "bun run typecheck", test: "bun test" },
      defaultModalImage: "oven/bun:1-debian",
      isExpoOrMobile: false,
      importMode: "standalone",
      supportsTs: true,
      isBun: true,
    },
    ...overrides,
  };
}

function captureOutput() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on("data", (buf: Buffer) => chunks.push(buf.toString("utf8")));
  return { stream, text: () => chunks.join("") };
}

async function runCliAsync(
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

describe("init catalog and helpers", () => {
  test("INIT_PROVIDERS lists the 6 core options with recommended instabox first", () => {
    expect(INIT_PROVIDERS.map((p) => p.id)).toEqual([
      "instabox",
      "freestyle",
      "github-actions",
      "codespaces",
      "modal",
      "ssh",
    ]);
    expect(INIT_PROVIDERS[0]?.recommended).toBe(true);
    expect(resolveProviderOption("gha")?.id).toBe("github-actions");
    expect(resolveProviderOption("CODEMAGIC")?.id).toBe("codemagic");
    expect(resolveProviderOption("nonexistent")).toBeUndefined();
  });

  test("parseSshHostSpec handles host, user@host, ports, and IPv6", () => {
    expect(parseSshHostSpec("box.example.com")).toEqual({ host: "box.example.com" });
    expect(parseSshHostSpec("ubuntu@oci.example.com")).toEqual({ user: "ubuntu", host: "oci.example.com" });
    expect(parseSshHostSpec("ubuntu@oci.example.com:2222")).toEqual({ user: "ubuntu", host: "oci.example.com", port: 2222 });
    expect(parseSshHostSpec("[::1]:2200")).toEqual({ host: "::1", port: 2200 });
    expect(() => parseSshHostSpec("")).toThrow(/empty/);
    expect(() => parseSshHostSpec("host:99999")).toThrow(/port/);
  });

  test("detectRepoDefaults detects bun lockfile, scripts, Expo, and import mode", () => {
    const root = gitRepo({
      "package.json": JSON.stringify({
        scripts: { typecheck: "tsc --noEmit", lint: "oxlint", test: "bun test" },
        dependencies: { expo: "58.0.0" },
      }),
      "bun.lock": "lock",
    });
    const d = detectRepoDefaults(root);
    expect(d.setup).toBe("bun install --frozen-lockfile");
    expect(d.steps).toEqual({ typecheck: "bun run typecheck", lint: "bun run lint", test: "bun run test" });
    expect(d.defaultModalImage).toBe("oven/bun:1-debian");
    expect(d.isExpoOrMobile).toBe(true);
    expect(d.importMode).toBe("standalone");
    expect(d.isBun).toBe(true);

    mkdirSync(join(root, "node_modules", "@agenthaul", "sdk"), { recursive: true });
    expect(detectRepoDefaults(root).importMode).toBe("sdk");

    const noLock = gitRepo({
      "package.json": JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }),
    });
    expect(detectRepoDefaults(noLock).setup).toBe("npm install");
  });
});

describe("config generation per provider", () => {
  const providerCases: Array<{
    name: string;
    selection: Partial<InitSelection>;
    expectSubstrings: string[];
    envVars?: Record<string, string>;
  }> = [
    {
      name: "instabox checks",
      selection: { provider: "instabox", preset: "checks", section: "check" },
      expectSubstrings: ['kind: "instabox"', "check:", "lifetimeMinutes: 30"],
      envVars: { INSTABOX_API_KEY: "ib-test-key-local" },
    },
    {
      name: "instabox t3os + persistent workspace",
      selection: {
        provider: "instabox",
        preset: "t3os",
        section: "check",
        extraSections: ["workspace"],
        machine: "dev-box",
      },
      expectSubstrings: ['template: "t3os"', 'persistent: { name: "dev-box" }', "workspace:"],
      envVars: { INSTABOX_API_KEY: "ib-test-key-local" },
    },
    {
      name: "freestyle phone",
      selection: { provider: "freestyle", preset: "phone", section: "phone" },
      expectSubstrings: ['kind: "freestyle"', "phone:", "image:", 'snapshot: "agenthaul-android"'],
      envVars: { FREESTYLE_API_KEY: "fs-test-key-local" },
    },
    {
      name: "freestyle checks",
      selection: { provider: "freestyle", preset: "checks", section: "check" },
      expectSubstrings: ['kind: "freestyle"', "check:", "lifetimeMinutes: 30"],
      envVars: { FREESTYLE_API_KEY: "fs-test-key-local" },
    },
    {
      name: "github-actions ios",
      selection: { provider: "github-actions", preset: "ios", section: "ios" },
      expectSubstrings: ['kind: "github-actions"', 'machine: "macos-latest"', 'device: "iPhone 16"'],
    },
    {
      name: "github-actions checks",
      selection: { provider: "github-actions", preset: "checks", section: "ios" },
      expectSubstrings: ['kind: "github-actions"', 'machine: "ubuntu-latest"', "checks:"],
    },
    {
      name: "codespaces checks",
      selection: { provider: "codespaces", preset: "checks", section: "check", repo: "acme/app" },
      expectSubstrings: [
        'kind: "codespaces"',
        'repo: "acme/app"',
        "idleTimeoutMinutes: 15",
        "retentionPeriodHours: 0",
      ],
    },
    {
      name: "modal checks",
      selection: { provider: "modal", preset: "checks", section: "check" },
      expectSubstrings: ['kind: "modal"', 'volumes: { "/cache": "agenthaul-cache" }', "idleTimeoutMinutes: 5"],
      envVars: { MODAL_TOKEN_ID: "modal-id-local", MODAL_TOKEN_SECRET: "modal-sec-local" },
    },
    {
      name: "modal gpu",
      selection: { provider: "modal", preset: "gpu", section: "check", gpu: "A10G" },
      expectSubstrings: ['kind: "modal"', 'gpu: "A10G"'],
      envVars: { MODAL_TOKEN_ID: "modal-id-local", MODAL_TOKEN_SECRET: "modal-sec-local" },
    },
    {
      name: "ssh checks",
      selection: {
        provider: "ssh",
        preset: "checks",
        section: "check",
        ssh: { user: "ubuntu", host: "oci.example.com", port: 2222 },
      },
      expectSubstrings: ['kind: "ssh"', 'host: "oci.example.com"', 'user: "ubuntu"', "port: 2222", 'persistent: { name: "ubuntu@oci.example.com" }'],
    },
    {
      name: "ssh phone",
      selection: {
        provider: "ssh",
        preset: "phone",
        section: "phone",
        ssh: { user: "ubuntu", host: "kvm.example.com" },
      },
      expectSubstrings: ['kind: "ssh"', "phone:", "lifetimeMinutes: 60"],
    },
    {
      name: "codemagic ios",
      selection: { provider: "codemagic", preset: "ios", section: "ios" },
      expectSubstrings: ['kind: "codemagic"', 'instanceType: "mac_mini_m2"', 'device: "iPhone 16"'],
      envVars: { CODEMAGIC_APP_ID: "cm-app-local", CODEMAGIC_API_TOKEN: "cm-tok-local" },
    },
  ];

  for (const tc of providerCases) {
    test(`generates and loads valid standalone config: ${tc.name}`, async () => {
      const repo = gitRepo({ "README.md": "hello\n" });
      if (tc.envVars) writeEnvVars(repo, tc.envVars);
      const gen = generateConfigSource(makeSelection(tc.selection));
      expect(gen.filename).toBe("agenthaul.config.mjs");
      expect(gen.content).toContain("agenthaulSdk: 1");
      expect(gen.content).not.toContain("import ");
      for (const s of tc.expectSubstrings) expect(gen.content).toContain(s);
      for (const secretVal of Object.values(tc.envVars ?? {})) {
        expect(gen.content).not.toContain(secretVal);
      }

      const file = join(repo, gen.filename);
      writeFileSync(file, gen.content);
      const loaded = await loadConfigFile(file, repo, { fresh: true, silent: true });
      expect(loaded[gen.section]).toBeDefined();
      for (const extra of gen.extraSections) expect(loaded[extra]).toBeDefined();
    });
  }

  test("generates clean sdk and agenthaul TypeScript configs without embedding secrets", () => {
    const sdkGen = generateConfigSource(
      makeSelection({ importMode: "sdk", format: "ts", provider: "instabox", preset: "checks" }),
    );
    expect(sdkGen.filename).toBe("agenthaul.config.ts");
    expect(sdkGen.content).toContain('import { defineConfig, fromEnv, instabox } from "@agenthaul/sdk";');
    expect(sdkGen.content).toContain('fromEnv("INSTABOX_API_KEY")');

    const pkgGen = generateConfigSource(
      makeSelection({ importMode: "agenthaul", format: "ts", provider: "modal", preset: "gpu", gpu: "T4" }),
    );
    expect(pkgGen.filename).toBe("agenthaul.config.ts");
    expect(pkgGen.content).toContain('import { modal } from "agenthaul/modal";');
    expect(pkgGen.content).toContain('import { defineConfig, fromEnv } from "agenthaul";');
    expect(pkgGen.content).toContain('fromEnv("MODAL_TOKEN_ID")');
    expect(pkgGen.content).toContain('fromEnv("MODAL_TOKEN_SECRET")');
  });
});

describe("key storage, masking, and gitignore protection", () => {
  test("writeEnvVars sets 0600 permissions, updates duplicates, and round-trips special characters", () => {
    const root = gitRepo({ ".env.local": "# existing\nKEEP_ME=hello\nOLD_KEY=first\nOLD_KEY=second\n" });
    const valueWithSpecials = "val with spaces # and = and \"quotes\"";
    const backslashN = "a \\n";
    const withCrLf = "line1\r\nline2";
    const res = writeEnvVars(root, {
      OLD_KEY: "new-val",
      SPECIAL_KEY: valueWithSpecials,
      BS_KEY: backslashN,
      CRLF_KEY: withCrLf,
    });
    expect(res.keysWritten).toEqual(["OLD_KEY", "SPECIAL_KEY", "BS_KEY", "CRLF_KEY"]);
    expect(statSync(res.path).mode & 0o777).toBe(0o600);
    const writtenText = readFileSync(res.path, "utf8");
    expect(writtenText).toContain("KEEP_ME=hello");
    expect(writtenText.match(/^OLD_KEY=/gm)).toHaveLength(1);
    const parsed = parseEnvFile(writtenText);
    expect(parsed.OLD_KEY).toBe("new-val");
    expect(parsed.SPECIAL_KEY).toBe(valueWithSpecials);
    expect(parsed.BS_KEY).toBe(backslashN);
    expect(parsed.CRLF_KEY).toBe(withCrLf);
    expect(localEnv("SPECIAL_KEY", root, {})).toBe(valueWithSpecials);
    expect(localEnv("OLD_KEY", root, {})).toBe("new-val");
  });

  test("refuses to write secrets into a git-tracked .env.local", async () => {
    const repo = gitRepo({ "README.md": "hi\n" }, { ".env.local": "OLD=value\n" });
    spawnSync("git", ["add", "-f", ".env.local"], { cwd: repo });

    await expect(
      runInit({
        cwd: repo,
        env: { INSTABOX_API_KEY: "ib-secret-never-write" },
        nonInteractive: true,
        provider: "instabox",
        preset: "checks",
        writeEnv: true,
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/SECURITY ERROR[\s\S]*tracked by git/);
    expect(readFileSync(join(repo, ".env.local"), "utf8")).toBe("OLD=value\n");
  });

  test("masked TTY paste buffers consecutive secrets without hanging or leaking", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const rawInput = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
    rawInput.isTTY = true;
    rawInput.setRawMode = () => {};
    const out = captureOutput();
    const idVal = "modal-id-pasted";
    const secVal = "modal-sec-pasted";
    // Provider 5 (modal), Preset 1 (checks), both secrets pasted in one chunk, skip run (n)
    rawInput.end(`5\n1\n${idVal}\n${secVal}\nn\n`);

    const res = await runInit({
      cwd: repo,
      env: {},
      io: { input: rawInput, output: out.stream },
      interactive: true,
      hasModalProfile: () => false,
      log: () => {},
    });

    expect(res.status).toBe("created");
    expect(res.envKeysWritten).toEqual(["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]);
    expect(out.text()).not.toContain(idVal);
    expect(out.text()).not.toContain(secVal);
    expect(localEnv("MODAL_TOKEN_ID", repo, {})).toBe(idVal);
    expect(localEnv("MODAL_TOKEN_SECRET", repo, {})).toBe(secVal);
  });

  test("checkAndProtectGitignore adds missing entry, respects existing ignore, and warns on tracked or --no-gitignore", () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const added = checkAndProtectGitignore(repo, ".env.local", { autoAdd: true, isGitRepo: true });
    expect(added.added).toBe(true);
    expect(added.ignored).toBe(true);
    expect(readFileSync(join(repo, ".gitignore"), "utf8")).toContain(".env.local");

    const already = checkAndProtectGitignore(repo, ".env.local", { autoAdd: true, isGitRepo: true });
    expect(already.added).toBe(false);
    expect(already.ignored).toBe(true);

    const noAutoRepo = gitRepo({ "README.md": "hi\n" });
    const warned = checkAndProtectGitignore(noAutoRepo, ".env.local", { autoAdd: false, isGitRepo: true });
    expect(warned.ignored).toBe(false);
    expect(warned.warning).toContain("not ignored");

    const trackedRepo = gitRepo({ "README.md": "hi\n" }, { ".env.local": "DUMMY=local\n" });
    spawnSync("git", ["add", "-f", ".env.local"], { cwd: trackedRepo });
    const tracked = checkAndProtectGitignore(trackedRepo, ".env.local", { autoAdd: true, isGitRepo: true });
    expect(tracked.tracked).toBe(true);
    expect(tracked.warning).toContain("SECURITY WARNING");
    expect(tracked.warning).toContain("git rm --cached");
  });

  test("interactive prompting masks secret and never prints it to output or config", async () => {
    const repo = gitRepo({ "package.json": '{"scripts":{"test":"bun test"}}' });
    const input = new PassThrough();
    const out = captureOutput();
    const secretValue = "ib-demo-key-value";
    // Provider 1 (instabox), Preset 1 (checks), blank machine name, secret, skip first run (n)
    input.end(`1\n1\n\n${secretValue}\nn\n`);

    const logs: string[] = [];
    const res = await runInit({
      cwd: repo,
      env: {},
      io: { input, output: out.stream },
      interactive: true,
      log: (m) => logs.push(m),
    });

    expect(res.status).toBe("created");
    expect(res.provider).toBe("instabox");
    expect(res.envKeysWritten).toEqual(["INSTABOX_API_KEY"]);
    expect(res.gitignore?.added).toBe(true);
    expect(res.firstRun.status).toBe("skipped");

    const configText = readFileSync(res.configPath, "utf8");
    expect(configText).not.toContain(secretValue);
    expect(out.text()).not.toContain(secretValue);
    expect(logs.join("\n")).not.toContain(secretValue);
    expect(JSON.stringify(res)).not.toContain(secretValue);
    expect(localEnv("INSTABOX_API_KEY", repo, {})).toBe(secretValue);
    expect(statSync(join(repo, ".env.local")).mode & 0o777).toBe(0o600);
  });

  test("interactive re-run lets user press Enter to keep existing key without printing it", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const existingSecret = "ib-keep-existing-local";
    writeEnvVars(repo, { INSTABOX_API_KEY: existingSecret });
    writeFileSync(join(repo, "agenthaul.config.mjs"), generateConfigSource(makeSelection()).content);

    const input = new PassThrough();
    const out = captureOutput();
    // Overwrite (3), Instabox (1), checks (1), blank machine, blank secret (keep), skip run (n)
    input.end("3\n1\n1\n\n\nn\n");

    const res = await runInit({
      cwd: repo,
      env: {},
      io: { input, output: out.stream },
      interactive: true,
      log: () => {},
    });

    expect(res.status).toBe("overwritten");
    expect(res.envKeysWritten).toEqual([]);
    expect(out.text()).toContain("press Enter to keep existing");
    expect(out.text()).not.toContain(existingSecret);
    expect(localEnv("INSTABOX_API_KEY", repo, {})).toBe(existingSecret);
  });
});

describe("re-run behavior (keep, extend, overwrite)", () => {
  test("keep preserves existing config and validates it", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const initial = generateConfigSource(makeSelection()).content;
    writeFileSync(join(repo, "agenthaul.config.mjs"), initial);

    const res = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      mode: "keep",
      run: false,
      log: () => {},
    });

    expect(res.status).toBe("kept");
    expect(readFileSync(res.configPath, "utf8")).toBe(initial);
  });

  test("extend merges standalone instabox check + freestyle phone and loads cleanly", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    writeEnvVars(repo, { INSTABOX_API_KEY: "ib-local-key", FREESTYLE_API_KEY: "fs-local-key" });
    const initial = generateConfigSource(makeSelection({ provider: "instabox", section: "check" })).content;
    writeFileSync(join(repo, "agenthaul.config.mjs"), initial);

    const res = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      mode: "extend",
      provider: "freestyle",
      preset: "phone",
      run: false,
      log: () => {},
    });

    expect(res.status).toBe("extended");
    expect(res.section).toBe("phone");
    const loaded = await loadConfig(undefined, repo, { fresh: true });
    expect(normalizeMachineSpecs(loaded.config.check!.machine)[0]!.provider.name).toBe("instabox");
    expect(loaded.config.phone?.machine.provider.name).toBe("freestyle");
  });

  test("extend auto-routes a second check provider (modal) to run", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    writeEnvVars(repo, {
      INSTABOX_API_KEY: "ib-local-key",
      MODAL_TOKEN_ID: "modal-id-local",
      MODAL_TOKEN_SECRET: "modal-sec-local",
    });
    writeFileSync(join(repo, "agenthaul.config.mjs"), generateConfigSource(makeSelection()).content);

    const res = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      mode: "extend",
      provider: "modal",
      preset: "checks",
      run: false,
      log: () => {},
    });

    expect(res.status).toBe("extended");
    expect(res.section).toBe("run");
    const loaded = await loadConfig(undefined, repo, { fresh: true });
    expect(normalizeMachineSpecs(loaded.config.check!.machine)[0]!.provider.name).toBe("instabox");
    expect(normalizeMachineSpecs(loaded.config.run!.machine)[0]!.provider.name).toBe("modal");
  });

  test("extend adds github-actions ios section and scaffolds workflow", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    writeFileSync(join(repo, "agenthaul.config.mjs"), generateConfigSource(makeSelection()).content);

    const res = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      mode: "extend",
      provider: "github-actions",
      preset: "ios",
      run: false,
      checkGhAuth: () => true,
      log: () => {},
    });

    expect(res.status).toBe("extended");
    expect(res.section).toBe("ios");
    expect(res.workflowFiles.length).toBeGreaterThan(0);
    expect(existsSync(join(repo, res.workflowFiles[0]!))).toBe(true);
    const loaded = await loadConfig(undefined, repo, { fresh: true });
    expect(loaded.config.ios?.runner?.name).toBe("github-actions");
  });

  test("extendConfigSource handles sdk/agenthaul imports and objects without trailing commas or with comments", () => {
    const sdkSource = [
      'import { defineConfig, fromEnv, instabox } from "@agenthaul/sdk";',
      "",
      "export default defineConfig({",
      "  check: {",
      '    machine: { provider: instabox({ apiKey: fromEnv("INSTABOX_API_KEY") }), lifetimeMinutes: 30 },',
      '    steps: { test: "bun test" }',
      "  } // trailing comment without comma",
      "});",
      "",
    ].join("\n");
    expect(detectExistingImportMode(sdkSource)).toBe("sdk");
    const extendedSdk = extendConfigSource(
      sdkSource,
      makeSelection({ provider: "freestyle", preset: "phone", section: "phone", importMode: "sdk" }),
    );
    expect(extendedSdk.content).toContain('import { defineConfig, fromEnv, instabox, freestyle } from "@agenthaul/sdk";');
    expect(extendedSdk.content).toContain("  }, // trailing comment without comma");
    expect(extendedSdk.content).toContain("phone: {");

    const pkgSource = [
      'import { instabox } from "agenthaul/instabox";',
      'import { defineConfig } from "agenthaul";',
      "",
      "export default defineConfig({",
      "  check: { machine: { provider: instabox() }, steps: { a: 'true' } }",
      "});",
      "",
    ].join("\n");
    const extendedPkg = extendConfigSource(
      pkgSource,
      makeSelection({ provider: "freestyle", preset: "phone", section: "phone", importMode: "agenthaul" }),
    );
    expect(extendedPkg.content).toContain('import { defineConfig, fromEnv } from "agenthaul";');
    expect(extendedPkg.content).toContain('import { freestyle } from "agenthaul/freestyle";');
    expect(extendedPkg.content).toContain("phone: {");

    // Targets export default defineConfig, not an earlier unused defineConfig call.
    const withUnused = [
      'import { defineConfig, instabox } from "@agenthaul/sdk";',
      "const unused = defineConfig({});",
      "export default defineConfig({",
      "  check: { machine: { provider: instabox() }, steps: { a: 'true' } },",
      "});",
      "",
    ].join("\n");
    const extendedExported = extendConfigSource(
      withUnused,
      makeSelection({ provider: "freestyle", preset: "phone", section: "phone", importMode: "sdk" }),
    );
    expect(extendedExported.content).toContain("const unused = defineConfig({});");
    expect(extendedExported.content.indexOf("phone: {")).toBeGreaterThan(
      extendedExported.content.indexOf("export default defineConfig({"),
    );

    // Supports quoted "config": { ... } and never falls back to outer SDK wrapper.
    const quotedSdk = 'export default { "agenthaulSdk": 1, "config": { check: { steps: {} } } };\n';
    const extendedQuoted = extendConfigSource(
      quotedSdk,
      makeSelection({ provider: "freestyle", preset: "phone", section: "phone", importMode: "standalone" }),
    );
    expect(extendedQuoted.content).toContain('"config": {');
    expect(extendedQuoted.content.indexOf("phone: {")).toBeLessThan(extendedQuoted.content.lastIndexOf("}"));

    const missingInner = "export default { agenthaulSdk: 1 };\n";
    expect(() =>
      extendConfigSource(
        missingInner,
        makeSelection({ provider: "freestyle", preset: "phone", section: "phone", importMode: "standalone" }),
      ),
    ).toThrow(/Could not safely locate/);

    // Aliased import adds unaliased binding when generated code calls freestyle().
    const aliased = [
      'import { defineConfig, freestyle as fs } from "@agenthaul/sdk";',
      "export default defineConfig({",
      "  check: { machine: { provider: fs() }, steps: { a: 'true' } },",
      "});",
      "",
    ].join("\n");
    const extendedAliased = extendConfigSource(
      aliased,
      makeSelection({ provider: "freestyle", preset: "phone", section: "phone", importMode: "sdk" }),
    );
    expect(extendedAliased.content).toContain("freestyle as fs, fromEnv, freestyle");
  });

  test("extend rejects ambiguous export and leaves valid config and .env.local untouched on post-write validation failure", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    writeEnvVars(repo, { INSTABOX_API_KEY: "ib-orig-local" });
    const validConfig = generateConfigSource(makeSelection()).content;
    const file = join(repo, "agenthaul.config.mjs");
    writeFileSync(file, validConfig);

    // Codespaces validates repo format when resolved inside validateConfigSource (after generation).
    await expect(
      runInit({
        cwd: repo,
        env: {},
        nonInteractive: true,
        mode: "extend",
        provider: "codespaces",
        preset: "checks",
        repo: "not-a-valid-repo",
        run: false,
        checkGhAuth: () => true,
        log: () => {},
      }),
    ).rejects.toThrow(/Invalid repo/);
    expect(readFileSync(file, "utf8")).toBe(validConfig);
    expect(localEnv("INSTABOX_API_KEY", repo, {})).toBe("ib-orig-local");

    // Valid exported identifier (cannot be edited safely).
    const validIdentConfig = [
      `const cfg = ${validConfig.replace(/^\/\/.*\n/, "").replace("export default ", "")}`,
      "export default cfg;",
      "",
    ].join("\n");
    writeFileSync(file, validIdentConfig);
    await expect(
      runInit({
        cwd: repo,
        env: { FREESTYLE_API_KEY: "fs-local-key" },
        nonInteractive: true,
        mode: "extend",
        provider: "freestyle",
        preset: "phone",
        writeEnv: true,
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/Could not safely locate/);
    expect(readFileSync(file, "utf8")).toBe(validIdentConfig);
    expect(localEnv("FREESTYLE_API_KEY", repo, {})).toBeUndefined();
  });

  test("interactive instabox t3os with persistent machine name generates both check and workspace", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const input = new PassThrough();
    const out = captureOutput();
    // Provider 1 (instabox), Preset 2 (t3os), machine name "dev-box", key, skip run (n)
    input.end("1\n2\ndev-box\nib-t3os-local\nn\n");

    const res = await runInit({
      cwd: repo,
      env: {},
      io: { input, output: out.stream },
      interactive: true,
      log: () => {},
    });

    expect(res.section).toBe("check");
    expect(res.extraSections).toEqual(["workspace"]);
    const loaded = await loadConfig(undefined, repo, { fresh: true });
    expect(loaded.config.check?.machine).toMatchObject({ persistent: { name: "dev-box" } });
    expect(loaded.config.workspace?.machine).toMatchObject({ persistent: { name: "dev-box" } });
  });

  test("rejects custom --env-file, preserves explicit --config on overwrite, and removes superseded config on format change", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    await expect(
      runInit({
        cwd: repo,
        env: { INSTABOX_API_KEY: "ib-local-key" },
        nonInteractive: true,
        provider: "instabox",
        envFile: "secrets/setup.env",
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/Custom --env-file/);

    // Explicit --config overwrite targets custom.mjs, leaving default agenthaul.config.mjs untouched.
    const defaultCfg = join(repo, "agenthaul.config.mjs");
    const defaultContent = generateConfigSource(makeSelection()).content;
    writeFileSync(defaultCfg, defaultContent);
    const customCfg = join(repo, "custom.mjs");
    writeFileSync(customCfg, defaultContent);
    writeEnvVars(repo, { INSTABOX_API_KEY: "ib-local-key", FREESTYLE_API_KEY: "fs-local-key" });

    const customRes = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      mode: "overwrite",
      configPath: "custom.mjs",
      provider: "freestyle",
      preset: "phone",
      run: false,
      log: () => {},
    });
    expect(customRes.configPath).toBe(customCfg);
    expect(readFileSync(defaultCfg, "utf8")).toBe(defaultContent);
    expect(readFileSync(customCfg, "utf8")).toContain("phone:");

    // Overwriting agenthaul.config.ts with --format mjs removes superseded .ts file.
    const tsRepo = gitRepo({ "README.md": "hi\n" });
    writeEnvVars(tsRepo, { INSTABOX_API_KEY: "ib-local-key" });
    const tsCfg = join(tsRepo, "agenthaul.config.ts");
    writeFileSync(tsCfg, generateConfigSource(makeSelection({ format: "ts" })).content);
    const mjsRes = await runInit({
      cwd: tsRepo,
      env: {},
      nonInteractive: true,
      mode: "overwrite",
      format: "mjs",
      provider: "instabox",
      preset: "checks",
      run: false,
      log: () => {},
    });
    expect(mjsRes.configPath).toBe(join(tsRepo, "agenthaul.config.mjs"));
    expect(existsSync(tsCfg)).toBe(false);
    expect(discoverConfig(tsRepo)).toBe(join(tsRepo, "agenthaul.config.mjs"));
  });

  test("init --mode keep --run respects config.sync.exclude during smoke run", async () => {
    const fakeHome = tempDir("agenthaul-sync-keep-");
    const repo = gitRepo(
      { "README.md": "hi\n" },
      { "private/secret.txt": "skip-me\n" },
    );
    const cfgContent = `
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const home = ${JSON.stringify(fakeHome)};
const provider = {
  name: "fake-sync",
  maxExecMs: 60000,
  async create() { return "m1"; },
  async lookup() { return { id: "m1", state: "running" }; },
  async wake() {},
  async exec(_id, script) {
    const r = spawnSync("bash", ["-c", script], { env: { ...process.env, HOME: home }, cwd: home });
    return { code: r.status ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: false };
  },
  async write(_id, path, data) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  },
  async read(_id, path) { return readFileSync(path); },
  async destroy() {},
};
export default {
  check: { machine: { provider, lifetimeMinutes: 5 }, steps: { ok: "true" } },
  sync: { exclude: ["private/**"] },
};
`;
    writeFileSync(join(repo, "agenthaul.config.mjs"), cfgContent);

    const res = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      mode: "keep",
      run: true,
      log: () => {},
    });

    expect(res.status).toBe("kept");
    expect(res.firstRun.status).toBe("ok");
    // Verify the excluded file was never extracted into the remote workspace.
    const checkExcluded = spawnSync("find", [fakeHome, "-name", "secret.txt"]);
    expect(checkExcluded.stdout.toString("utf8").trim()).toBe("");
    const checkReadme = spawnSync("find", [fakeHome, "-name", "README.md"]);
    expect(checkReadme.stdout.toString("utf8").trim()).not.toBe("");
  });

  test("overwrite (--force) replaces existing config and non-interactive re-run requires --mode", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    writeEnvVars(repo, { INSTABOX_API_KEY: "ib-local-key", FREESTYLE_API_KEY: "fs-local-key" });
    writeFileSync(join(repo, "agenthaul.config.mjs"), generateConfigSource(makeSelection()).content);

    await expect(
      runInit({
        cwd: repo,
        env: {},
        nonInteractive: true,
        provider: "freestyle",
        preset: "phone",
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/--mode keep, --mode extend, or --mode overwrite/);

    const overwritten = await runInit({
      cwd: repo,
      env: {},
      nonInteractive: true,
      force: true,
      provider: "freestyle",
      preset: "phone",
      run: false,
      log: () => {},
    });
    expect(overwritten.status).toBe("overwritten");
    const loaded = await loadConfig(undefined, repo, { fresh: true });
    expect(loaded.config.phone?.machine.provider.name).toBe("freestyle");
    expect(loaded.config.check).toBeUndefined();
  });
});

describe("non-interactive mode and capability rejection", () => {
  test("supports env vars, fails fast on missing credentials/host, and rejects invalid capabilities", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });

    // Missing INSTABOX_API_KEY
    await expect(
      runInit({
        cwd: repo,
        env: { AGENTHAUL_INIT_PROVIDER: "instabox", AGENTHAUL_INIT_PRESET: "checks" },
        nonInteractive: true,
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/INSTABOX_API_KEY/);

    // Missing SSH host
    await expect(
      runInit({
        cwd: repo,
        env: {},
        nonInteractive: true,
        provider: "ssh",
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/--host/);

    // Non-KVM phone preset rejected before prompting for keys
    await expect(
      runInit({
        cwd: repo,
        env: {},
        nonInteractive: true,
        provider: "instabox",
        preset: "phone",
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/does not support KVM/);

    // Persistent modal machine rejected
    await expect(
      runInit({
        cwd: repo,
        env: {},
        nonInteractive: true,
        provider: "modal",
        machine: "my-box",
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/does not support persistent machines/);

    // GPU on instabox rejected
    await expect(
      runInit({
        cwd: repo,
        env: {},
        nonInteractive: true,
        provider: "instabox",
        gpu: "T4",
        run: false,
        log: () => {},
      }),
    ).rejects.toThrow(/does not support GPUs/);
  });

  test("CLI --json --no-run emits valid JSON without secrets and skips first run", async () => {
    const repo = gitRepo({ "README.md": "hi\n" });
    const dummyKey = "ib-json-dummy-local";
    const r = await runCliAsync(
      ["init", "--non-interactive", "--provider", "instabox", "--preset", "t3os", "--write-env", "--no-run", "--json"],
      { cwd: repo, env: { ...process.env, INSTABOX_API_KEY: dummyKey } },
    );
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain(dummyKey);
    expect(r.stderr).not.toContain(dummyKey);
    const parsed = JSON.parse(r.stdout) as {
      status: string;
      provider: string;
      preset: string;
      firstRun: { status: string };
      nextCommands: string[];
    };
    expect(parsed.status).toBe("created");
    expect(parsed.provider).toBe("instabox");
    expect(parsed.preset).toBe("t3os");
    expect(parsed.firstRun.status).toBe("skipped");
    expect(parsed.nextCommands.length).toBeGreaterThan(0);
  });

  test("end-to-end subprocess goes from empty git repo to green first run against mock Instabox API", async () => {
    const fakeHome = tempDir("agenthaul-mock-ib-");
    const dummyKey = "ib-e2e-dummy-local";
    const requests: string[] = [];
    const uploadedPaths: string[] = [];
    let deletedId: string | undefined;

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push(`${req.method} ${url.pathname}`);
      if (req.headers["x-api-key"] !== dummyKey) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "bad key" } }));
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);

        if (req.method === "POST" && url.pathname === "/v1/machines") {
          const parsed = JSON.parse(body.toString("utf8")) as { templateId?: string };
          expect(parsed.templateId).toBe("t3os");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "op-create", machineId: "m-e2e", state: "succeeded" }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/v1/machines/m-e2e") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "m-e2e", name: "m-e2e", state: "running" }));
          return;
        }
        if (req.method === "PUT" && url.pathname === "/v1/machines/m-e2e/files") {
          const remotePath = url.searchParams.get("path") ?? "";
          uploadedPaths.push(remotePath);
          mkdirSync(dirname(remotePath), { recursive: true });
          writeFileSync(remotePath, body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        if (req.method === "GET" && url.pathname === "/v1/machines/m-e2e/files/content") {
          const remotePath = url.searchParams.get("path") ?? "";
          if (!existsSync(remotePath)) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: "not_found" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(readFileSync(remotePath));
          return;
        }
        if (req.method === "POST" && url.pathname === "/v1/machines/m-e2e/exec") {
          const parsed = JSON.parse(body.toString("utf8")) as { argv: string[] };
          const script = parsed.argv[2] ?? "";
          const result = spawnSync("bash", ["-c", script], {
            env: { ...process.env, HOME: fakeHome },
            cwd: fakeHome,
          });
          res.writeHead(200, { "content-type": "text/event-stream" });
          const stdout = result.stdout.toString("utf8");
          const stderr = result.stderr.toString("utf8");
          if (stdout) res.write(`event: stdout\ndata: ${JSON.stringify({ data: stdout })}\n\n`);
          if (stderr) res.write(`event: stderr\ndata: ${JSON.stringify({ data: stderr })}\n\n`);
          res.write(`event: exit\ndata: ${JSON.stringify({ exitCode: result.status ?? 1, timedOut: false })}\n\n`);
          res.end();
          return;
        }
        if (req.method === "DELETE" && url.pathname === "/v1/machines/m-e2e") {
          deletedId = "m-e2e";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "op-del", machineId: "m-e2e", state: "succeeded" }));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: url.pathname } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind mock server");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const repo = gitRepo({ "index.js": "console.log('hi');\n" });
      const r = await runCliAsync(
        ["init", "--non-interactive", "--provider", "instabox", "--preset", "t3os", "--write-env"],
        {
          cwd: repo,
          env: {
            ...process.env,
            INSTABOX_API_KEY: dummyKey,
            INSTABOX_API_URL: baseUrl,
          },
        },
      );

      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain(dummyKey);
      expect(r.stderr).not.toContain(dummyKey);
      expect(r.stderr).toContain("agenthaul ready");
      expect(r.stderr).toContain("First remote run succeeded on instabox");

      const cfgPath = join(repo, "agenthaul.config.mjs");
      expect(r.stdout.trim()).toBe(cfgPath);
      expect(existsSync(cfgPath)).toBe(true);
      const cfgText = readFileSync(cfgPath, "utf8");
      expect(cfgText).toContain('template: "t3os"');
      expect(cfgText).not.toContain("import ");
      expect(cfgText).not.toContain(dummyKey);

      expect(statSync(join(repo, ".env.local")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toContain(".env.local");

      expect(requests).toContain("POST /v1/machines");
      expect(requests).toContain("POST /v1/machines/m-e2e/exec");
      expect(deletedId).toBe("m-e2e");
      // Confirm .env.local was never uploaded inside the workspace tarball
      const tarPath = uploadedPaths.find((p) => p.endsWith(".tgz"));
      expect(tarPath).toBeDefined();
      if (tarPath && existsSync(tarPath)) {
        const list = spawnSync("tar", ["-tzf", tarPath]);
        expect(list.stdout.toString("utf8")).toContain("index.js");
        expect(list.stdout.toString("utf8")).not.toContain(".env.local");
      }
    } finally {
      server.close();
    }
  });
});

describe("InitProviderId type coverage", () => {
  test("every INIT_PROVIDERS id resolves", () => {
    const ids: InitProviderId[] = INIT_PROVIDERS.map((p) => p.id);
    for (const id of ids) expect(resolveProviderOption(id)?.id).toBe(id);
  });
});
