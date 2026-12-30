import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { AgenthaulConfig } from "../src/config.js";
import { ProviderError, type Provider } from "../src/core/provider.js";
import { openLedger } from "../src/core/usage.js";
import { formatDoctorReport, maskSecret, redactSecrets, runDoctor } from "../src/doctor.js";
import { gitRepo, localProvider, tempDir } from "./helpers.js";

function makeMockProvider(
  name: string,
  overrides: Partial<Provider> = {},
): Provider {
  const base = localProvider(tempDir());
  return {
    ...base,
    name,
    async list() {
      return [];
    },
    ...overrides,
  };
}

function createSqliteDb(path: string, sql: string): void {
  const load = createRequire(import.meta.url);
  const Driver: new (file: string) => { exec(s: string): void; close(): void } = process.versions.bun
    ? load("bun:sqlite").Database
    : load("node:sqlite").DatabaseSync;
  const conn = new Driver(path);
  try {
    conn.exec(sql);
  } finally {
    conn.close();
  }
}

describe("doctor secret masking and redaction", () => {
  test("masks short, medium, and long secrets without exposing raw values", () => {
    expect(maskSecret("")).toBe("");
    expect(maskSecret("short")).toBe("****");
    expect(maskSecret("elevenchars")).toBe("****");
    expect(maskSecret("twelve-chars")).toBe("tw...rs");
    expect(maskSecret("ib_live_CANARY_SECRET_123456")).toBe("ib_l...3456");
    expect(maskSecret("ib_live_CANARY_SECRET_123456")).not.toContain("CANARY_SECRET");
  });

  test("redacts explicit secrets and common token patterns from messages", () => {
    const raw = "Auth failed for Bearer secret-bearer-val with key my_canary_token_999 and https://u:pass@host/x";
    const cleaned = redactSecrets(raw, ["my_canary_token_999"]);
    expect(cleaned).not.toContain("secret-bearer-val");
    expect(cleaned).not.toContain("my_canary_token_999");
    expect(cleaned).not.toContain(":pass@");
    expect(cleaned).toContain("[redacted]");
  });
});

describe("runDoctor checks", () => {
  test("passes all six checks on a healthy setup and masks credentials", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({
        mcpServers: {
          agenthaul: { command: "bunx", args: ["agenthaul", "mcp"] },
        },
      }),
    });
    const home = tempDir();
    const dbPath = join(home, ".agenthaul", "agenthaul.db");
    openLedger(dbPath);

    const secret = "ib_live_CANARY_INSTABOX_SECRET_987654321";
    const cacheSecret = "tb_CANARY_TURBO_SECRET_123456789";
    const provider = makeMockProvider("instabox");
    const config: AgenthaulConfig = {
      check: {
        machine: { provider, persistent: { name: "agenthaul" } },
        steps: { test: "bun test" },
      },
      cache: {
        url: "https://cache.example.com",
        token: cacheSecret,
      },
    };

    const report = await runDoctor({
      cwd: repo,
      config,
      homeDir: home,
      ledgerPath: dbPath,
      env: (name) => (name === "INSTABOX_API_KEY" ? secret : undefined),
      checkMcpTrust: () => true,
    });

    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 0, total: 6 });
    expect(report.checks.map((c) => c.id)).toEqual([
      "config",
      "credentials",
      "reachability",
      "capabilities",
      "ledger",
      "mcp",
    ]);
    for (const check of report.checks) {
      expect(check.status).toBe("pass");
    }

    const formatted = formatDoctorReport(report);
    const json = JSON.stringify(report);

    // Masked prefix/suffix shown, raw secret NEVER appears anywhere.
    expect(formatted).toContain("ib_l...4321");
    expect(formatted).toContain("tb_C...6789");
    expect(formatted).not.toContain(secret);
    expect(formatted).not.toContain(cacheSecret);
    expect(formatted).not.toContain("CANARY_INSTABOX_SECRET");
    expect(formatted).not.toContain("CANARY_TURBO_SECRET");
    expect(json).not.toContain(secret);
    expect(json).not.toContain(cacheSecret);
    expect(json).not.toContain("CANARY_INSTABOX_SECRET");
    expect(json).not.toContain("CANARY_TURBO_SECRET");
    expect(formatted).toContain("Doctor: 6 passed, 0 warnings, 0 failed.");
  });

  test("fails config check with Fix line when config is missing or has unknown keys", async () => {
    const emptyRepo = gitRepo({});
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const missingReport = await runDoctor({
      cwd: emptyRepo,
      homeDir: home,
      ledgerPath: dbPath,
      checkMcpTrust: () => false,
    });

    expect(missingReport.ok).toBe(false);
    const configCheck = missingReport.checks.find((c) => c.id === "config");
    expect(configCheck?.status).toBe("fail");
    expect(configCheck?.fix).toContain("agenthaul init");
    // Ledger still runs even when config is missing.
    expect(missingReport.checks.find((c) => c.id === "ledger")?.status).toBe("pass");
    const rendered = formatDoctorReport(missingReport);
    expect(rendered).toContain("FAIL");
    expect(rendered).toContain("Fix: Run `agenthaul init`");

    const typoRepo = gitRepo({
      "agenthaul.config.mjs": "export default { chek: {}, unknownFlag: true };\n",
    });
    const typoReport = await runDoctor({
      cwd: typoRepo,
      homeDir: home,
      ledgerPath: dbPath,
      checkMcpTrust: () => false,
    });
    expect(typoReport.ok).toBe(false);
    const typoCheck = typoReport.checks.find((c) => c.id === "config");
    expect(typoCheck?.status).toBe("fail");
    expect(typoCheck?.summary).toMatch(/Unrecognized keys?:/);
    expect(typoCheck?.details?.unknownKeys).toBe(true);
    expect(typoCheck?.fix).toContain("unrecognized key");
  });

  test("fails credentials check when required provider keys are missing and redacts echoed secrets on reachability failure", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const missingKeyReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: makeMockProvider("freestyle") },
          steps: { test: "true" },
        },
      },
      env: () => undefined,
      skipReachability: true,
    });
    expect(missingKeyReport.ok).toBe(false);
    const credCheck = missingKeyReport.checks.find((c) => c.id === "credentials");
    expect(credCheck?.status).toBe("fail");
    expect(credCheck?.summary).toContain("FREESTYLE_API_KEY missing");
    expect(credCheck?.fix).toContain("FREESTYLE_API_KEY");

    const leakedSecret = "fs_live_RAW_SECRET_CANARY_777777";
    const leakyProvider = makeMockProvider("freestyle", {
      async list() {
        throw new ProviderError(`Auth failed with token ${leakedSecret}`, "unavailable", "freestyle");
      },
    });
    const leakReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: leakyProvider },
          steps: { test: "true" },
        },
      },
      env: (name) => (name === "FREESTYLE_API_KEY" ? leakedSecret : undefined),
    });
    expect(leakReport.ok).toBe(false);
    const reachCheck = leakReport.checks.find((c) => c.id === "reachability");
    expect(reachCheck?.status).toBe("fail");
    expect(reachCheck?.fix).toBeTruthy();

    const fullJson = JSON.stringify(leakReport);
    const fullText = formatDoctorReport(leakReport);
    expect(fullJson).not.toContain(leakedSecret);
    expect(fullText).not.toContain(leakedSecret);
    expect(fullJson).toContain("[redacted]");
  });

  test("enforces bounded reachability timeout and supports lookup fallback and skipReachability", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const hangingProvider = makeMockProvider("ssh", {
      list() {
        return new Promise(() => {
          // Never resolves.
        });
      },
    });
    const started = Date.now();
    const timeoutReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: hangingProvider },
          steps: { test: "true" },
        },
      },
      reachabilityTimeoutMs: 40,
      env: () => undefined,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(timeoutReport.ok).toBe(false);
    const reach = timeoutReport.checks.find((c) => c.id === "reachability");
    expect(reach?.status).toBe("fail");
    expect(reach?.summary).toMatch(/Timed out after 40ms/);
    expect(reach?.fix).toContain("network connectivity");

    // Provider without list() falls back to lookup().
    const lookupOnlyProvider = localProvider(tempDir());
    const lookupReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: lookupOnlyProvider, persistent: { name: "local" } },
          steps: { test: "true" },
        },
      },
      env: () => undefined,
    });
    expect(lookupReport.ok).toBe(true);
    expect(lookupReport.checks.find((c) => c.id === "reachability")?.status).toBe("pass");

    // Offline / skipReachability marks reachability as warn without failing ok.
    const offlineReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: hangingProvider },
          steps: { test: "true" },
        },
      },
      skipReachability: true,
      env: () => undefined,
    });
    expect(offlineReport.ok).toBe(true);
    expect(offlineReport.checks.find((c) => c.id === "reachability")?.status).toBe("warn");
  });

  test("reports capability mismatches in capabilities check without failing config schema check", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const report = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        phone: {
          machine: { provider: makeMockProvider("instabox"), lifetimeMinutes: 60 },
        },
      },
      env: (name) => (name === "INSTABOX_API_KEY" ? "ib_live_test_key_1234567890" : undefined),
    });

    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "config")?.status).toBe("pass");
    const capCheck = report.checks.find((c) => c.id === "capabilities");
    expect(capCheck?.status).toBe("fail");
    expect(capCheck?.summary).toContain("does not support KVM");
    expect(capCheck?.fix).toContain("Freestyle");
  });

  test("validates SQLite ledger health: corrupt file, foreign DB, non-WAL mode, and not-yet-created path", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const baseOpts = {
      cwd: repo,
      homeDir: home,
      config: {
        check: {
          machine: { provider: makeMockProvider("ssh") },
          steps: { test: "true" },
        },
      } satisfies AgenthaulConfig,
      env: () => undefined,
    };

    // 1. Corrupt non-SQLite file -> fail with Fix.
    const corruptPath = join(tempDir(), "corrupt.db");
    writeFileSync(corruptPath, "definitely not a sqlite database");
    const corruptReport = await runDoctor({ ...baseOpts, ledgerPath: corruptPath });
    expect(corruptReport.ok).toBe(false);
    const corruptCheck = corruptReport.checks.find((c) => c.id === "ledger");
    expect(corruptCheck?.status).toBe("fail");
    expect(corruptCheck?.fix).toContain("corrupted");

    // 2. Valid SQLite file owned by another application -> fail with Fix.
    const foreignPath = join(tempDir(), "foreign.db");
    createSqliteDb(foreignPath, "CREATE TABLE other(id INTEGER PRIMARY KEY); PRAGMA application_id=42;");
    const foreignReport = await runDoctor({ ...baseOpts, ledgerPath: foreignPath });
    expect(foreignReport.ok).toBe(false);
    const foreignCheck = foreignReport.checks.find((c) => c.id === "ledger");
    expect(foreignCheck?.status).toBe("fail");
    expect(foreignCheck?.summary).toContain("not an Agenthaul database");
    expect(foreignCheck?.fix).toContain("usage.ledgerPath");

    // 3. Valid Agenthaul DB switched out of WAL mode -> warn with Fix, ok stays true.
    const nonWalPath = join(tempDir(), "nonwal.db");
    const db = openLedger(nonWalPath);
    db.exec("PRAGMA journal_mode=DELETE;");
    const nonWalReport = await runDoctor({ ...baseOpts, ledgerPath: nonWalPath });
    expect(nonWalReport.ok).toBe(true);
    const nonWalCheck = nonWalReport.checks.find((c) => c.id === "ledger");
    expect(nonWalCheck?.status).toBe("warn");
    expect(nonWalCheck?.summary).toContain('journal_mode is "delete"');
    expect(nonWalCheck?.fix).toContain("agenthaul usage");

    // 4. Not yet created in a writable directory -> pass.
    const freshPath = join(tempDir(), "nested", "agenthaul.db");
    const freshReport = await runDoctor({ ...baseOpts, ledgerPath: freshPath });
    expect(freshReport.ok).toBe(true);
    expect(freshReport.checks.find((c) => c.id === "ledger")?.status).toBe("pass");
  });

  test("checks MCP registration status for valid, missing, and malformed .mcp.json", async () => {
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);
    const config: AgenthaulConfig = {
      check: {
        machine: { provider: makeMockProvider("ssh") },
        steps: { test: "true" },
      },
    };

    // Missing .mcp.json and untrusted -> warn with Fix (non-fatal).
    const unregisteredRepo = gitRepo({});
    const warnReport = await runDoctor({
      cwd: unregisteredRepo,
      homeDir: home,
      ledgerPath: dbPath,
      config,
      env: () => undefined,
      checkMcpTrust: () => false,
    });
    expect(warnReport.ok).toBe(true);
    const mcpWarn = warnReport.checks.find((c) => c.id === "mcp");
    expect(mcpWarn?.status).toBe("warn");
    expect(mcpWarn?.fix).toContain("agenthaul mcp init");

    // Malformed .mcp.json -> fail with Fix.
    const brokenRepo = gitRepo({ ".mcp.json": "{ not valid json" });
    const failReport = await runDoctor({
      cwd: brokenRepo,
      homeDir: home,
      ledgerPath: dbPath,
      config,
      env: () => undefined,
      checkMcpTrust: () => false,
    });
    expect(failReport.ok).toBe(false);
    const mcpFail = failReport.checks.find((c) => c.id === "mcp");
    expect(mcpFail?.status).toBe("fail");
    expect(mcpFail?.fix).toContain("agenthaul mcp init --force");
  });
});

describe("CLI doctor command", () => {
  const cliPath = join(import.meta.dir, "../src/cli.ts");

  test("outputs structured JSON to stdout with --json and exits 0 when healthy", () => {
    const home = tempDir();
    const dbPath = join(home, ".agenthaul", "agenthaul.db");
    mkdirSync(join(home, ".agenthaul"), { recursive: true });
    openLedger(dbPath);

    const secret = "ib_live_CLI_CANARY_SECRET_55555555";
    const repo = gitRepo(
      {
        ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "bunx", args: ["agenthaul", "mcp"] } } }),
        "agenthaul.config.mjs": `
export default {
  check: {
    machine: {
      provider: {
        name: "instabox",
        maxExecMs: 60000,
        async create() { return "m1"; },
        async lookup() { return { id: "m1", state: "running" }; },
        async wake() {},
        async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
        async write() {},
        async read() { return new Uint8Array(); },
        async destroy() {},
        async list() { return []; },
      },
    },
    steps: { test: "true" },
  },
};
`,
      },
      { ".env.local": `INSTABOX_API_KEY=${secret}\n` },
    );

    const res = spawnSync(process.execPath, [cliPath, "doctor", "--json"], {
      cwd: repo,
      env: { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: dbPath },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).not.toContain(secret);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      summary: { pass: number; warn: number; fail: number; total: number };
      checks: { id: string; status: string }[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.fail).toBe(0);
    expect(parsed.checks.map((c) => c.id)).toEqual([
      "config",
      "credentials",
      "reachability",
      "capabilities",
      "ledger",
      "mcp",
    ]);
  });

  test("exits non-zero and prints Fix lines in human mode when required checks fail", () => {
    const home = tempDir();
    const dbPath = join(home, ".agenthaul", "agenthaul.db");
    openLedger(dbPath);
    const repo = gitRepo({});

    const human = spawnSync(process.execPath, [cliPath, "doctor"], {
      cwd: repo,
      env: { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: dbPath },
      encoding: "utf8",
    });
    expect(human.status).toBe(1);
    expect(human.stdout).toContain("STATUS");
    expect(human.stdout).toContain("FAIL");
    expect(human.stdout).toContain("Fix:");
    expect(human.stdout).toContain("Doctor:");

    const json = spawnSync(process.execPath, [cliPath, "doctor", "--json"], {
      cwd: repo,
      env: { ...process.env, HOME: home, AGENTHAUL_USAGE_LEDGER: dbPath },
      encoding: "utf8",
    });
    expect(json.status).toBe(1);
    const parsed = JSON.parse(json.stdout) as { ok: boolean; checks: { id: string; status: string; fix?: string }[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.checks.find((c) => c.id === "config")?.status).toBe("fail");
    expect(parsed.checks.find((c) => c.id === "config")?.fix).toBeTruthy();
  });
});
