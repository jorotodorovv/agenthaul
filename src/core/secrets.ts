import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { errorMessage, tryParseJson } from "./json.js";
import { log } from "./log.js";
import { matches, matchesPath } from "./sync.js";

export interface SecretFinding {
  /** Repository-relative path of the file containing the potential secret. */
  file: string;
  /** 1-based line number where the potential secret was found. */
  line: number;
  /** Machine-readable rule identifier (e.g. `private-key`, `github-token`, `generic-high-entropy`). */
  rule: string;
  /** Human-readable description of the rule. Never contains the matched secret value. */
  description: string;
  /** Which scanner reported this finding. */
  scanner: "builtin" | "gitleaks";
}

export interface SecretScanOptions {
  /** Enable or disable pre-upload secret scanning. Default `true`. */
  enabled?: boolean;
  /** File path globs (same syntax as `sync.exclude`/`sync.allow`) skipped by the secret scanner. */
  allowPaths?: readonly string[];
  /** Regular expressions matching safe lines or tokens to ignore as false positives. */
  allowPatterns?: readonly (string | RegExp)[];
  /** Rule IDs to ignore (e.g. `["generic-high-entropy"]`). */
  allowRules?: readonly string[];
  /**
   * Optional external `gitleaks` integration:
   * - `"auto"` (default): run `gitleaks` when installed on `PATH`, alongside the built-in scanner.
   * - `"always"` / `true`: require `gitleaks` (fail clearly if not installed).
   * - `"never"` / `false`: use only the built-in zero-dependency scanner.
   */
  gitleaks?: "auto" | "always" | "never" | boolean;
  /** Explicit path to the `gitleaks` binary (overrides `PATH` lookup). */
  gitleaksPath?: string;
}

export type SecretScanConfig = boolean | SecretScanOptions;

const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const BINARY_CHECK_BYTES = 8192;
const MAX_REPORTED_FINDINGS = 25;

const BINARY_EXTENSIONS = new Set([
  ".apk",
  ".avif",
  ".bmp",
  ".class",
  ".dll",
  ".dmg",
  ".dylib",
  ".eot",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".ipa",
  ".jar",
  ".jpeg",
  ".jpg",
  ".keystore",
  ".lockb",
  ".mov",
  ".mp3",
  ".mp4",
  ".o",
  ".otf",
  ".p12",
  ".pdf",
  ".png",
  ".pyc",
  ".so",
  ".tar",
  ".tgz",
  ".ttf",
  ".wasm",
  ".wav",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

const INLINE_ALLOW_RE = /(?:agenthaul:allow-secret|gitleaks:allow)/i;

const PLACEHOLDER_SUBSTRINGS = [
  "placeholder",
  "your_api_key",
  "your-api-key",
  "your_secret",
  "your-secret",
  "your_token",
  "your-token",
  "your_password",
  "your-password",
  "changeme",
  "change-me",
  "change_me",
  "replace_me",
  "replace-me",
  "replace_with",
  "replace-with",
  "insert_here",
  "insert-here",
  "not-a-secret",
  "not_a_secret",
  "redacted",
  "dummy_",
  "dummy-",
  "fake_",
  "fake-",
  "example_",
  "example-",
  "sample_",
  "sample-",
  "test_only",
  "todo_",
  "fixme_",
];

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function charClasses(value: string): { lower: boolean; upper: boolean; digit: boolean; symbol: boolean; digitCount: number; classes: number } {
  let lower = false;
  let upper = false;
  let digit = false;
  let symbol = false;
  let digitCount = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 97 && code <= 122) lower = true;
    else if (code >= 65 && code <= 90) upper = true;
    else if (code >= 48 && code <= 57) {
      digit = true;
      digitCount++;
    } else symbol = true;
  }
  const classes = Number(lower) + Number(upper) + Number(digit) + Number(symbol);
  return { lower, upper, digit, symbol, digitCount, classes };
}

function isPlaceholderValue(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (
    value.includes("${") ||
    value.includes("{{") ||
    value.includes("}}") ||
    value.includes("process.env") ||
    value.includes("import.meta.env") ||
    value.includes("Bun.env") ||
    value.includes("fromEnv(") ||
    value.includes("ctx.env(")
  ) {
    return true;
  }
  if (/^<[^>\s]+>$/.test(value)) return true;
  if (/^(?:\$|https?:\/\/|wss?:\/\/|\/|\.\.?\/|~\/|sha(?:1|256|384|512)-)/i.test(value)) return true;
  // Repeated single char or trivial sequence (e.g. "00000000...", "xxxxxxxx...").
  if (/^(.)\1{7,}$/.test(value)) return true;
  const lower = value.toLowerCase();
  if (PLACEHOLDER_SUBSTRINGS.some((p) => lower.includes(p))) return true;
  if (/^(?:12345678|abcdefgh|qwertyui)/i.test(lower)) return true;
  return false;
}

function isHighEntropySecret(value: string): boolean {
  if (value.length < 16 || isPlaceholderValue(value)) return false;
  const entropy = shannonEntropy(value);
  const stats = charClasses(value);
  const isHex = /^[0-9a-fA-F]+$/.test(value);
  if (isHex) {
    return value.length >= 32 && stats.digitCount >= 2 && entropy >= 3.2;
  }
  // Avoid flagging SCREAMING_SNAKE_CASE constants with trailing digits (e.g. MY_TOKEN_123) unless truly high-entropy.
  if (/^[A-Z0-9_]+$/.test(value) && value.includes("_")) {
    return value.length >= 24 && stats.digitCount >= 4 && entropy >= 4.0;
  }
  if (value.length < 20) {
    return stats.classes >= 3 && stats.digitCount >= 2 && entropy >= 3.7;
  }
  // Distinguish real random tokens/base64/passwords from English CamelCase/snake_case identifiers.
  if (stats.digitCount >= 2 && stats.classes >= 2 && entropy >= 3.8) return true;
  if (stats.classes >= 3 && stats.symbol && entropy >= 4.0) return true;
  return false;
}

interface BuiltinRule {
  id: string;
  description: string;
  pattern: RegExp;
  /** Group index containing the candidate secret value (default 0). */
  valueGroup?: number;
  /** Extra predicate to suppress low-signal matches without exposing the matched value. */
  validate?: (match: RegExpExecArray, line: string) => boolean;
}

const BUILTIN_RULES: readonly BuiltinRule[] = [
  {
    id: "private-key",
    description: "Private key block",
    pattern: /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    id: "aws-access-key-id",
    description: "AWS access key ID",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "aws-secret-access-key",
    description: "AWS secret access key",
    pattern: /\b(?:aws_secret_access_key|aws_secret_key|awsSecretAccessKey)\b\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?(?![A-Za-z0-9/+=])/gi,
    valueGroup: 1,
    validate: (m) => {
      const v = m[1] ?? "";
      return !isPlaceholderValue(v) && shannonEntropy(v) >= 3.5;
    },
  },
  {
    id: "github-token",
    description: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9]{20,}_[A-Za-z0-9]{40,})\b/g,
  },
  {
    id: "anthropic-api-key",
    description: "Anthropic API key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: "openai-api-key",
    description: "OpenAI API key",
    pattern: /\bsk-(?:(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}|[A-Za-z0-9]{48})\b/g,
  },
  {
    id: "clerk-secret-key",
    description: "Clerk secret key",
    pattern: /\b(?:CLERK_SECRET_KEY|clerk[_-]?secret[_-]?key)\b\s*[:=]\s*["']?([A-Za-z0-9._+/=-]{16,})["']?/gi,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "clerk-secret-key",
    description: "Clerk secret key",
    pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{20,}\b/g,
    validate: (_m, line) => /clerk/i.test(line),
  },
  {
    id: "stripe-key",
    description: "Stripe secret or webhook key",
    pattern: /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}|whsec_[A-Za-z0-9]{24,})\b/g,
    validate: (_m, line) => !/clerk/i.test(line),
  },
  {
    id: "freestyle-api-key",
    description: "Freestyle API key",
    pattern: /\b(?:FREESTYLE_API_KEY|freestyle[_-]?(?:api[_-]?)?key)\b\s*[:=]\s*["']?([A-Za-z0-9._+/=-]{16,})["']?/gi,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "freestyle-api-key",
    description: "Freestyle API key",
    pattern: /\bfreestyle\s*\([^)\n]*\bapiKey\s*:\s*["']([A-Za-z0-9._+/=-]{16,})["']/g,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "instabox-api-key",
    description: "Instabox API key",
    pattern: /\b(?:ibx|instabox)_[A-Za-z0-9_-]{20,}\b/g,
    validate: (m) => {
      const v = m[0] ?? "";
      return !isPlaceholderValue(v) && shannonEntropy(v) >= 3.2;
    },
  },
  {
    id: "instabox-api-key",
    description: "Instabox API key",
    pattern: /\b(?:INSTABOX_API_KEY|instabox[_-]?(?:api[_-]?)?key)\b\s*[:=]\s*["']?([A-Za-z0-9._+/=-]{16,})["']?/gi,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "instabox-api-key",
    description: "Instabox API key",
    pattern: /\binstabox\s*\([^)\n]*\bapiKey\s*:\s*["']([A-Za-z0-9._+/=-]{16,})["']/g,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "boat-api-key",
    description: "boat.dev API key",
    pattern: /\bboat_[A-Za-z0-9_-]{20,}\b/g,
    validate: (m) => {
      const v = m[0] ?? "";
      return !isPlaceholderValue(v) && shannonEntropy(v) >= 3.2;
    },
  },
  {
    id: "boat-api-key",
    description: "boat.dev API key",
    pattern: /\b(?:BOAT_API_KEY|boat[_-]?(?:api[_-]?)?key)\b\s*[:=]\s*["']?([A-Za-z0-9._+/=-]{16,})["']?/gi,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "boat-api-key",
    description: "boat.dev API key",
    pattern: /\bboat\s*\([^)\n]*\bapiKey\s*:\s*["']([A-Za-z0-9._+/=-]{16,})["']/g,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "modal-token",
    description: "Modal token secret",
    pattern: /\bas-[A-Za-z0-9]{20,}\b/g,
    validate: (m) => {
      const v = (m[0] ?? "").slice(3);
      const stats = charClasses(v);
      return stats.classes >= 2 && stats.digitCount >= 1 && shannonEntropy(v) >= 3.2;
    },
  },
  {
    id: "modal-token",
    description: "Modal token secret",
    pattern: /\b(?:MODAL_TOKEN_SECRET|modal[_-]?token[_-]?secret)\b\s*[:=]\s*["']?([A-Za-z0-9._+/=-]{16,})["']?/gi,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "modal-token",
    description: "Modal token secret",
    pattern: /\bmodal\s*\([^)\n]*\btokenSecret\s*:\s*["']([A-Za-z0-9._+/=-]{16,})["']/g,
    valueGroup: 1,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    id: "slack-token",
    description: "Slack token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    id: "google-api-key",
    description: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: "npm-token",
    description: "npm access token",
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
  },
  {
    id: "jwt-token",
    description: "Hardcoded JWT token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    id: "bearer-token",
    description: "Hardcoded Authorization Bearer token",
    pattern: /\bAuthorization\b\s*[:=]\s*["']Bearer\s+([A-Za-z0-9._~+/=-]{20,})["']/gi,
    valueGroup: 1,
    validate: (m) => isHighEntropySecret(m[1] ?? ""),
  },
  {
    id: "url-credentials",
    description: "URL with embedded credentials",
    pattern: /\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^/\s:@"'`]+:([^/\s@"'`]{8,})@[^\s"'`]+/gi,
    valueGroup: 1,
    validate: (m) => {
      const v = m[1] ?? "";
      return !isPlaceholderValue(v) && shannonEntropy(v) >= 3.0;
    },
  },
  {
    id: "generic-high-entropy",
    description: "High-entropy secret assignment",
    pattern:
      /(?:^|[\s,{([;"'])([A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?key|auth[_-]?token|bearer[_-]?token|private[_-]?key|client[_-]?secret|signing[_-]?key|password|passwd|token|credential)[A-Za-z0-9_.-]*)\s*[:=]\s*["'`]([^"'`\s]{16,})["'`]/gi,
    valueGroup: 2,
    validate: (m) => isHighEntropySecret(m[2] ?? ""),
  },
  {
    id: "generic-high-entropy",
    description: "High-entropy secret assignment",
    pattern:
      /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*(?:API_KEY|SECRET|ACCESS_KEY|PRIVATE_KEY|PASSWORD|PASSWD|TOKEN|CREDENTIAL)[A-Z0-9_]*)=([^\s#"'`]{16,})/g,
    valueGroup: 2,
    validate: (m) => isHighEntropySecret(m[2] ?? ""),
  },
];

function compileAllowPatterns(patterns: readonly (string | RegExp)[] | undefined): RegExp[] {
  if (!patterns?.length) return [];
  return patterns.map((p) => {
    if (p instanceof RegExp) return new RegExp(p.source, p.flags.replace(/g/g, ""));
    try {
      return new RegExp(p);
    } catch (error) {
      throw new Error(`Invalid sync.secretScan.allowPatterns regex "${p}": ${errorMessage(error)}`, {
        cause: error,
      });
    }
  });
}

function isAllowedByPatterns(allowPatterns: readonly RegExp[], line: string, matchedValue: string): boolean {
  for (const re of allowPatterns) {
    if (re.test(matchedValue) || re.test(line)) return true;
  }
  return false;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Whether pre-upload secret scanning is enabled for the given `SyncOptions`-like config. */
export function isSecretScanEnabled(config: { secretScan?: SecretScanConfig | undefined } | undefined): boolean {
  if (!config || config.secretScan === undefined) return true;
  if (typeof config.secretScan === "boolean") return config.secretScan;
  return config.secretScan.enabled !== false;
}

/** Extract normalized `SecretScanOptions` from a `SyncOptions`-like config. */
export function resolveSecretScanOptions(config: { secretScan?: SecretScanConfig | undefined } | undefined): SecretScanOptions {
  if (!config || config.secretScan === undefined) return {};
  if (typeof config.secretScan === "boolean") return { enabled: config.secretScan };
  return config.secretScan;
}

/** Format secret findings into a clear error message. Never prints matched secret values. */
export function formatSecretFindings(findings: readonly SecretFinding[]): string {
  const shown = findings.slice(0, MAX_REPORTED_FINDINGS);
  const lines = shown.map((f) => `  - ${f.file}:${f.line} [${f.rule}] ${f.description}${f.scanner === "gitleaks" ? " (gitleaks)" : ""}`);
  if (findings.length > shown.length) {
    lines.push(`  ... and ${findings.length - shown.length} more finding(s).`);
  }
  return [
    `Pre-upload secret scan blocked upload: found ${findings.length} potential secret(s) in files to upload (matched values redacted):`,
    ...lines,
    "Move secrets to .env.local (with forwardEnv), add an allowlist entry in sync.secretScan, or pass --skip-secret-scan if verified safe.",
  ].join("\n");
}

/** Error thrown when pre-upload secret scanning blocks a working-tree upload. */
export class SecretScanError extends Error {
  constructor(
    readonly findings: readonly SecretFinding[],
    message = formatSecretFindings(findings),
  ) {
    super(message);
    this.name = "SecretScanError";
  }
}

function scanLines(
  file: string,
  lines: readonly string[],
  allowRules: ReadonlySet<string>,
  allowPatterns: readonly RegExp[],
): SecretFinding[] {
  const findings: SecretFinding[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || INLINE_ALLOW_RE.test(line)) continue;
    const lineNum = i + 1;
    const matchedRules = new Set<string>();

    for (const rule of BUILTIN_RULES) {
      if (allowRules.has(rule.id) || matchedRules.has(rule.id)) continue;
      // Avoid double-reporting the same line with a lower-specificity rule once a specific rule matched.
      if (matchedRules.size > 0 && rule.id === "generic-high-entropy") continue;

      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(line)) !== null) {
        if (rule.validate && !rule.validate(match, line)) continue;
        const candidate = match[rule.valueGroup ?? 0] ?? match[0] ?? "";
        if (allowPatterns.length && isAllowedByPatterns(allowPatterns, line, candidate)) continue;

        findings.push({
          file,
          line: lineNum,
          rule: rule.id,
          description: rule.description,
          scanner: "builtin",
        });
        matchedRules.add(rule.id);
        break;
      }
    }
  }

  return findings;
}

/**
 * Scan in-memory file contents using the built-in zero-dependency secret scanner.
 * Never returns or logs matched secret values.
 */
export function scanContent(file: string, content: string, options: SecretScanOptions = {}): SecretFinding[] {
  if (options.enabled === false) return [];
  if (options.allowPaths?.length && matches(file, options.allowPaths)) return [];
  const allowRules = new Set(options.allowRules ?? []);
  const allowPatterns = compileAllowPatterns(options.allowPatterns);
  return scanLines(file, content.split(/\r?\n/), allowRules, allowPatterns);
}

const GitleaksReportSchema = z.union([
  z.null(),
  z.array(
    z.object({
      File: z.string(),
      StartLine: z.number().int().nonnegative().optional(),
      RuleID: z.string().optional(),
      Description: z.string().optional(),
    }),
  ),
]);

type GitleaksMode = "auto" | "always" | "never";

function normalizeGitleaksMode(mode: SecretScanOptions["gitleaks"]): GitleaksMode {
  if (mode === undefined || mode === "auto") return "auto";
  if (mode === true || mode === "always") return "always";
  return "never";
}

interface StagedGitleaksFile {
  stageRel: string;
  srcPath: string;
  reportFile: string;
  lines: readonly string[];
}

function runGitleaksOnStaged(
  staged: readonly StagedGitleaksFile[],
  options: SecretScanOptions,
  allowRules: ReadonlySet<string>,
  allowPatterns: readonly RegExp[],
  configRoot?: string,
): SecretFinding[] {
  const mode = normalizeGitleaksMode(options.gitleaks);
  if (mode === "never" || staged.length === 0) return [];

  const bin = options.gitleaksPath ?? "gitleaks";
  // Probe availability before creating staging directories or hardlinking files.
  const probe = spawnSync(bin, ["--version"], { stdio: "ignore" });
  if (probe.error) {
    const code = (probe.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (mode === "always") {
        throw new Error(`gitleaks is required by sync.secretScan.gitleaks, but "${bin}" was not found.`);
      }
      return [];
    }
    if (mode === "always") {
      throw new Error(`gitleaks execution failed (${code ?? "unknown error"}).`);
    }
    log(`Warning: optional gitleaks scan failed to start (${code ?? "error"}); continuing with built-in secret scan.`);
    return [];
  }

  const stageDir = mkdtempSync(join(tmpdir(), "agenthaul-gitleaks-src-"));
  const reportDir = mkdtempSync(join(tmpdir(), "agenthaul-gitleaks-out-"));
  const reportPath = join(reportDir, "report.json");
  const stagedByRel = new Map<string, StagedGitleaksFile>();

  try {
    let stagedCount = 0;
    for (const entry of staged) {
      const dst = resolve(stageDir, entry.stageRel);
      const check = relative(stageDir, dst);
      if (!check || check.startsWith("..")) continue;
      mkdirSync(dirname(dst), { recursive: true });
      try {
        linkSync(entry.srcPath, dst);
      } catch {
        copyFileSync(entry.srcPath, dst);
      }
      stagedByRel.set(entry.stageRel.replace(/\\/g, "/"), entry);
      stagedCount++;
    }
    if (stagedCount === 0) return [];

    const args = [
      "detect",
      "--no-git",
      "--source",
      stageDir,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--redact",
      "--no-banner",
      "--exit-code",
      "1",
    ];
    if (configRoot) {
      const repoGitleaksConfig = join(configRoot, ".gitleaks.toml");
      if (existsSync(repoGitleaksConfig)) {
        args.push("--config", repoGitleaksConfig);
      }
    }

    const res = spawnSync(bin, args, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });

    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (mode === "always") {
          throw new Error(`gitleaks is required by sync.secretScan.gitleaks, but "${bin}" was not found.`);
        }
        return [];
      }
      if (mode === "always") {
        throw new Error(`gitleaks execution failed (${code ?? "unknown error"}).`);
      }
      log(`Warning: optional gitleaks scan failed to start (${code ?? "error"}); continuing with built-in secret scan.`);
      return [];
    }

    if (res.status === 0) return [];
    if (res.status !== 1) {
      if (mode === "always") {
        throw new Error(`gitleaks exited with unexpected status ${res.status ?? "null"}.`);
      }
      log(`Warning: optional gitleaks scan exited with status ${res.status ?? "null"}; continuing with built-in secret scan.`);
      return [];
    }

    if (!existsSync(reportPath)) return [];
    const rawReport = readFileSync(reportPath, "utf8").trim();
    if (!rawReport) return [];
    const parsed = tryParseJson(rawReport, GitleaksReportSchema);
    if (parsed === undefined) {
      if (mode === "always") throw new Error("gitleaks produced an unreadable JSON report.");
      return [];
    }
    if (!parsed) return [];

    const findings: SecretFinding[] = [];
    for (const item of parsed) {
      const normalizedFile = relative(stageDir, resolve(stageDir, item.File)).replace(/\\/g, "/");
      if (!normalizedFile || normalizedFile.startsWith("..")) continue;
      const entry = stagedByRel.get(normalizedFile);
      if (!entry) continue;
      const rule = item.RuleID?.trim() || "gitleaks";
      if (allowRules.has(rule)) continue;
      const lineNum = item.StartLine && item.StartLine > 0 ? item.StartLine : 1;
      const lineText = entry.lines[lineNum - 1] ?? "";
      if (lineText && INLINE_ALLOW_RE.test(lineText)) continue;
      if (allowPatterns.length && lineText && allowPatterns.some((re) => re.test(lineText))) continue;

      findings.push({
        file: entry.reportFile,
        line: lineNum,
        rule,
        description: item.Description?.trim() || `Detected by gitleaks (${rule})`,
        scanner: "gitleaks",
      });
    }
    return findings;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(reportDir, { recursive: true, force: true });
  }
}

function mergeAndSortFindings(findings: SecretFinding[], gitleaksFindings: readonly SecretFinding[]): SecretFinding[] {
  if (gitleaksFindings.length > 0) {
    const seenLine = new Set(findings.map((f) => `${f.file}:${f.line}`));
    for (const f of gitleaksFindings) {
      const key = `${f.file}:${f.line}`;
      if (!seenLine.has(key)) {
        seenLine.add(key);
        findings.push(f);
      }
    }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return findings;
}

/**
 * Scan the given repository-relative `files` under `root` for hardcoded secrets.
 * Skips symlinks, binary files, oversized files, and allowlisted paths/patterns/rules.
 * Never logs or returns matched secret values.
 */
export function scanFiles(root: string, files: readonly string[], options: SecretScanOptions = {}): SecretFinding[] {
  if (options.enabled === false || files.length === 0) return [];
  const allowRules = new Set(options.allowRules ?? []);
  const allowPatterns = compileAllowPatterns(options.allowPatterns);

  const findings: SecretFinding[] = [];
  const staged: StagedGitleaksFile[] = [];
  const useGitleaks = normalizeGitleaksMode(options.gitleaks) !== "never";

  for (const rel of files) {
    if (options.allowPaths?.length && matches(rel, options.allowPaths)) continue;
    if (BINARY_EXTENSIONS.has(extname(rel).toLowerCase())) continue;

    const full = join(root, rel);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_BYTES) continue;

    const buf = readFileSync(full);
    if (isBinaryBuffer(buf)) continue;

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (useGitleaks) {
      staged.push({ stageRel: rel, srcPath: full, reportFile: rel, lines });
    }

    findings.push(...scanLines(rel, lines, allowRules, allowPatterns));
  }

  const gitleaksFindings = runGitleaksOnStaged(staged, options, allowRules, allowPatterns, root);
  return mergeAndSortFindings(findings, gitleaksFindings);
}

/** Scan in-memory text under `label` and throw `SecretScanError` if any potential secrets are found. */
export function assertNoSecretsInText(
  label: string,
  content: string,
  config?: { secretScan?: SecretScanConfig | undefined },
): void {
  if (!isSecretScanEnabled(config) || !content) return;
  const findings = scanContent(label, content, resolveSecretScanOptions(config));
  if (findings.length > 0) throw new SecretScanError(findings);
}

/**
 * Scan resolved/absolute file paths for hardcoded secrets without silently skipping symlinks.
 * Still skips binary extensions (when both link and target are binary), NUL buffers, and files > 2 MiB.
 * Throws `SecretScanError` with redacted values if any potential secrets are found.
 */
export function assertNoSecretsInFiles(
  files: readonly string[],
  config?: { secretScan?: SecretScanConfig | undefined },
): void {
  if (!isSecretScanEnabled(config) || files.length === 0) return;
  const options = resolveSecretScanOptions(config);
  if (options.enabled === false) return;

  const allowRules = new Set(options.allowRules ?? []);
  const allowPatterns = compileAllowPatterns(options.allowPatterns);
  const findings: SecretFinding[] = [];
  const staged: StagedGitleaksFile[] = [];
  const useGitleaks = normalizeGitleaksMode(options.gitleaks) !== "never";

  for (const file of files) {
    const full = resolve(file);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_BYTES) continue;

    let real = full;
    try {
      real = realpathSync(full);
    } catch {
      // Fall back to resolved path if realpath fails after stat succeeded.
    }

    if (
      options.allowPaths?.length &&
      matchesPath(full, options.allowPaths) &&
      (real === full || matchesPath(real, options.allowPaths))
    ) {
      continue;
    }
    if (
      BINARY_EXTENSIONS.has(extname(full).toLowerCase()) &&
      BINARY_EXTENSIONS.has(extname(real).toLowerCase())
    ) {
      continue;
    }

    const buf = readFileSync(full);
    if (isBinaryBuffer(buf)) continue;

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (useGitleaks) {
      staged.push({ stageRel: join(String(staged.length), basename(real)), srcPath: real, reportFile: file, lines });
    }

    findings.push(...scanLines(file, lines, allowRules, allowPatterns));
  }

  const gitleaksFindings = runGitleaksOnStaged(staged, options, allowRules, allowPatterns);
  const merged = mergeAndSortFindings(findings, gitleaksFindings);
  if (merged.length > 0) throw new SecretScanError(merged);
}

/** Run the pre-upload secret scanner and throw `SecretScanError` if any potential secrets are found. */
export function assertNoSecrets(
  root: string,
  files: readonly string[],
  config?: { secretScan?: SecretScanConfig | undefined },
): void {
  if (!isSecretScanEnabled(config) || files.length === 0) return;
  const findings = scanFiles(root, files, resolveSecretScanOptions(config));
  if (findings.length > 0) throw new SecretScanError(findings);
}
