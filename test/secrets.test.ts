import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, parseArgs } from "../src/cli.js";
import { makeCtx, validateConfig, type CheckConfig } from "../src/config.js";
import { createMcpServer } from "../src/mcp/server.js";
import { Machine } from "../src/core/machine.js";
import { git } from "../src/core/proc.js";
import type { Provider } from "../src/core/provider.js";
import { withTempBranch } from "../src/core/runner.js";
import {
  SecretScanError,
  assertNoSecrets,
  assertNoSecretsInFiles,
  assertNoSecretsInText,
  formatSecretFindings,
  isSecretScanEnabled,
  resolveSecretScanOptions,
  scanContent,
  scanFiles,
  shannonEntropy,
} from "../src/core/secrets.js";
import { isExcludedSecretPath } from "../src/core/sync.js";
import { uploadTree } from "../src/core/workspace.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { connectMcp, gitRepo, localProvider, tempDir } from "./helpers.js";

// Build synthetic test tokens dynamically so literal credential patterns never appear in test source.
const TOKENS = {
  privateKey: ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "),
  opensshKey: ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" "),
  awsKeyId: ["AKIA", "9X2M7P4Q8R3T6V1W"].join(""),
  awsSecret: ["wJalrXUtnFEMI/K7MDEN", "/bPxRfiCY9xK2mP7qR4t"].join(""),
  githubPat: ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_"),
  githubFineGrained: ["github", "pat", "11A2B3C4D5E6F7G8H9I0J1", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z6A7b8C9d0"].join("_"),
  anthropic: ["sk", "ant", "api03", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("-"),
  openaiProj: ["sk", "proj", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("-"),
  openaiLegacy: ["sk", "a1b2c3d4e5f6g7h8i9j0T3BlbkFJa1b2c3d4e5f6g7h8i9j0"].join("-"),
  stripeSecret: ["sk", "live", "51H9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("_"),
  stripeWebhook: ["whsec", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("_"),
  stripePublishable: ["pk", "live", "51H9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("_"),
  clerkSecret: ["sk", "test", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join("_"),
  modalSecret: ["as", "9xK2mP7qR4tV8wZ1nB3cF5hJ6"].join("-"),
  freestyleKey: ["fsk", "9xK2mP7qR4tV8wZ1nB3cF5hJ"].join("_"),
  instaboxKey: ["ibx", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL"].join("_"),
  slackToken: ["xoxb", "123456789012", "123456789012", "9xK2mP7qR4tV8wZ1nB3cF5hJ"].join("-"),
  googleKey: ["AIza", "SyD9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2p"].join(""),
  npmToken: ["npm", "9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS"].join("_"),
  jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "9xK2mP7qR4tV8wZ1nB3cF5hJ"].join("."),
  bearer: ["9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU"].join(""),
  genericHex: ["9f86d081884c7d65", "9a2feaa0c55ad015", "a3bf4f1b2b0b822c"].join(""),
  genericBase62: ["mK9xP2vQ7nR4tW8zB3cF6hJ1L5yD0"].join(""),
};

function spyProvider(home: string): { provider: Provider; writes: string[]; execs: string[] } {
  const base = localProvider(home);
  const writes: string[] = [];
  const execs: string[] = [];
  const provider: Provider = {
    ...base,
    async write(id, path, data) {
      writes.push(path);
      return base.write(id, path, data);
    },
    async exec(id, script, opts) {
      execs.push(script);
      return base.exec(id, script, opts);
    },
  };
  return { provider, writes, execs };
}

describe("pre-upload secret scanner: built-in rules", () => {
  test("detects high-signal provider tokens, private keys, and generic high-entropy assignments with exact line numbers", () => {
    const cases: { name: string; content: string; expectedRule: string; expectedLine: number; secret: string }[] = [
      {
        name: "RSA private key block",
        content: `const note = "ok";\n${TOKENS.privateKey}\nMIIEowIBAAKCAQEA...\n`,
        expectedRule: "private-key",
        expectedLine: 2,
        secret: TOKENS.privateKey,
      },
      {
        name: "OpenSSH private key block",
        content: `${TOKENS.opensshKey}\n`,
        expectedRule: "private-key",
        expectedLine: 1,
        secret: TOKENS.opensshKey,
      },
      {
        name: "AWS access key ID",
        content: `export const key = "${TOKENS.awsKeyId}";\n`,
        expectedRule: "aws-access-key-id",
        expectedLine: 1,
        secret: TOKENS.awsKeyId,
      },
      {
        name: "AWS secret access key",
        content: `aws_secret_access_key = "${TOKENS.awsSecret}"\n`,
        expectedRule: "aws-secret-access-key",
        expectedLine: 1,
        secret: TOKENS.awsSecret,
      },
      {
        name: "GitHub classic PAT",
        content: `// token\nconst gh = "${TOKENS.githubPat}";\n`,
        expectedRule: "github-token",
        expectedLine: 2,
        secret: TOKENS.githubPat,
      },
      {
        name: "GitHub fine-grained PAT",
        content: `const pat = "${TOKENS.githubFineGrained}";\n`,
        expectedRule: "github-token",
        expectedLine: 1,
        secret: TOKENS.githubFineGrained,
      },
      {
        name: "Anthropic API key",
        content: `const key = "${TOKENS.anthropic}";\n`,
        expectedRule: "anthropic-api-key",
        expectedLine: 1,
        secret: TOKENS.anthropic,
      },
      {
        name: "OpenAI project API key",
        content: `const key = "${TOKENS.openaiProj}";\n`,
        expectedRule: "openai-api-key",
        expectedLine: 1,
        secret: TOKENS.openaiProj,
      },
      {
        name: "OpenAI legacy API key",
        content: `const key = "${TOKENS.openaiLegacy}";\n`,
        expectedRule: "openai-api-key",
        expectedLine: 1,
        secret: TOKENS.openaiLegacy,
      },
      {
        name: "Stripe live secret key",
        content: `const stripeKey = "${TOKENS.stripeSecret}";\n`,
        expectedRule: "stripe-key",
        expectedLine: 1,
        secret: TOKENS.stripeSecret,
      },
      {
        name: "Stripe webhook secret",
        content: `const wh = "${TOKENS.stripeWebhook}";\n`,
        expectedRule: "stripe-key",
        expectedLine: 1,
        secret: TOKENS.stripeWebhook,
      },
      {
        name: "Clerk secret key via env name",
        content: `CLERK_SECRET_KEY="${TOKENS.clerkSecret}"\n`,
        expectedRule: "clerk-secret-key",
        expectedLine: 1,
        secret: TOKENS.clerkSecret,
      },
      {
        name: "Clerk secret key via context",
        content: `const clerkClient = initClerk("${TOKENS.clerkSecret}");\n`,
        expectedRule: "clerk-secret-key",
        expectedLine: 1,
        secret: TOKENS.clerkSecret,
      },
      {
        name: "Freestyle API key in provider call",
        content: `freestyle({ apiKey: "${TOKENS.freestyleKey}" });\n`,
        expectedRule: "freestyle-api-key",
        expectedLine: 1,
        secret: TOKENS.freestyleKey,
      },
      {
        name: "Freestyle API key assignment",
        content: `const FREESTYLE_API_KEY = "${TOKENS.freestyleKey}";\n`,
        expectedRule: "freestyle-api-key",
        expectedLine: 1,
        secret: TOKENS.freestyleKey,
      },
      {
        name: "Instabox API key prefix",
        content: `const boxKey = "${TOKENS.instaboxKey}";\n`,
        expectedRule: "instabox-api-key",
        expectedLine: 1,
        secret: TOKENS.instaboxKey,
      },
      {
        name: "Instabox API key in provider call",
        content: `instabox({ apiKey: "${TOKENS.genericBase62}" });\n`,
        expectedRule: "instabox-api-key",
        expectedLine: 1,
        secret: TOKENS.genericBase62,
      },
      {
        name: "Modal token secret prefix",
        content: `const modalSecret = "${TOKENS.modalSecret}";\n`,
        expectedRule: "modal-token",
        expectedLine: 1,
        secret: TOKENS.modalSecret,
      },
      {
        name: "Modal token secret in provider call",
        content: `modal({ tokenSecret: "${TOKENS.genericBase62}" });\n`,
        expectedRule: "modal-token",
        expectedLine: 1,
        secret: TOKENS.genericBase62,
      },
      {
        name: "Slack bot token",
        content: `const slack = "${TOKENS.slackToken}";\n`,
        expectedRule: "slack-token",
        expectedLine: 1,
        secret: TOKENS.slackToken,
      },
      {
        name: "Google API key",
        content: `const google = "${TOKENS.googleKey}";\n`,
        expectedRule: "google-api-key",
        expectedLine: 1,
        secret: TOKENS.googleKey,
      },
      {
        name: "npm token",
        content: `//registry.npmjs.org/:_authToken=${TOKENS.npmToken}\n`,
        expectedRule: "npm-token",
        expectedLine: 1,
        secret: TOKENS.npmToken,
      },
      {
        name: "Hardcoded JWT",
        content: `const jwt = "${TOKENS.jwt}";\n`,
        expectedRule: "jwt-token",
        expectedLine: 1,
        secret: TOKENS.jwt,
      },
      {
        name: "Hardcoded Bearer header",
        content: `headers: { Authorization: "Bearer ${TOKENS.bearer}" }\n`,
        expectedRule: "bearer-token",
        expectedLine: 1,
        secret: TOKENS.bearer,
      },
      {
        name: "URL with embedded credentials",
        content: `const db = "postgres://admin:${TOKENS.genericBase62}@db.example.com:5432/prod";\n`,
        expectedRule: "url-credentials",
        expectedLine: 1,
        secret: TOKENS.genericBase62,
      },
      {
        name: "Generic high-entropy hex assignment",
        content: `const api_key = "${TOKENS.genericHex}";\n`,
        expectedRule: "generic-high-entropy",
        expectedLine: 1,
        secret: TOKENS.genericHex,
      },
      {
        name: "Generic high-entropy env-style assignment",
        content: `TURBO_TOKEN=${TOKENS.genericBase62}\n`,
        expectedRule: "generic-high-entropy",
        expectedLine: 1,
        secret: TOKENS.genericBase62,
      },
    ];

    for (const c of cases) {
      const findings = scanContent("src/secret.ts", c.content, { gitleaks: "never" });
      expect(findings.length, `expected finding for ${c.name}`).toBeGreaterThanOrEqual(1);
      expect(findings[0]).toMatchObject({
        file: "src/secret.ts",
        line: c.expectedLine,
        rule: c.expectedRule,
        scanner: "builtin",
      });
      // Secret value must NEVER appear in findings or formatted output.
      const serialized = JSON.stringify(findings);
      const formatted = formatSecretFindings(findings);
      expect(serialized).not.toContain(c.secret);
      expect(formatted).not.toContain(c.secret);
    }
  });

  test("ignores safe code, env references, publishable keys, placeholders, and non-secret identifiers", () => {
    const safeSource = [
      'import { freestyle } from "agenthaul/freestyle";',
      'const provider = freestyle({ apiKey: fromEnv("FREESTYLE_API_KEY") });',
      'const modalProvider = modal({ tokenSecret: process.env.MODAL_TOKEN_SECRET });',
      `const publishable = "${TOKENS.stripePublishable}";`,
      'const authHeader = `Bearer ${token}`;',
      'const placeholderKey = "your_api_key_here_1234567890";',
      'const zeros = { apiKey: "0000000000000000000000000000" };',
      'const errorCode = { token: "InvalidAuthenticationTokenError" };',
      'const constName = { token: "CANARY_BAD_TOKEN_999" };',
      'const integrity = { token: "sha512-9xK2mP7qR4tV8wZ1nB3cF5hJ6kL0mN2pQ4rS8tU==" };',
      'const apiUrl = { token: "https://api.example.com/v1/tokens/refresh" };',
      'const dbTemplate = "postgres://user:${DB_PASSWORD}@localhost:5432/app";',
      'const cssClass = "as-navigation-container-wrapper-element";',
      "",
    ].join("\n");

    expect(scanContent("src/safe.ts", safeSource, { gitleaks: "never" })).toEqual([]);
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("abcd")).toBeCloseTo(2, 5);
  });

  test("skips binary files and symlinks during scanFiles", () => {
    const root = tempDir();
    writeFileSync(join(root, "binary.dat"), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(TOKENS.githubPat)]));
    writeFileSync(join(root, "image.png"), TOKENS.githubPat);
    writeFileSync(join(root, "target.txt"), "clean\n");
    symlinkSync(join(root, "target.txt"), join(root, "link.txt"));

    expect(scanFiles(root, ["binary.dat", "image.png", "link.txt", "missing.txt"], { gitleaks: "never" })).toEqual([]);
  });
});

describe("pre-upload secret scanner: allowlists and options", () => {
  test("respects allowPaths, allowPatterns, allowRules, inline pragma, and enabled: false", () => {
    const root = gitRepo({
      "src/leaked.ts": `const k = "${TOKENS.githubPat}";\nconst t = "${TOKENS.genericBase62}";\n`,
      "test/fixtures/keys.ts": `const k = "${TOKENS.githubPat}";\n`,
      "src/inline.ts": [
        `const allowed1 = "${TOKENS.githubPat}"; // agenthaul:allow-secret`,
        `const allowed2 = "${TOKENS.openaiProj}"; // gitleaks:allow`,
        `const flagged = "${TOKENS.anthropic}";`,
      ].join("\n"),
    });

    // allowPaths skips matching globs but still flags other files.
    const byPath = scanFiles(root, ["src/leaked.ts", "test/fixtures/keys.ts"], {
      allowPaths: ["test/fixtures/**"],
      gitleaks: "never",
    });
    expect(byPath.map((f) => f.file)).toEqual(["src/leaked.ts"]);

    // allowPatterns accepts both string regex and RegExp.
    const byPatternStr = scanFiles(root, ["test/fixtures/keys.ts"], {
      allowPatterns: ["ghp_[A-Za-z0-9]+"],
      gitleaks: "never",
    });
    expect(byPatternStr).toEqual([]);

    const byPatternRe = scanFiles(root, ["src/inline.ts"], {
      allowPatterns: [/sk-ant-/],
      gitleaks: "never",
    });
    expect(byPatternRe).toEqual([]);

    // Inline pragmas skip only the annotated lines, never other lines in the same file.
    const inlineFindings = scanFiles(root, ["src/inline.ts"], { gitleaks: "never" });
    expect(inlineFindings).toEqual([
      {
        file: "src/inline.ts",
        line: 3,
        rule: "anthropic-api-key",
        description: "Anthropic API key",
        scanner: "builtin",
      },
    ]);

    // allowRules suppresses only the named rule IDs.
    const byRule = scanContent("src/multi.ts", `const a = "${TOKENS.githubPat}";\nconst api_key = "${TOKENS.genericHex}";\n`, {
      allowRules: ["generic-high-entropy"],
      gitleaks: "never",
    });
    expect(byRule.map((f) => f.rule)).toEqual(["github-token"]);

    // enabled: false and helper functions.
    expect(isSecretScanEnabled(undefined)).toBe(true);
    expect(isSecretScanEnabled({ secretScan: false })).toBe(false);
    expect(isSecretScanEnabled({ secretScan: { enabled: false } })).toBe(false);
    expect(isSecretScanEnabled({ secretScan: { allowRules: ["generic-high-entropy"] } })).toBe(true);
    expect(resolveSecretScanOptions({ secretScan: false })).toEqual({ enabled: false });
    expect(scanFiles(root, ["src/leaked.ts"], { enabled: false })).toEqual([]);
    expect(() => assertNoSecrets(root, ["src/leaked.ts"], { secretScan: false })).not.toThrow();
  });

  test("validates sync.secretScan config shapes and rejects invalid regexes", () => {
    expect(() =>
      validateConfig(
        {
          sync: {
            exclude: ["*.tmp"],
            allow: [".env.example"],
            secretScan: {
              enabled: true,
              allowPaths: ["test/fixtures/**"],
              allowPatterns: ["EXAMPLE_[0-9]+", /^SAFE_/],
              allowRules: ["generic-high-entropy"],
              gitleaks: "auto",
            },
          },
        },
        "good.ts",
      ),
    ).not.toThrow();

    expect(() => validateConfig({ sync: { secretScan: false } }, "disabled.ts")).not.toThrow();

    expect(() =>
      validateConfig({ sync: { secretScan: { allowPatterns: ["[unclosed"] } } }, "bad-re.ts"),
    ).toThrow(/Invalid bad-re\.ts: sync\.secretScan/);

    expect(() =>
      validateConfig({ sync: { secretScan: { gitleaks: "sometimes" } } }, "bad-mode.ts"),
    ).toThrow(/Invalid bad-mode\.ts: sync\.secretScan/);
  });
});

describe("pre-upload secret scanner: optional gitleaks integration", () => {
  test("handles missing gitleaks gracefully in auto mode, fails in always mode, and skips in never mode", () => {
    const root = gitRepo({ "clean.ts": "export const ok = 1;\n" });
    const missingBin = join(tempDir(), "does-not-exist-gitleaks");

    expect(scanFiles(root, ["clean.ts"], { gitleaks: "auto", gitleaksPath: missingBin })).toEqual([]);
    expect(scanFiles(root, ["clean.ts"], { gitleaks: "never", gitleaksPath: missingBin })).toEqual([]);
    expect(() => scanFiles(root, ["clean.ts"], { gitleaks: "always", gitleaksPath: missingBin })).toThrow(
      /gitleaks is required/,
    );
  });

  test("merges gitleaks findings on staged files only, respects allowlists, deduplicates, and never leaks secret text", () => {
    const root = gitRepo({
      "src/app.ts": [
        "export const clean = 1;",
        'export const custom = "CUSTOM_VENDOR_SECRET_CANARY_XYZ_777";',
        'export const allowed = "ALLOW_ME_GITLEAKS"; // agenthaul:allow-secret',
        `export const both = "${TOKENS.githubPat}";`,
      ].join("\n"),
      "src/ignored-by-diff.ts": 'export const untouched = "SHOULD_NOT_BE_STAGED";\n',
    });

    const binDir = tempDir();
    const stagedListPath = join(binDir, "staged-files.txt");
    const mockGitleaks = join(binDir, "mock-gitleaks");
    // Fake gitleaks CLI that records staged files and emits a JSON report containing raw Secret values.
    writeFileSync(
      mockGitleaks,
      [
        "#!/usr/bin/env bash",
        'if [ "${1:-}" = "--version" ]; then echo "8.18.0"; exit 0; fi',
        'SOURCE=""',
        'REPORT=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    --source) SOURCE="$2"; shift 2 ;;',
        '    --report-path) REPORT="$2"; shift 2 ;;',
        '    *) shift ;;',
        '  esac',
        'done',
        `(cd "$SOURCE" && find . -type f | sort) > ${JSON.stringify(stagedListPath)}`,
        'cat > "$REPORT" <<\'JSON\'',
        JSON.stringify([
          {
            File: "src/app.ts",
            StartLine: 2,
            RuleID: "custom-vendor-token",
            Description: "Custom Vendor Token",
            Secret: "CUSTOM_VENDOR_SECRET_CANARY_XYZ_777",
            Match: 'custom = "CUSTOM_VENDOR_SECRET_CANARY_XYZ_777"',
          },
          {
            File: "src/app.ts",
            StartLine: 3,
            RuleID: "custom-vendor-token",
            Description: "Custom Vendor Token",
            Secret: "ALLOW_ME_GITLEAKS",
          },
          {
            File: "src/app.ts",
            StartLine: 4,
            RuleID: "github-pat",
            Description: "GitHub PAT (gitleaks duplicate)",
            Secret: TOKENS.githubPat,
          },
        ]),
        "JSON",
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(mockGitleaks, 0o755);

    const findings = scanFiles(root, ["src/app.ts"], {
      gitleaks: "always",
      gitleaksPath: mockGitleaks,
    });

    // Only the requested file (toUpload) was staged for gitleaks.
    expect(readFileSync(stagedListPath, "utf8").trim().split("\n")).toEqual(["./src/app.ts"]);

    // Line 2 reported by gitleaks, line 3 suppressed by inline pragma, line 4 deduplicated against built-in finding.
    expect(findings).toEqual([
      {
        file: "src/app.ts",
        line: 2,
        rule: "custom-vendor-token",
        description: "Custom Vendor Token",
        scanner: "gitleaks",
      },
      {
        file: "src/app.ts",
        line: 4,
        rule: "github-token",
        description: "GitHub token",
        scanner: "builtin",
      },
    ]);

    const err = new SecretScanError(findings);
    expect(err.message).toContain("src/app.ts:2 [custom-vendor-token]");
    expect(err.message).toContain("src/app.ts:4 [github-token]");
    expect(err.message).not.toContain("CUSTOM_VENDOR_SECRET_CANARY_XYZ_777");
    expect(err.message).not.toContain(TOKENS.githubPat);

    // allowRules and allowPatterns also suppress gitleaks findings.
    const suppressed = scanFiles(root, ["src/app.ts"], {
      gitleaks: "always",
      gitleaksPath: mockGitleaks,
      allowRules: ["custom-vendor-token", "github-token", "github-pat"],
    });
    expect(suppressed).toEqual([]);

    const suppressedByPattern = scanFiles(root, ["src/app.ts"], {
      gitleaks: "always",
      gitleaksPath: mockGitleaks,
      allowPatterns: ["CUSTOM_VENDOR_SECRET_CANARY_XYZ_777", "ghp_"],
    });
    expect(suppressedByPattern).toEqual([]);
  });
});

describe("pre-upload secret scan integration: uploadTree, check, run, CLI, and withTempBranch", () => {
  test("uploadTree skips unchanged files and aborts before upload when modified tracked or untracked files contain secrets", async () => {
    const root = gitRepo({
      "src/legacy.ts": `export const legacy = "${TOKENS.githubPat}";\n`,
      "src/clean.ts": "export const v = 1;\n",
    });
    const home = tempDir();
    const { provider, writes } = spyProvider(home);
    const machine = new Machine(provider, "local", false);

    // First sync with secretScan: false seeds the remote workspace and manifest.
    const seeded = await uploadTree(machine, root, { secretScan: false });
    expect(seeded.files).toBe(2);
    expect(writes.some((p) => p.endsWith("src.tgz"))).toBe(true);

    // Modify only clean.ts: unchanged legacy.ts is NOT re-scanned, so default secretScan succeeds.
    writes.length = 0;
    writeFileSync(join(root, "src/clean.ts"), "export const v = 2;\n");
    const incremental = await uploadTree(machine, root, { secretScan: { gitleaks: "never" } });
    expect(incremental.bytes).toBeGreaterThan(0);
    expect(readFileSync(join(incremental.dir, "src/clean.ts"), "utf8")).toBe("export const v = 2;\n");

    // Modify tracked clean.ts to introduce a secret: aborts BEFORE writing src.tgz or updating remote file.
    writes.length = 0;
    writeFileSync(join(root, "src/clean.ts"), `export const leaked = "${TOKENS.anthropic}";\n`);
    let caught: unknown;
    try {
      await uploadTree(machine, root, { secretScan: { gitleaks: "never" } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SecretScanError);
    expect((caught as SecretScanError).findings).toEqual([
      {
        file: "src/clean.ts",
        line: 1,
        rule: "anthropic-api-key",
        description: "Anthropic API key",
        scanner: "builtin",
      },
    ]);
    expect((caught as Error).message).not.toContain(TOKENS.anthropic);
    expect(writes.some((p) => p.endsWith("src.tgz"))).toBe(false);
    expect(readFileSync(join(incremental.dir, "src/clean.ts"), "utf8")).toBe("export const v = 2;\n");

    // Restore clean.ts and add an untracked file containing a secret: also aborts BEFORE upload.
    writeFileSync(join(root, "src/clean.ts"), "export const v = 2;\n");
    writeFileSync(join(root, "src/untracked-secret.ts"), `const stripe = "${TOKENS.stripeSecret}";\n`);
    writes.length = 0;
    await expect(uploadTree(machine, root, { secretScan: { gitleaks: "never" } })).rejects.toThrow(SecretScanError);
    expect(writes.some((p) => p.endsWith("src.tgz"))).toBe(false);
    expect(existsSync(join(incremental.dir, "src/untracked-secret.ts"))).toBe(false);
  });

  test("runCheck and runRemote abort before any upload and never log matched secret values", async () => {
    const root = gitRepo(
      { "src/index.ts": "export const ok = 1;\n" },
      { "src/leak.ts": `export const token = "${TOKENS.openaiProj}";\n` },
    );
    const home = tempDir();
    const { provider, writes, execs } = spyProvider(home);
    const logsDir = tempDir();
    mkdirSync(logsDir, { recursive: true });

    const checkConfig: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: { test: "echo SHOULD_NOT_RUN" },
    };

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const origStdout = process.stdout.write.bind(process.stdout);
    const origStderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    let checkErr: unknown;
    let runErr: unknown;
    try {
      try {
        await runCheck(checkConfig, makeCtx(root), [], {
          logsDir,
          sync: { secretScan: { gitleaks: "never" } },
          onOutput: (t) => stdoutChunks.push(t),
        });
      } catch (error) {
        checkErr = error;
      }

      try {
        await runRemote({ provider, persistent: { name: "local" }, queue: false }, makeCtx(root), {
          command: "echo SHOULD_NOT_RUN",
          sync: { secretScan: { gitleaks: "never" } },
          onLine: (line) => stdoutChunks.push(line),
        });
      } catch (error) {
        runErr = error;
      }
    } finally {
      process.stdout.write = origStdout;
      process.stderr.write = origStderr;
    }

    expect(checkErr).toBeInstanceOf(SecretScanError);
    expect(runErr).toBeInstanceOf(SecretScanError);
    expect((checkErr as Error).message).not.toContain(TOKENS.openaiProj);
    expect((runErr as Error).message).not.toContain(TOKENS.openaiProj);
    expect(stdoutChunks.join("")).not.toContain(TOKENS.openaiProj);
    expect(stderrChunks.join("")).not.toContain(TOKENS.openaiProj);
    expect(writes.some((p) => p.endsWith("src.tgz"))).toBe(false);
    expect(execs.some((s) => s.includes("SHOULD_NOT_RUN"))).toBe(false);
  });

  test("CLI --skip-secret-scan escape hatch bypasses the scanner on check and run", async () => {
    const parsed = parseArgs(["check", "--skip-secret-scan", "test"], ["skip-secret-scan"]);
    expect(parsed.positional).toEqual(["check", "test"]);
    expect(parsed.flags.get("skip-secret-scan")).toEqual(["true"]);

    const home = tempDir();
    const repo = gitRepo({
      "src/secret.ts": `export const k = "${TOKENS.githubPat}";\n`,
      "agenthaul.config.mjs": `
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const home = ${JSON.stringify(home)};
const provider = {
  name: "local",
  maxExecMs: 60000,
  async create() { return "local"; },
  async lookup() { return { id: "local", state: "running" }; },
  async wake() {},
  exec(_id, script, { timeoutMs }) {
    return new Promise((resolve) => {
      const child = spawn("bash", ["-c", script], { env: { ...process.env, HOME: home }, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (b) => (stdout += b.toString()));
      child.stderr.on("data", (b) => (stderr += b.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut: false }); });
    });
  },
  async write(_id, file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  },
  async read(_id, file) {
    if (!fs.existsSync(file)) throw new Error("missing");
    return new Uint8Array(fs.readFileSync(file));
  },
  async destroy() {},
};

export default {
  check: {
    machine: { provider, persistent: { name: "local" }, queue: false },
    steps: { ok: "test -f src/secret.ts && echo checked" },
  },
  sync: { secretScan: { gitleaks: "never" } },
};
`,
    });

    const cfgPath = join(repo, "agenthaul.config.mjs");
    const prevCwd = process.cwd();
    const outChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.chdir(repo);
    try {
      // Without --skip-secret-scan, check and run abort before upload.
      await expect(main(["--config", cfgPath, "check"])).rejects.toThrow(SecretScanError);
      await expect(main(["--config", cfgPath, "run", "--", "echo hi"])).rejects.toThrow(SecretScanError);

      // With --skip-secret-scan, both check and run proceed.
      expect(await main(["--config", cfgPath, "check", "--skip-secret-scan"])).toBe(0);
      expect(await main(["--config", cfgPath, "run", "--skip-secret-scan", "--", "echo ran-ok"])).toBe(0);
    } finally {
      process.chdir(prevCwd);
      process.stdout.write = origWrite;
    }
    expect(outChunks.join("")).toContain("ran-ok");
    expect(outChunks.join("")).not.toContain(TOKENS.githubPat);
  });

  test("withTempBranch aborts before pushing a temporary branch when a dirty file contains a secret", async () => {
    const bare = tempDir();
    git(bare, ["init", "--bare"]);
    const repo = gitRepo({ "app.ts": "export const x = 1;\n" });
    git(repo, ["remote", "add", "origin", bare]);
    const branch = git(repo, ["symbolic-ref", "--short", "HEAD"]).trim();
    git(repo, ["push", "-u", "origin", branch]);

    writeFileSync(join(repo, "app.ts"), `export const secret = "${TOKENS.anthropic}";\n`);
    await expect(
      withTempBranch(repo, { sync: { secretScan: { gitleaks: "never" } } }, async () => "should-not-run"),
    ).rejects.toThrow(SecretScanError);

    // No temporary branch should have been pushed to bare remote.
    const refs = git(bare, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).trim().split("\n");
    expect(refs).toEqual([branch]);
  });

  test("MCP agenthaul_check and agenthaul_run block secrets without leaking values and support skipSecretScan", async () => {
    const root = gitRepo({ "src/secret.ts": `export const k = "${TOKENS.anthropic}";\n` });
    const home = tempDir();
    const { provider, writes } = spyProvider(home);
    const server = createMcpServer(
      {
        check: {
          machine: { provider, persistent: { name: "local" }, queue: false },
          steps: { ok: "echo ok" },
        },
        sync: { secretScan: { gitleaks: "never" } },
      },
      makeCtx(root),
      { handleSignals: false },
    );

    const client = await connectMcp(server);
    const blocked = await client.callTool({ name: "agenthaul_check", arguments: {} });
    const blockedText = JSON.stringify(blocked);
    expect(blockedText).toContain("anthropic-api-key");
    expect(blockedText).not.toContain(TOKENS.anthropic);
    expect(writes.some((p) => p.endsWith("src.tgz"))).toBe(false);

    const allowed = await client.callTool({
      name: "agenthaul_run", arguments: { command: "echo skipped-scan", skipSecretScan: true },
    });
    await client.close();
    const allowedText = JSON.stringify(allowed);
    expect(allowedText).toContain("skipped-scan");
    expect(allowedText).not.toContain(TOKENS.anthropic);
  });

  test("isExcludedSecretPath matches secret filenames and slash patterns on relative and absolute paths", () => {
    expect(isExcludedSecretPath(".env.local")).toBe(true);
    expect(isExcludedSecretPath("/repo/.env.local")).toBe(true);
    expect(isExcludedSecretPath("/repo/apps/web/.env")).toBe(true);
    expect(isExcludedSecretPath("/repo/prod.env")).toBe(true);
    expect(isExcludedSecretPath("/repo/.claude/settings.local.json")).toBe(true);
    expect(isExcludedSecretPath(".claude/settings.local.json")).toBe(true);
    expect(isExcludedSecretPath("/repo/not.claude/settings.local.json")).toBe(false);
    expect(isExcludedSecretPath("/home/user/.ssh/id_ed25519")).toBe(true);
    expect(isExcludedSecretPath("/home/user/.ssh/id_rsa")).toBe(true);
    expect(isExcludedSecretPath("/repo/server.pem")).toBe(true);
    expect(isExcludedSecretPath("/repo/.env.example")).toBe(false);
    expect(isExcludedSecretPath("/repo/.env.sample")).toBe(false);
    expect(isExcludedSecretPath("/repo/.env.local", [".env.local"])).toBe(false);
    expect(isExcludedSecretPath("/repo/shots/home.png")).toBe(false);
  });

  test("assertNoSecretsInFiles scans absolute paths and symlinks, skips genuine binaries and >2 MiB files, and redacts values", () => {
    const dir = tempDir("agenthaul-secret-files-");
    const secretFile = join(dir, "notes.txt");
    const linkText = join(dir, "link.txt");
    const linkFakePng = join(dir, "fake.png");
    const cleanFile = join(dir, "clean.txt");
    const binaryFile = join(dir, "real.dat");
    const realPng = join(dir, "real.png");
    const oversizedFile = join(dir, "huge.txt");

    writeFileSync(secretFile, `token = "${TOKENS.anthropic}"\n`);
    symlinkSync(secretFile, linkText);
    symlinkSync(secretFile, linkFakePng);
    writeFileSync(cleanFile, "hello world\n");
    writeFileSync(binaryFile, Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from(TOKENS.githubPat)]));
    writeFileSync(realPng, TOKENS.githubPat);
    writeFileSync(oversizedFile, `${TOKENS.githubPat}\n${"a".repeat(2 * 1024 * 1024 + 64)}`);

    // Direct secret file throws redacted SecretScanError.
    let err: unknown;
    try {
      assertNoSecretsInFiles([secretFile], { secretScan: { gitleaks: "never" } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretScanError);
    expect((err as Error).message).toContain("anthropic-api-key");
    expect((err as Error).message).not.toContain(TOKENS.anthropic);

    // Symlink to secret text file (even with .png link name) is NOT silently skipped.
    expect(() => assertNoSecretsInFiles([linkText], { secretScan: { gitleaks: "never" } })).toThrow(SecretScanError);
    expect(() => assertNoSecretsInFiles([linkFakePng], { secretScan: { gitleaks: "never" } })).toThrow(SecretScanError);

    // Genuine binary files, NUL buffers, >2 MiB files, and clean text files are skipped/allowed.
    expect(() =>
      assertNoSecretsInFiles([cleanFile, binaryFile, realPng, oversizedFile], { secretScan: { gitleaks: "never" } }),
    ).not.toThrow();

    // Respects secretScan: false / { enabled: false }.
    expect(() => assertNoSecretsInFiles([secretFile], { secretScan: false })).not.toThrow();
    expect(() => assertNoSecretsInFiles([secretFile], { secretScan: { enabled: false } })).not.toThrow();

    // allowPaths cannot be bypassed via symlink when target does not match allowPaths.
    expect(() =>
      assertNoSecretsInFiles([linkText], { secretScan: { allowPaths: ["link.txt"], gitleaks: "never" } }),
    ).toThrow(SecretScanError);
  });

  test("assertNoSecretsInText detects secrets with redacted output and respects secretScan: false", () => {
    const md = `## Report\n\nKey: \`${TOKENS.opensshKey}\`\nGitHub: ${TOKENS.githubPat}\n`;
    let err: unknown;
    try {
      assertNoSecretsInText("markdown", md, { secretScan: { gitleaks: "never" } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretScanError);
    expect((err as Error).message).toContain("private-key");
    expect((err as Error).message).toContain("github-token");
    expect((err as Error).message).not.toContain(TOKENS.opensshKey);
    expect((err as Error).message).not.toContain(TOKENS.githubPat);

    expect(() => assertNoSecretsInText("markdown", "### Screenshots\nLooks good!\n", { secretScan: { gitleaks: "never" } })).not.toThrow();
    expect(() => assertNoSecretsInText("markdown", md, { secretScan: false })).not.toThrow();
  });

  test("validateConfig validates publish config shape and rejects invalid values", () => {
    expect(() =>
      validateConfig(
        {
          publish: {
            allowOutsidePaths: ["../shared-assets", "~/Pictures/shots"],
            secretScan: { enabled: true, gitleaks: "never", allowRules: ["generic-high-entropy"] },
          },
        },
        "publish-ok.ts",
      ),
    ).not.toThrow();

    expect(() => validateConfig({ publish: { secretScan: false } }, "publish-off.ts")).not.toThrow();
    expect(() => validateConfig({ publish: { allowOutsidePaths: [""] } }, "publish-empty.ts")).toThrow(
      /Invalid publish-empty\.ts: publish\.allowOutsidePaths/,
    );
    expect(() => validateConfig({ publish: { secretScan: { allowPatterns: ["[bad"] } } }, "publish-re.ts")).toThrow(
      /Invalid publish-re\.ts: publish\.secretScan/,
    );
  });
});
