import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgenthaulConfig } from "../src/config.js";
import { inspectDatabase } from "../src/core/database.js";
import { ProviderError, recordCredentialPresence, type Provider } from "../src/core/provider.js";
import { RunnerError, type BatchRunner } from "../src/core/runner.js";
import { openLedger } from "../src/core/usage.js";
import { formatDoctorReport, maskSecret, redactSecrets, runDoctor } from "../src/doctor.js";
import { freestyle } from "../src/providers/freestyle.js";
import { instabox } from "../src/providers/instabox.js";
import { ssh } from "../src/providers/ssh.js";
import { codemagic } from "../src/runners/codemagic.js";
import { githubActions } from "../src/runners/github-actions.js";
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

async function closedLocalPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 1;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function makeMockRunner(name: string, statusFn: BatchRunner["status"]): BatchRunner {
  return {
    name,
    async trigger() {
      return { id: "1" };
    },
    status: statusFn,
    async cancel() {},
    async logs() {
      return "";
    },
    async artifacts() {
      return [];
    },
    async downloadArtifact() {
      return new Uint8Array();
    },
  };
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

  test("omits .mcp.json args from doctor output so inline credentials never leak", async () => {
    const canary = "CANARY_MCP_ARG_SECRET_991122";
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({
        mcpServers: {
          agenthaul: {
            command: "env",
            args: [`INSTABOX_API_KEY=${canary}`, "agenthaul", "mcp"],
          },
        },
      }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const report = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: makeMockProvider("ssh") },
          steps: { test: "true" },
        },
      },
      env: () => undefined,
      checkMcpTrust: () => false,
    });

    expect(report.ok).toBe(true);
    const mcpCheck = report.checks.find((c) => c.id === "mcp");
    expect(mcpCheck?.status).toBe("pass");
    expect(mcpCheck?.details?.command).toBe("env");

    const formatted = formatDoctorReport(report);
    const json = JSON.stringify(report);
    expect(formatted).not.toContain(canary);
    expect(json).not.toContain(canary);
    expect(formatted).not.toContain("INSTABOX_API_KEY=");
    expect(json).not.toContain("INSTABOX_API_KEY=");
  });

  test("inspectDatabase opens read-only and leaves main DB and existing WAL bytes unchanged", () => {
    const dir = tempDir();
    const srcPath = join(dir, "source.db");
    const db = openLedger(srcPath);
    db.exec("PRAGMA wal_autocheckpoint=0;");
    db.run("INSERT INTO imports(source, skipped) VALUES(?, ?)", "wal-test-source", 0);

    const srcWal = `${srcPath}-wal`;
    expect(existsSync(srcWal)).toBe(true);
    expect(readFileSync(srcWal).length).toBeGreaterThan(0);

    // Copy both main DB and uncheckpointed WAL to an isolated path with no open writer.
    const snapDir = tempDir();
    const snapPath = join(snapDir, "snapshot.db");
    const snapWal = `${snapPath}-wal`;
    copyFileSync(srcPath, snapPath);
    copyFileSync(srcWal, snapWal);

    const mainBefore = readFileSync(snapPath);
    const walBefore = readFileSync(snapWal);

    const info = inspectDatabase(snapPath);
    expect(info.exists).toBe(true);
    expect(info.readable).toBe(true);
    expect(info.validApplicationId).toBe(true);
    expect(info.integrityOk).toBe(true);

    // Read-only close must not checkpoint WAL into the main DB or truncate/delete the WAL.
    expect(Buffer.compare(readFileSync(snapPath), mainBefore)).toBe(0);
    expect(existsSync(snapWal)).toBe(true);
    expect(Buffer.compare(readFileSync(snapWal), walBefore)).toBe(0);
  });

  test("distinguishes locked and permission-denied SQLite ledgers from database corruption", async () => {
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

    // 1. Locked DB held by BEGIN EXCLUSIVE in rollback-journal mode -> retry guidance, NOT corruption deletion advice.
    const lockedPath = join(tempDir(), "locked.db");
    const lockedDb = openLedger(lockedPath);
    lockedDb.exec("PRAGMA journal_mode=DELETE;");
    const load = createRequire(import.meta.url);
    const Driver: new (file: string) => { exec(s: string): void; close(): void } = process.versions.bun
      ? load("bun:sqlite").Database
      : load("node:sqlite").DatabaseSync;
    const holder = new Driver(lockedPath);
    holder.exec("BEGIN EXCLUSIVE;");
    try {
      const lockedReport = await runDoctor({ ...baseOpts, ledgerPath: lockedPath });
      expect(lockedReport.ok).toBe(false);
      const ledger = lockedReport.checks.find((c) => c.id === "ledger");
      expect(ledger?.status).toBe("fail");
      expect(ledger?.details?.errorKind).toBe("locked");
      expect(ledger?.summary).toMatch(/locked/i);
      expect(ledger?.fix).toMatch(/wait|re-run/i);
      expect(ledger?.fix).not.toMatch(/corrupt|remove/i);
    } finally {
      try { holder.exec("ROLLBACK;"); } catch { /* ignore */ }
      holder.close();
    }

    // 2. Unreadable DB permissions (non-root) -> permission guidance, NOT corruption deletion advice.
    if (process.getuid && process.getuid() !== 0) {
      const permPath = join(tempDir(), "unreadable.db");
      openLedger(permPath);
      chmodSync(permPath, 0o000);
      try {
        const permReport = await runDoctor({ ...baseOpts, ledgerPath: permPath });
        expect(permReport.ok).toBe(false);
        const ledger = permReport.checks.find((c) => c.id === "ledger");
        expect(ledger?.status).toBe("fail");
        expect(ledger?.details?.errorKind).toBe("permission");
        expect(ledger?.summary).toMatch(/permission/i);
        expect(ledger?.fix).toMatch(/permission/i);
        expect(ledger?.fix).not.toMatch(/corrupt|remove/i);
      } finally {
        chmodSync(permPath, 0o600);
      }
    }
  });

  test("preserves distinct provider and runner instances that share a name during reachability", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const healthyProvider = makeMockProvider("instabox", {
      async list() {
        return [];
      },
    });
    const failingProvider = makeMockProvider("instabox", {
      async list() {
        throw new ProviderError("second instabox account unreachable", "unavailable", "instabox");
      },
    });

    const healthyRunner = makeMockRunner("github-actions", async () => {
      throw new RunnerError("not found", "not_found", "github-actions");
    });
    const failingRunner = makeMockRunner("github-actions", async () => {
      throw new RunnerError("second repo forbidden", "auth", "github-actions");
    });

    const report = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: { machine: { provider: healthyProvider }, steps: { test: "true" } },
        run: { machine: { provider: failingProvider } },
        ios: {
          runner: healthyRunner,
          runners: { alt: failingRunner },
          checks: { test: "true" },
        },
      },
      env: (name) => (name === "INSTABOX_API_KEY" || name === "GITHUB_TOKEN" ? "tok_1234567890123456" : undefined),
    });

    expect(report.ok).toBe(false);
    const reach = report.checks.find((c) => c.id === "reachability");
    expect(reach?.status).toBe("fail");
    const targets = reach?.details?.targets as { name: string; ok: boolean; error?: string }[];
    expect(targets.filter((t) => t.name === "instabox")).toHaveLength(2);
    expect(targets.filter((t) => t.name === "github-actions")).toHaveLength(2);
    expect(targets.some((t) => t.error?.includes("second instabox account unreachable"))).toBe(true);
    expect(targets.some((t) => t.error?.includes("second repo forbidden"))).toBe(true);
  });

  test("honors explicit credentials passed to provider/runner factories without exposing values", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const ibSecret = "ib_explicit_CANARY_SECRET_1111";
    const cmSecret = "cm_explicit_CANARY_SECRET_2222";
    const ghSecret = "ghp_explicit_CANARY_SECRET_3333";

    const explicitReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: {
          machine: { provider: instabox({ apiKey: ibSecret }) },
          steps: { test: "true" },
        },
        run: {
          machine: {
            provider: freestyle({
              client: {
                vms: {
                  create: async () => ({ vmId: "vm-1", vm: {} as never }),
                  get: async () => ({ state: "running" }),
                  delete: async () => {},
                  start: async () => {},
                  suspend: async () => {},
                  list: async () => [],
                },
              } as never,
            }),
          },
        },
        ios: {
          runner: codemagic({ appId: "configured-app-id", apiToken: cmSecret }),
          runners: { gh: githubActions({ repo: "acme/app", token: ghSecret }) },
          checks: { test: "true" },
        },
      },
      env: () => undefined,
      skipReachability: true,
    });

    expect(explicitReport.ok).toBe(true);
    const credCheck = explicitReport.checks.find((c) => c.id === "credentials");
    expect(credCheck?.status).toBe("pass");

    const text = formatDoctorReport(explicitReport);
    const json = JSON.stringify(explicitReport);
    for (const secret of [ibSecret, cmSecret, ghSecret]) {
      expect(text).not.toContain(secret);
      expect(json).not.toContain(secret);
    }

    // Partial explicit credentials (appId without apiToken and no env) still fail as required.
    const partialReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        ios: {
          runner: codemagic({ appId: "configured-app-id" }),
          checks: { test: "true" },
        },
      },
      env: () => undefined,
      skipReachability: true,
    });
    expect(partialReport.ok).toBe(false);
    const partialCred = partialReport.checks.find((c) => c.id === "credentials");
    expect(partialCred?.status).toBe("fail");
    expect(partialCred?.summary).toContain("CODEMAGIC_API_TOKEN missing");
  });

  test("recognizes explicit credentials across independent provider.ts module copies and redacts echoed non-pattern explicit secrets", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    // Copy src/core/provider.ts to an isolated temp file and import it so every runtime loads a
    // genuinely separate module instance (simulating a global CLI loading a repo-local install).
    const separateProviderPath = join(tempDir(), "provider-copy.ts");
    copyFileSync(join(import.meta.dir, "../src/core/provider.ts"), separateProviderPath);
    const separateProviderMod = (await import(pathToFileURL(separateProviderPath).href)) as {
      recordCredentialPresence: typeof recordCredentialPresence;
    };
    expect(separateProviderMod.recordCredentialPresence).not.toBe(recordCredentialPresence);

    const unusualSecret = "unpatterned-canary-secret-value-998877";
    const crossInstallProvider = separateProviderMod.recordCredentialPresence(
      makeMockProvider("instabox", {
        async list() {
          throw new ProviderError(`upstream rejected ${unusualSecret}`, "unavailable", "instabox");
        },
      }),
      { explicit: { INSTABOX_API_KEY: true } },
      [unusualSecret],
    );

    // Also verify a real instabox() factory instance redacts an echoed non-pattern explicit secret on 401.
    const realFactorySecret = "factory-unpatterned-secret-554433";
    const realFactoryProvider = instabox({
      apiKey: realFactorySecret,
      fetch: (async () => new Response(
        JSON.stringify({ error: { code: "unauthorized", message: `upstream rejected ${realFactorySecret}` } }),
        { status: 401, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch,
    });

    // Metadata and scrubber must be non-enumerable and never serialize either secret.
    expect(JSON.stringify(crossInstallProvider)).not.toContain(unusualSecret);
    expect(JSON.stringify(realFactoryProvider)).not.toContain(realFactorySecret);

    const report = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: { machine: { provider: crossInstallProvider }, steps: { test: "true" } },
        run: { machine: { provider: realFactoryProvider } },
      },
      env: () => undefined,
    });

    // Credentials check passes across independent provider.ts copies without env vars.
    expect(report.checks.find((c) => c.id === "credentials")?.status).toBe("pass");
    // Reachability fails for both providers, and both echoed non-pattern explicit secrets are redacted.
    const reach = report.checks.find((c) => c.id === "reachability");
    expect(reach?.status).toBe("fail");
    expect(reach?.summary).toContain("[redacted]");

    const formatted = formatDoctorReport(report);
    const json = JSON.stringify(report);
    for (const secret of [unusualSecret, realFactorySecret]) {
      expect(formatted).not.toContain(secret);
      expect(json).not.toContain(secret);
    }
  });

  test("preserves provider receiver (this) when calling provider.list during reachability", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const base = localProvider(tempDir());
    const statefulProvider = Object.assign(
      {
        ...base,
        name: "custom-stateful",
        values: [] as { id: string; state: "running" }[],
        async list(this: { values: { id: string; state: "running" }[] }) {
          return this.values;
        },
      },
    );

    const report = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: { machine: { provider: statefulProvider }, steps: { test: "true" } },
      },
      env: () => undefined,
    });

    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.id === "reachability")?.status).toBe("pass");
  });

  test("fails reachability for an all-offline SSH pool (ephemeral and persistent) while keeping ssh.list best-effort", async () => {
    const repo = gitRepo({
      ".mcp.json": JSON.stringify({ mcpServers: { agenthaul: { command: "agenthaul", args: ["mcp"] } } }),
    });
    const home = tempDir();
    const dbPath = join(home, "agenthaul.db");
    openLedger(dbPath);

    const port = await closedLocalPort();
    const offlinePool = ssh({
      hosts: [{ host: "127.0.0.1", port, user: "nobody" }],
      hostKeyChecking: "no",
      sshArgs: ["-o", "ConnectTimeout=1"],
    });

    // ssh.list() stays best-effort for other callers (like reap).
    expect(await offlinePool.list?.()).toEqual([]);

    // 1. Ephemeral SSH pool with NO persistent machine must fail reachability.
    const ephemeralReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        check: { machine: { provider: offlinePool }, steps: { test: "true" } },
      },
      reachabilityTimeoutMs: 3_000,
      env: () => undefined,
    });
    expect(ephemeralReport.ok).toBe(false);
    const ephemeralReach = ephemeralReport.checks.find((c) => c.id === "reachability");
    expect(ephemeralReach?.status).toBe("fail");
    expect(ephemeralReach?.summary).toContain("ssh failed");

    // 2. Persistent SSH host must be probed directly and fail when unreachable.
    const persistentReport = await runDoctor({
      cwd: repo,
      homeDir: home,
      ledgerPath: dbPath,
      config: {
        workspace: { machine: { provider: offlinePool, persistent: { name: "nobody@127.0.0.1" } } },
      },
      reachabilityTimeoutMs: 3_000,
      env: () => undefined,
    });
    expect(persistentReport.ok).toBe(false);
    expect(persistentReport.checks.find((c) => c.id === "reachability")?.status).toBe("fail");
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
