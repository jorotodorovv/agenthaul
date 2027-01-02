import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { validateConfigCapabilities } from "./capabilities.js";
import { log } from "./core/log.js";
import type { WorkspaceConfig } from "./presets/workspace.js";
import type { MachineSpecInput } from "./core/routing.js";
import type { BatchRunner } from "./core/runner.js";
import type { SecretScanConfig } from "./core/secrets.js";
import type { SyncOptions } from "./core/sync.js";
import { phoneConfigSchema, type PhoneConfig } from "./phone/config.js";
export type { PhoneConfig } from "./phone/config.js";
import type { Sink } from "./sinks/types.js";
import type { TurboCacheConfig } from "./core/cache.js";
import { localEnv, type EnvConfig } from "./core/env.js";
import { repoRoot } from "./core/proc.js";
import type { UsageConfig } from "./core/usage.js";

/** Context handed to config callbacks. */
export interface Ctx {
  /** Repository root on this machine. */
  root: string;
  /** Read a variable from the environment or .env.local (this checkout's, then the main checkout's). */
  env(name: string): string | undefined;
}

export interface CheckConfig {
  machine: MachineSpecInput;
  /** Runs before the steps, in the uploaded tree (e.g. `bun install --frozen-lockfile`). A failure stops the run. */
  setup?: string;
  /** Named steps, run in order; every step runs even if an earlier one fails. */
  steps: Record<string, string>;
  /** Steps to run when none are named on the command line. Default: all. */
  defaultSteps?: string[];
  /** Variable names forwarded from this machine (environment or .env.local) to the steps. */
  forwardEnv?: string[];
  /** Extra environment for the steps (static map or `(ctx) => map`). `~/` is expanded to the remote home. */
  env?: EnvConfig;
  /** Run independent steps concurrently on the machine. Default false. */
  parallel?: boolean;
  /** Upper bound for one run, and for how long it holds a shared machine. Default 30. */
  timeoutMinutes?: number;
  /** Lines of a failing step's log to print. Default 30. */
  tailLines?: number;
}

export interface RunConfig {
  machine: MachineSpecInput;
  timeoutMinutes?: number;
  /** Variable names forwarded from this machine to the command. */
  forwardEnv?: string[];
  /** Extra environment for the command (static map or `(ctx) => map`). `~/` is expanded to the remote home. */
  env?: EnvConfig;
}

export interface IosConfig {
  /** Single batch CI runner (e.g. `githubActions()`, `codemagic()`). */
  runner?: BatchRunner;
  /** Multiple named batch CI runners so you can pool free macOS minutes via `--runner <name>`. */
  runners?: Record<string, BatchRunner>;
  /** Default key in `runners` when `--runner` is omitted. */
  defaultRunner?: string;
  /** Workflow id/filename on the CI platform. Defaults to the runner's `defaultWorkflow`. */
  workflow?: string;
  /** Branch/ref on a separate harness repo (skips pushing local repo, sends Maestro flows inline). */
  harnessRef?: string;
  /** Simulator device name (e.g. `"iPhone 16"`). */
  device?: string;
  /** Runner machine/stack override (e.g. `"macos-latest"`, `"mac_mini_m2"`). */
  machine?: string;
  /** Setup script run before iOS simulator or check steps (e.g. `bun install --frozen-lockfile`). */
  setup?: string;
  /** Optional command to build the `.app` simulator bundle on the runner. */
  buildCommand?: string;
  /** Path to an existing `.app` simulator bundle inside the repo or build output. */
  appPath?: string;
  /** URL to a `.zip`/`.tar.gz` archive containing a simulator `.app` bundle. */
  appUrl?: string;
  /** Expo Go: install the simulator Expo Go matching the app's Expo SDK major version. */
  expoGo?: { sdk: (ctx: Ctx) => string | undefined };
  maestro?: {
    /** Flows directory or file, relative to the repo root (e.g. `.maestro`). */
    dir?: string;
    /** Maestro CLI version to install when missing. Default `2.13.0`. */
    version?: string;
    /** App bundle id passed as `APP_ID`. */
    appId?: string;
    /** Extra `-e KEY=VALUE` variables for Maestro runs. */
    env?: (ctx: Ctx) => Promise<Record<string, string>> | Record<string, string>;
  };
  /** Named build/lint/test commands runnable via `agenthaul ios check [step...]`. */
  checks?: Record<string, string>;
  /** Variable names forwarded from this machine (environment or `.env.local`) to the runner. */
  forwardEnv?: string[];
  /** Extra non-secret environment variables passed to the workflow. */
  env?: Record<string, string>;
  /** Upper bound for one batch CI run in minutes. Default 45. */
  timeoutMinutes?: number;
}

/** A generic custom tool exposed via both `agenthaul tool <name>` and `agenthaul mcp`. */
export interface CustomToolConfig {
  /** Short description shown to agents and users. */
  description: string;
  /** Optional Zod schema validating the tool's input (exported as MCP JSON Schema). */
  input?: z.ZodType;
  /** Tool implementation invoked with validated input (or `{}` when no schema is set) and repo context. */
  run: (input: unknown, ctx: Ctx) => Promise<unknown> | unknown;
}

/** Type-safe helper for authoring a `CustomToolConfig` with inferred Zod input types. */
export function defineTool<S extends z.ZodType>(tool: {
  description: string;
  input: S;
  run: (input: z.infer<S>, ctx: Ctx) => Promise<unknown> | unknown;
}): CustomToolConfig;
export function defineTool(tool: {
  description: string;
  input?: undefined;
  run: (input: Record<string, never>, ctx: Ctx) => Promise<unknown> | unknown;
}): CustomToolConfig;
export function defineTool<T>(tool: T): T {
  // The CLI runner and MCP SDK validate inputs before calling run.
  return tool;
}

/** Validate `rawInput` against a custom tool's optional Zod schema and invoke its `run` handler. */
export async function runCustomTool(tool: CustomToolConfig, rawInput: unknown, ctx: Ctx, name = "tool"): Promise<unknown> {
  const inputValue = rawInput === undefined ? {} : rawInput;
  if (tool.input) {
    const parsed = tool.input.safeParse(inputValue);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      throw new Error(`Invalid input for tool "${name}": ${path}${issue?.message ?? "validation failed"}`);
    }
    return tool.run(parsed.data, ctx);
  }
  return tool.run(inputValue, ctx);
}

export interface PublishConfig {
  /** Additional directories (relative to repo root, absolute, or `~/...`) permitted for MCP `agenthaul_publish`. */
  allowOutsidePaths?: string[];
  /** Secret scanning configuration for published files and PR markdown (`false` to disable). Overrides `sync.secretScan` when set. */
  secretScan?: SecretScanConfig;
}

export interface AgenthaulConfig {
  workspace?: WorkspaceConfig;
  check?: CheckConfig;
  /** Machine for `agenthaul run`. Default: the check machine. */
  run?: RunConfig;
  phone?: PhoneConfig;
  /** Batch CI iOS Simulator + macOS/Linux build & check configuration. */
  ios?: IosConfig;
  /** Where artifacts go. `default` is used when no sink is named. */
  sinks?: Record<string, Sink>;
  /** Containment and secret-scan settings for `agenthaul_publish` / `agenthaul publish`. */
  publish?: PublishConfig;
  /** Shared environment variables injected into `check` and `run` jobs (static map or `(ctx) => map`; e.g. Nx, sccache, custom caches). */
  env?: EnvConfig;
  /** Variable names forwarded from this machine (environment or `.env.local`) into `check` and `run` jobs. */
  forwardEnv?: string[];
  /** Turborepo Remote Cache settings, automatically injected into `check` and `run` jobs. */
  cache?: TurboCacheConfig;
  /** Upload filter and pre-upload secret scan settings, on top of .gitignore and the built-in secret patterns. */
  sync?: SyncOptions;
  /** Local usage ledger and per-provider free-tier budget overrides (`agenthaul usage`). */
  usage?: UsageConfig;
  /** Repo-specific custom tools exposed via `agenthaul tool <name>` and `agenthaul mcp`. */
  tools?: Record<string, CustomToolConfig>;
}

export function defineConfig(config: AgenthaulConfig): AgenthaulConfig {
  return config;
}

const CONFIG_FILES = ["agenthaul.config.ts", "agenthaul.config.mts", "agenthaul.config.js", "agenthaul.config.mjs"];
const SCANNABLE_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const RESOLVE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json", ".d.ts"];
const ESM_TS_REMAPS: Record<string, readonly string[]> = {
  ".js": [".ts", ".mts", ".tsx", ".d.ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
  ".jsx": [".tsx"],
};
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);
const NON_REGEX_PUNCT = new Set([")", "]", "}", "++", "--"]);
const PUNCT_CHARS = new Set([".", "(", ")", "{", "}", "[", "]", ",", ";", "*", "=", ":", "?", "!", "&", "|", "^", "~", "+", "-", "/", "%", "<", ">"]);

type Token =
  | { kind: "ident"; value: string }
  | { kind: "string"; value: string }
  | { kind: "template"; value: string }
  | { kind: "punct"; value: string }
  | { kind: "other" };

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isHexDigit(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

function isRelativeSpecifier(spec: string): boolean {
  return spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
}

function decodeEscape(source: string, index: number): { value: string; next: number } {
  const ch = source[index];
  if (ch === undefined) return { value: "", next: index };
  switch (ch) {
    case "n": return { value: "\n", next: index + 1 };
    case "r": return { value: "\r", next: index + 1 };
    case "t": return { value: "\t", next: index + 1 };
    case "b": return { value: "\b", next: index + 1 };
    case "f": return { value: "\f", next: index + 1 };
    case "v": return { value: "\v", next: index + 1 };
    case "0": return { value: "\0", next: index + 1 };
    case "\n":
    case "\u2028":
    case "\u2029":
      return { value: "", next: index + 1 };
    case "\r":
      return { value: "", next: source[index + 1] === "\n" ? index + 2 : index + 1 };
    case "x": {
      const hex = source.slice(index + 1, index + 3);
      if (hex.length === 2 && isHexDigit(hex[0] ?? "") && isHexDigit(hex[1] ?? "")) {
        return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 3 };
      }
      return { value: ch, next: index + 1 };
    }
    case "u": {
      if (source[index + 1] === "{") {
        const close = source.indexOf("}", index + 2);
        if (close > index + 2) {
          const hex = source.slice(index + 2, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const code = parseInt(hex, 16);
            if (code >= 0 && code <= 0x10ffff) {
              return { value: String.fromCodePoint(code), next: close + 1 };
            }
          }
        }
      } else {
        const hex = source.slice(index + 1, index + 5);
        if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
          return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 5 };
        }
      }
      return { value: ch, next: index + 1 };
    }
    default:
      return { value: ch, next: index + 1 };
  }
}

function readStringLiteral(source: string, start: number, quote: string): { value: string; next: number } {
  let value = "";
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) break;
    if (ch === quote) return { value, next: i + 1 };
    if (ch === "\\") {
      const decoded = decodeEscape(source, i + 1);
      value += decoded.value;
      i = decoded.next;
      continue;
    }
    value += ch;
    i += 1;
  }
  return { value, next: i };
}

function readTemplateSegment(
  source: string,
  start: number,
): { value: string; next: number; hasExpression: boolean } {
  let value = "";
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) break;
    if (ch === "`") return { value, next: i + 1, hasExpression: false };
    if (ch === "$" && source[i + 1] === "{") return { value, next: i + 2, hasExpression: true };
    if (ch === "\\") {
      const decoded = decodeEscape(source, i + 1);
      value += decoded.value;
      i = decoded.next;
      continue;
    }
    value += ch;
    i += 1;
  }
  return { value, next: i, hasExpression: false };
}

function skipRegexLiteral(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined || ch === "\n" || ch === "\r") return i;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      i += 1;
      while (i < source.length) {
        const flag = source[i];
        if (!flag || !((flag >= "a" && flag <= "z") || (flag >= "A" && flag <= "Z"))) break;
        i += 1;
      }
      return i;
    }
    i += 1;
  }
  return i;
}

function canStartRegex(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "punct") return !NON_REGEX_PUNCT.has(prev.value);
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  return false;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const templateBraceDepths: number[] = [];
  let i = 0;

  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    i = nl === -1 ? source.length : nl + 1;
  }

  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) break;

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }

    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }

    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }

    if (ch === "'" || ch === "\"") {
      const str = readStringLiteral(source, i, ch);
      tokens.push({ kind: "string", value: str.value });
      i = str.next;
      continue;
    }

    if (ch === "`") {
      const seg = readTemplateSegment(source, i + 1);
      i = seg.next;
      if (seg.hasExpression) {
        templateBraceDepths.push(0);
        tokens.push({ kind: "punct", value: "${" });
      } else {
        tokens.push({ kind: "template", value: seg.value });
      }
      continue;
    }

    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths.length - 1;
        templateBraceDepths[top] = (templateBraceDepths[top] ?? 0) + 1;
      }
      tokens.push({ kind: "punct", value: "{" });
      i += 1;
      continue;
    }

    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths.length - 1;
        const depth = templateBraceDepths[top] ?? 0;
        if (depth === 0) {
          templateBraceDepths.pop();
          const seg = readTemplateSegment(source, i + 1);
          i = seg.next;
          if (seg.hasExpression) {
            templateBraceDepths.push(0);
            tokens.push({ kind: "punct", value: "${" });
          } else {
            tokens.push({ kind: "other" });
          }
          continue;
        }
        templateBraceDepths[top] = depth - 1;
      }
      tokens.push({ kind: "punct", value: "}" });
      i += 1;
      continue;
    }

    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i = skipRegexLiteral(source, i);
      tokens.push({ kind: "other" });
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < source.length && isIdentPart(source[end] ?? "")) end += 1;
      tokens.push({ kind: "ident", value: source.slice(i, end) });
      i = end;
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      let end = i + 1;
      while (end < source.length && isIdentPart(source[end] ?? "")) end += 1;
      tokens.push({ kind: "other" });
      i = end;
      continue;
    }

    const next = source[i + 1];
    if (ch === "?" && next === ".") {
      const after = source[i + 2];
      if (!after || after < "0" || after > "9") {
        tokens.push({ kind: "punct", value: "?." });
        i += 2;
        continue;
      }
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      tokens.push({ kind: "punct", value: `${ch}${next}` });
      i += 2;
      continue;
    }
    if (PUNCT_CHARS.has(ch)) {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }

    tokens.push({ kind: "other" });
    i += 1;
  }

  return tokens;
}

function extractRelativeSpecifiers(source: string): string[] {
  const tokens = tokenize(source);
  const found: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.kind !== "ident") continue;

    const prev = tokens[i - 1];
    if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) continue;

    if (token.value === "require" || token.value === "import") {
      const open = tokens[i + 1];
      const arg = tokens[i + 2];
      const after = tokens[i + 3];
      if (
        open?.kind === "punct" &&
        open.value === "(" &&
        (arg?.kind === "string" || arg?.kind === "template") &&
        after?.kind === "punct" &&
        (after.value === "," || after.value === ")")
      ) {
        if (isRelativeSpecifier(arg.value)) found.push(arg.value);
        continue;
      }
    }

    if (token.value === "import") {
      let j = i + 1;
      const first = tokens[j];
      if (first?.kind === "string") {
        if (isRelativeSpecifier(first.value)) found.push(first.value);
        continue;
      }

      if (first?.kind === "ident" && first.value === "type") {
        const next = tokens[j + 1];
        const afterNext = tokens[j + 2];
        const isDefaultNamedType =
          next?.kind === "ident" && next.value === "from" && afterNext?.kind === "string";
        if (!isDefaultNamedType && next && (next.kind === "ident" || (next.kind === "punct" && (next.value === "{" || next.value === "*")))) {
          j += 1;
        }
      }

      let braceDepth = 0;
      let sawCloseBraceAtZero = false;
      while (j < tokens.length) {
        const t = tokens[j];
        if (!t) break;

        if (braceDepth > 0) {
          if (t.kind === "punct" && t.value === "{") {
            braceDepth += 1;
          } else if (t.kind === "punct" && t.value === "}") {
            braceDepth -= 1;
            if (braceDepth === 0) sawCloseBraceAtZero = true;
          }
          j += 1;
          continue;
        }

        if (sawCloseBraceAtZero) {
          const spec = tokens[j + 1];
          if (t.kind === "ident" && t.value === "from" && spec?.kind === "string") {
            if (isRelativeSpecifier(spec.value)) found.push(spec.value);
          }
          break;
        }

        const next = tokens[j + 1];
        if (t.kind === "ident" && t.value === "from" && next?.kind === "string") {
          if (isRelativeSpecifier(next.value)) found.push(next.value);
          break;
        }

        if (t.kind === "punct" && t.value === "{") {
          braceDepth = 1;
          j += 1;
          continue;
        }

        if (
          (t.kind === "ident" && t.value !== "export" && t.value !== "import") ||
          (t.kind === "punct" && (t.value === "*" || t.value === ","))
        ) {
          j += 1;
          continue;
        }

        break;
      }
      continue;
    }

    if (token.value === "export") {
      let j = i + 1;
      const maybeType = tokens[j];
      if (maybeType?.kind === "ident" && maybeType.value === "type") j += 1;

      const marker = tokens[j];
      if (marker?.kind === "punct" && marker.value === "*") {
        j += 1;
        const maybeAs = tokens[j];
        if (maybeAs?.kind === "ident" && maybeAs.value === "as") {
          j += 1;
          const alias = tokens[j];
          if (alias?.kind === "ident" || alias?.kind === "string") j += 1;
          else continue;
        }
        const from = tokens[j];
        const spec = tokens[j + 1];
        if (from?.kind === "ident" && from.value === "from" && spec?.kind === "string") {
          if (isRelativeSpecifier(spec.value)) found.push(spec.value);
        }
        continue;
      }

      if (marker?.kind === "punct" && marker.value === "{") {
        let braceDepth = 1;
        j += 1;
        while (j < tokens.length && braceDepth > 0) {
          const t = tokens[j];
          if (t?.kind === "punct" && t.value === "{") braceDepth += 1;
          else if (t?.kind === "punct" && t.value === "}") braceDepth -= 1;
          j += 1;
        }
        const from = tokens[j];
        const spec = tokens[j + 1];
        if (braceDepth === 0 && from?.kind === "ident" && from.value === "from" && spec?.kind === "string") {
          if (isRelativeSpecifier(spec.value)) found.push(spec.value);
        }
      }
    }
  }

  return found;
}

function relativeInsideRoot(canonicalRoot: string, canonicalTarget: string): string | undefined {
  const rel = relative(canonicalRoot, canonicalTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

function isFilePath(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveRelativeModule(
  canonicalRoot: string,
  fromCanonicalFile: string,
  fromRelPath: string,
  spec: string,
): { canonicalTarget: string; canonicalRel: string; lexicalRel?: string } {
  const cleanSpec = spec.replace(/[?#].*$/, "");
  const rawTarget = resolve(dirname(fromCanonicalFile), cleanSpec);
  const lexRel = relative(canonicalRoot, rawTarget);
  if (lexRel === ".." || lexRel.startsWith(`..${sep}`) || isAbsolute(lexRel)) {
    throw new Error(`Relative import "${spec}" from "${fromRelPath}" resolves outside repository root.`);
  }

  const candidates: string[] = [rawTarget];
  const ext = extname(rawTarget).toLowerCase();
  const remaps = ESM_TS_REMAPS[ext];
  if (remaps) {
    const stem = rawTarget.slice(0, -ext.length);
    for (const mapped of remaps) candidates.push(`${stem}${mapped}`);
  }
  for (const suffix of RESOLVE_EXTENSIONS) candidates.push(`${rawTarget}${suffix}`);
  for (const suffix of RESOLVE_EXTENSIONS) candidates.push(join(rawTarget, `index${suffix}`));

  const matched = candidates.find((candidate) => isFilePath(candidate));
  if (!matched) {
    throw new Error(`Cannot resolve relative import "${spec}" from "${fromRelPath}".`);
  }

  const canonicalTarget = realpathSync(matched);
  const canonicalRel = relativeInsideRoot(canonicalRoot, canonicalTarget);
  if (!canonicalRel) {
    throw new Error(`Relative import "${spec}" from "${fromRelPath}" resolves outside repository root.`);
  }
  const lexicalRel = relativeInsideRoot(canonicalRoot, matched);
  return lexicalRel && lexicalRel !== canonicalRel
    ? { canonicalTarget, canonicalRel, lexicalRel }
    : { canonicalTarget, canonicalRel };
}

interface ConfigDigestSnapshot {
  canonicalRoot: string;
  canonicalFile: string;
  configPath: string;
  hash: string;
  files: string[];
  stagedFiles: Map<string, Buffer>;
  stagedAliases: Map<string, string>;
}

function computeConfigDigestWithBytes(root: string, file: string): ConfigDigestSnapshot {
  const canonicalRoot = realpathSync(root);
  const canonicalEntry = realpathSync(file);
  const configPath = relativeInsideRoot(canonicalRoot, canonicalEntry);
  if (!configPath || !isFilePath(canonicalEntry)) {
    throw new Error(`Config file ${file} resolves outside repository root ${canonicalRoot}.`);
  }

  const visited = new Map<string, { path: string; sha256: string }>();
  const stagedFiles = new Map<string, Buffer>();
  const stagedAliases = new Map<string, string>();
  const queued = new Set<string>([canonicalEntry]);
  const queue: string[] = [canonicalEntry];
  let hasEntry = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    const currentRel = relativeInsideRoot(canonicalRoot, current);
    if (!currentRel) {
      throw new Error(`Config dependency ${current} resolves outside repository root ${canonicalRoot}.`);
    }
    const bytes = readFileSync(current);
    if (current === canonicalEntry) hasEntry = true;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    visited.set(current, { path: currentRel, sha256 });
    stagedFiles.set(currentRel, bytes);

    if (SCANNABLE_EXTENSIONS.has(extname(current).toLowerCase())) {
      const specs = extractRelativeSpecifiers(bytes.toString("utf8"));
      for (const spec of specs) {
        const resolved = resolveRelativeModule(canonicalRoot, current, currentRel, spec);
        if (resolved.lexicalRel && !stagedAliases.has(resolved.lexicalRel)) {
          stagedAliases.set(resolved.lexicalRel, resolved.canonicalRel);
        }
        if (!visited.has(resolved.canonicalTarget) && !queued.has(resolved.canonicalTarget)) {
          queued.add(resolved.canonicalTarget);
          queue.push(resolved.canonicalTarget);
        }
      }
    }
  }

  if (!hasEntry) {
    throw new Error(`Unable to read config file ${file}.`);
  }

  const entries = [...visited.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256")
    .update(JSON.stringify({ configPath, files: entries }))
    .digest("hex");
  return {
    canonicalRoot,
    canonicalFile: canonicalEntry,
    configPath,
    hash,
    files: entries.map((entry) => entry.path),
    stagedFiles,
    stagedAliases,
  };
}

/**
 * Compute a deterministic SHA-256 digest of a config file and all transitively imported
 * static local relative modules inside `root`. Fails if the config or any relative import
 * escapes `root` (including via symlinks) or cannot be resolved.
 */
export function computeConfigDigest(
  root: string,
  file: string,
): { configPath: string; hash: string; files: string[] } {
  const { configPath, hash, files } = computeConfigDigestWithBytes(root, file);
  return { configPath, hash, files };
}

/** Root configs win, then the hidden directory, then a tools-only installation. */
export function discoverConfig(root: string): string | undefined {
  for (const dir of ["", ".agenthaul", "tools/agenthaul"]) {
    for (const name of CONFIG_FILES) {
      const file = join(root, dir, name);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

export function makeCtx(root: string): Ctx {
  return { root, env: (name) => localEnv(name, root) };
}

const BUILTIN_BUDGET_UNITS = new Set(["freestyle", "codespaces", "modal", "codemagic", "github-actions"]);

function isValidCacheUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname) && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

let cachedConfigSchema: z.ZodType | undefined;

function getConfigSchema(): z.ZodType {
  if (cachedConfigSchema) return cachedConfigSchema;
  const ProviderShapeSchema = z.looseObject({
    name: z.string().min(1),
    maxExecMs: z.number().positive(),
    create: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    lookup: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    wake: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    exec: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    write: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    read: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    destroy: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  });

  const EphemeralSpecSchema = z.strictObject({
    provider: ProviderShapeSchema,
    from: z.string().optional(),
    lifetimeMinutes: z.number().positive().optional(),
    labels: z.record(z.string(), z.string()).optional(),
  });

  const PersistentSpecSchema = z.strictObject({
    provider: ProviderShapeSchema,
    persistent: z
      .strictObject({
        id: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
      })
      .refine((p) => Boolean(p.id || p.name), "persistent machine needs id or name"),
    queue: z.boolean().optional(),
    maxQueueDepth: z.number().int().nonnegative().optional(),
  });

  // A union can hide unknown keys behind a generic "Invalid input" or accept the wrong branch.
  function validateBranch(select: (value: unknown) => z.ZodType) {
    return z.unknown().superRefine((value, ctx) => {
      const result = select(value).safeParse(value);
      if (!result.success) {
        for (const issue of result.error.issues) ctx.addIssue({ ...issue });
      }
    });
  }

  // Match isPersistent() even when the persistent spec is malformed.
  const MachineSpecSchema = validateBranch(value =>
    value !== null && typeof value === "object" && "persistent" in value ? PersistentSpecSchema : EphemeralSpecSchema,
  );
  const MachineSpecInputSchema = validateBranch(value =>
    Array.isArray(value) ? z.array(MachineSpecSchema).min(1) : MachineSpecSchema,
  );

  const SinkShapeSchema = z.looseObject({
    name: z.string().min(1),
    maxFiles: z.number().int().positive().optional(),
    put: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    publishPr: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function").optional(),
  });

  const BatchRunnerShapeSchema = z.looseObject({
    name: z.string().min(1),
    trigger: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    status: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    cancel: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    artifacts: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
    downloadArtifact: z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function"),
  });

  const FnSchema = z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function", "must be a function");
  const ZodTypeSchema = z.custom<z.ZodType>(
    (v) => typeof v === "object" && v !== null && typeof (v as { safeParse?: unknown }).safeParse === "function",
    "must be a Zod schema",
  );
  const ToolNameSchema = z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "tool name must start with a letter or digit and contain only letters, digits, '_' or '-'");
  const BudgetUnitSchema = z.enum(["vcpuHours", "machineMinutes", "phoneHours", "usd"]);
  const ProviderBudgetSchema = z.strictObject({
    label: z.string().min(1).optional(),
    vcpus: z.number().positive().optional(),
    usdPerHour: z.number().nonnegative().optional(),
    limit: z.number().positive().optional(),
    unit: BudgetUnitSchema.optional(),
    warnAt: z.number().gt(0).lte(1).optional(),
    note: z.string().optional(),
  });

  const SecretScanOptionsSchema = z.strictObject({
    enabled: z.boolean().optional(),
    allowPaths: z.array(z.string().min(1)).optional(),
    allowPatterns: z
      .array(
        z.union([
          z
            .string()
            .min(1)
            .refine((pattern) => {
              try {
                return Boolean(new RegExp(pattern));
              } catch {
                return false;
              }
            }, "must be a valid regular expression"),
          z.instanceof(RegExp),
        ]),
      )
      .optional(),
    allowRules: z.array(z.string().min(1)).optional(),
    gitleaks: z.union([z.enum(["auto", "always", "never"]), z.boolean()]).optional(),
    gitleaksPath: z.string().min(1).optional(),
  });
  const SecretScanConfigSchema = validateBranch(value => typeof value === "boolean" ? z.boolean() : SecretScanOptionsSchema);
  const EnvConfigSchema = validateBranch((v) =>
    typeof v === "function" ? FnSchema : z.record(z.string(), z.string()),
  );

  cachedConfigSchema = z.strictObject({
    workspace: z.strictObject({
      machine: PersistentSpecSchema,
      idleCheck: z.string().trim().min(1).optional(),
      idleSeconds: z.number().int().positive().optional(),
      timeoutMinutes: z.number().positive().optional(),
    }).optional(),
    check: z
      .strictObject({
        machine: MachineSpecInputSchema,
        setup: z.string().optional(),
        steps: z.record(z.string(), z.string()),
        defaultSteps: z.array(z.string()).optional(),
        forwardEnv: z.array(z.string()).optional(),
        env: EnvConfigSchema.optional(),
        parallel: z.boolean().optional(),
        timeoutMinutes: z.number().positive().optional(),
        tailLines: z.number().int().positive().optional(),
      })
      .optional(),
    run: z
      .strictObject({
        machine: MachineSpecInputSchema,
        timeoutMinutes: z.number().positive().optional(),
        forwardEnv: z.array(z.string()).optional(),
        env: EnvConfigSchema.optional(),
      })
      .optional(),
    phone: phoneConfigSchema(MachineSpecSchema, FnSchema).optional(),
    ios: z
      .strictObject({
        runner: BatchRunnerShapeSchema.optional(),
        runners: z.record(z.string(), BatchRunnerShapeSchema).optional(),
        defaultRunner: z.string().min(1).optional(),
        workflow: z.string().min(1).optional(),
        harnessRef: z.string().min(1).optional(),
        device: z.string().min(1).optional(),
        machine: z.string().min(1).optional(),
        setup: z.string().optional(),
        buildCommand: z.string().optional(),
        appPath: z.string().optional(),
        appUrl: z.string().optional(),
        expoGo: z.strictObject({ sdk: FnSchema }).optional(),
        maestro: z
          .strictObject({
            dir: z.string().optional(),
            version: z.string().optional(),
            appId: z.string().optional(),
            env: FnSchema.optional(),
          })
          .optional(),
        checks: z.record(z.string(), z.string()).optional(),
        forwardEnv: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        timeoutMinutes: z.number().positive().optional(),
      })
      .refine((c) => Boolean(c.runner || (c.runners && Object.keys(c.runners).length > 0)), "ios config needs runner or runners")
      .optional(),
    sinks: z.record(z.string(), SinkShapeSchema).optional(),
    publish: z
      .strictObject({
        allowOutsidePaths: z.array(z.string().min(1)).optional(),
        secretScan: SecretScanConfigSchema.optional(),
      })
      .optional(),
    env: EnvConfigSchema.optional(),
    forwardEnv: z.array(z.string()).optional(),
    cache: z
      .strictObject({
        url: z
          .string()
          .min(1)
          .refine(isValidCacheUrl, "must be a valid http:// or https:// URL without query or fragment"),
        team: z.string().min(1).optional(),
        token: z.string().optional(),
        signatureKey: z.string().optional(),
        timeoutSeconds: z.number().positive().optional(),
        uploadTimeoutSeconds: z.number().positive().optional(),
        allowAnonymous: z.boolean().optional(),
      })
      .optional(),
    sync: z
      .strictObject({
        exclude: z.array(z.string()).optional(),
        allow: z.array(z.string()).optional(),
        secretScan: SecretScanConfigSchema.optional(),
      })
      .optional(),
    usage: z
      .strictObject({
        ledgerPath: z.string().min(1).optional(),
        enforce: z.enum(["hard", "warn"]).optional(),
        maxConcurrent: z.number().int().positive().optional(),
        warnAt: z.number().gt(0).lte(1).optional(),
        budgets: z
          .record(z.string().min(1), ProviderBudgetSchema)
          .refine(
            (budgets) =>
              Object.entries(budgets).every(
                ([name, b]) => b.limit === undefined || b.unit !== undefined || BUILTIN_BUDGET_UNITS.has(name),
              ),
            "custom provider budget with limit needs a unit (vcpuHours, machineMinutes, phoneHours, or usd)",
          )
          .optional(),
      })
      .optional(),
    tools: z
      .record(
        ToolNameSchema,
        z.strictObject({
          description: z.string().min(1),
          input: ZodTypeSchema.optional(),
          run: FnSchema,
        }),
      )
      .optional(),
  });
  return cachedConfigSchema;
}

/** Validate a loaded config object at runtime, failing fast with clear field paths. */
export function validateConfig(
  raw: unknown,
  source = "agenthaul config",
  options?: { silent?: boolean; skipCapabilities?: boolean },
): AgenthaulConfig {
  const result = getConfigSchema().safeParse(raw);
  if (!result.success) {
    // Include unknown keys even when a typo also leaves a required field missing.
    const details = result.error.issues.map(({ path, message }) =>
      path.length ? `${path.join(".")}: ${message}` : message,
    );
    throw new Error(`Invalid ${source}: ${details.join("; ")}`);
  }
  const config = raw as AgenthaulConfig;
  if (!options?.skipCapabilities) {
    const { errors, warnings } = validateConfigCapabilities(config);
    if (!options?.silent) {
      for (const w of warnings) {
        log(`Warning: ${source}: ${w.path}: ${w.message}${w.suggestion ? ` ${w.suggestion}` : ""}`);
      }
    }
    const first = errors[0];
    if (first) {
      throw new Error(`Invalid ${source}: ${first.path}: ${first.message}${first.suggestion ? ` ${first.suggestion}` : ""}`);
    }
  }
  return config;
}

const activeConfigSnapshots = new Set<string>();
const configSnapshotDirs = new WeakMap<AgenthaulConfig, string>();
let exitCleanupRegistered = false;

function removeSnapshotDir(dir: string): void {
  activeConfigSnapshots.delete(dir);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup during exit or explicit release.
  }
}

function cleanupActiveConfigSnapshots(): void {
  for (const dir of [...activeConfigSnapshots]) {
    removeSnapshotDir(dir);
  }
}

function trackConfigSnapshot(config: AgenthaulConfig, dir: string): void {
  activeConfigSnapshots.add(dir);
  configSnapshotDirs.set(config, dir);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once("exit", cleanupActiveConfigSnapshots);
  }
}

/** Release any temporary staged snapshot directory kept alive for a loaded config's callbacks. */
export function releaseConfigSnapshot(config: AgenthaulConfig): void {
  const dir = configSnapshotDirs.get(config);
  if (!dir) return;
  configSnapshotDirs.delete(config);
  removeSnapshotDir(dir);
}

function hasLexicalPath(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function ancestorResolutionDirs(canonicalRoot: string): string[] {
  const ancestors: string[] = [];
  let current = dirname(canonicalRoot);
  while (current && current !== dirname(current)) {
    if (existsSync(join(current, "node_modules")) || isFilePath(join(current, "package.json"))) {
      ancestors.push(current);
    }
    current = dirname(current);
  }
  ancestors.reverse();
  return ancestors;
}

function collectStagedDirs(digest: ConfigDigestSnapshot): string[] {
  const dirs = new Set<string>([""]);
  const addParents = (relPath: string) => {
    let dir = dirname(relPath);
    while (dir && dir !== "." && dir !== "/") {
      dirs.add(dir);
      const next = dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  };
  for (const relPath of digest.stagedFiles.keys()) addParents(relPath);
  for (const aliasRel of digest.stagedAliases.keys()) addParents(aliasRel);
  return [...dirs];
}

function linkOverlayEntries(srcDir: string, destDir: string): void {
  let entries: string[] | undefined;
  try {
    entries = readdirSync(srcDir);
  } catch {
    entries = undefined;
  }
  if (entries) {
    for (const entry of entries) {
      if (entry === ".git") continue;
      const dest = join(destDir, entry);
      if (hasLexicalPath(dest)) continue;
      try {
        symlinkSync(join(srcDir, entry), dest);
      } catch {
        // Ignore transient entries or unsupported symlink targets.
      }
    }
    return;
  }
  for (const meta of ["node_modules", "package.json", "tsconfig.json"] as const) {
    const src = join(srcDir, meta);
    const dest = join(destDir, meta);
    if (hasLexicalPath(src) && !hasLexicalPath(dest)) {
      try {
        symlinkSync(src, dest);
      } catch {
        // Best-effort fallback when directory listing is unavailable.
      }
    }
  }
}

function canonicalizeWithMissingTail(candidatePath: string): string {
  const abs = resolve(candidatePath);
  const missing: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length > 0 ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isInsideCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const target = canonicalizeWithMissingTail(candidatePath);
  const rel = relative(canonicalRoot, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function resolveSnapshotStageParent(canonicalRoot: string): string | undefined {
  const envTmp = tmpdir();
  if (!isInsideCanonicalRoot(canonicalRoot, envTmp)) {
    return envTmp;
  }
  const xdgCache = process.env.XDG_CACHE_HOME?.trim();
  const fallbacks = [
    ...(xdgCache ? [join(xdgCache, "agenthaul")] : []),
    join(homedir(), ".cache", "agenthaul"),
    ...(process.platform !== "win32" ? ["/tmp"] : []),
  ];
  for (const dir of fallbacks) {
    if (isInsideCanonicalRoot(canonicalRoot, dir)) continue;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    } catch {
      // Try next candidate outside repository root.
    }
  }
  return undefined;
}

function writeStagedSnapshot(stageBase: string, digest: ConfigDigestSnapshot): string {
  // Mirror ancestor node_modules/package.json directories above canonicalRoot so bare package
  // resolution matches in-place execution in monorepos and nested packages.
  let stageRoot = stageBase;
  for (const ancestor of ancestorResolutionDirs(digest.canonicalRoot)) {
    for (const meta of ["node_modules", "package.json"] as const) {
      const src = join(ancestor, meta);
      const dest = join(stageRoot, meta);
      if (hasLexicalPath(src) && !hasLexicalPath(dest)) {
        try {
          symlinkSync(src, dest);
        } catch {
          // Best-effort ancestor link.
        }
      }
    }
    stageRoot = join(stageRoot, "r");
    mkdirSync(stageRoot, { mode: 0o700 });
  }

  for (const [relPath, bytes] of digest.stagedFiles) {
    const dest = join(stageRoot, relPath);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, bytes, { mode: 0o600, flag: "wx" });
  }

  // Stage symlink/lexical aliases as links to their staged canonical targets so relative imports
  // inside the target resolve against the target's directory and share canonical module identity.
  for (const [aliasRel, canonicalRel] of digest.stagedAliases) {
    const aliasDest = join(stageRoot, aliasRel);
    const targetDest = join(stageRoot, canonicalRel);
    if (hasLexicalPath(aliasDest)) continue;
    mkdirSync(dirname(aliasDest), { recursive: true, mode: 0o700 });
    const linkTarget = relative(dirname(aliasDest), targetDest) || targetDest;
    symlinkSync(linkTarget, aliasDest);
  }

  // Overlay non-staged sibling files and directories (e.g. data files read via import.meta.url,
  // package-local node_modules, package.json, tsconfig.json) without shadowing hashed modules.
  for (const relDir of collectStagedDirs(digest)) {
    const srcDir = relDir ? join(digest.canonicalRoot, relDir) : digest.canonicalRoot;
    const destDir = relDir ? join(stageRoot, relDir) : stageRoot;
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    linkOverlayEntries(srcDir, destDir);
  }

  return join(stageRoot, digest.configPath);
}

async function loadConfigFileInternal(
  file: string,
  root: string,
  options?: { fresh?: boolean; silent?: boolean; skipCapabilities?: boolean; sourceName?: string; expectedHash?: string; captureDigest?: boolean },
): Promise<{ config: AgenthaulConfig; configHash: string | null }> {
  const sourceName = options?.sourceName ?? file;
  let importTarget = file;
  let tempFile: string | undefined;
  let tempDir: string | undefined;
  let queryFallback = false;
  let configHash: string | null = null;

  const isReadOnlyFsError = (error: unknown): boolean => {
    const code = (error as { code?: unknown } | null)?.code;
    return code === "EACCES" || code === "EROFS" || code === "EPERM";
  };

  const stageVerifiedSnapshot = (digest: ConfigDigestSnapshot) => {
    configHash = digest.hash;
    // Always stage outside the repository root so neither ordinary loads nor long-lived workers
    // ever introduce untracked files into git status / checkout dirty state (even if TMPDIR
    // points inside the checkout).
    const stageParent = resolveSnapshotStageParent(digest.canonicalRoot);
    if (!stageParent) {
      throw new Error(
        `Unable to stage verified config snapshot for ${sourceName}: no writable temporary directory outside repository root.`,
      );
    }
    let tmpStage: string | undefined;
    try {
      tmpStage = mkdtempSync(join(stageParent, "agenthaul-cfg-"));
      tempDir = tmpStage;
      importTarget = writeStagedSnapshot(tmpStage, digest);
      return;
    } catch (error) {
      if (tmpStage) {
        rmSync(tmpStage, { recursive: true, force: true });
        tempDir = undefined;
      }
      if (!isReadOnlyFsError(error)) throw error;
      throw new Error(
        `Unable to stage verified config snapshot for ${sourceName}: temporary directory is not writable.`,
        { cause: error },
      );
    }
  };

  if (options?.expectedHash !== undefined) {
    const digest = computeConfigDigestWithBytes(root, file);
    if (digest.hash !== options.expectedHash) {
      throw new Error(`Config digest mismatch for ${sourceName}. Review changes and re-run \`agenthaul mcp trust\`.`);
    }
    stageVerifiedSnapshot(digest);
  } else if (options?.captureDigest) {
    let digest: ConfigDigestSnapshot | undefined;
    try {
      digest = computeConfigDigestWithBytes(root, file);
    } catch {
      digest = undefined;
    }
    if (digest) {
      stageVerifiedSnapshot(digest);
    } else if (options?.fresh) {
      const candidate = join(dirname(file), `.agenthaul-fresh-${randomUUID()}${extname(file) || ".mjs"}`);
      try {
        copyFileSync(file, candidate);
        importTarget = candidate;
        tempFile = candidate;
      } catch (error) {
        if (isReadOnlyFsError(error)) {
          queryFallback = true;
        } else {
          throw error;
        }
      }
    }
  } else if (options?.fresh) {
    const candidate = join(dirname(file), `.agenthaul-fresh-${randomUUID()}${extname(file) || ".mjs"}`);
    try {
      copyFileSync(file, candidate);
      importTarget = candidate;
      tempFile = candidate;
    } catch (error) {
      if (isReadOnlyFsError(error)) {
        queryFallback = true;
      } else {
        throw error;
      }
    }
  }

  let snapshotKept = false;
  try {
    const url = pathToFileURL(importTarget);
    if (queryFallback) {
      url.searchParams.set("t", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    }
    const mod = (await import(url.href)) as { default?: unknown };
    if (!mod.default) throw new Error(`${sourceName} has no default export (use \`export default defineConfig({...})\`).`);
    const resolved =
      typeof mod.default === "object" && mod.default !== null && "agenthaulSdk" in mod.default
        ? await (await import("./resolve-sdk.js")).resolveSdk(mod.default, root)
        : mod.default;
    const config = validateConfig(resolved, sourceName, {
      ...(options?.silent !== undefined ? { silent: options.silent } : {}),
      ...(options?.skipCapabilities !== undefined ? { skipCapabilities: options.skipCapabilities } : {}),
    });
    if (tempDir) {
      trackConfigSnapshot(config, tempDir);
      snapshotKept = true;
    }
    return { config, configHash };
  } finally {
    if (tempFile) {
      rmSync(tempFile, { force: true });
    }
    if (tempDir && !snapshotKept) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

/** Load and validate a specific config file relative to `root` (even outside a git checkout). */
export async function loadConfigFile(
  file: string,
  root: string,
  options?: { fresh?: boolean; silent?: boolean; skipCapabilities?: boolean; sourceName?: string; expectedHash?: string },
): Promise<AgenthaulConfig> {
  const { config } = await loadConfigFileInternal(file, root, options);
  return config;
}

/** Validate proposed config source text using a sibling temp file before modifying `targetFile`. */
export async function validateConfigSource(
  content: string,
  targetFile: string,
  root: string,
  options?: { silent?: boolean },
): Promise<AgenthaulConfig> {
  const dir = dirname(targetFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tempFile = join(dir, `.agenthaul-validate-${randomUUID()}${extname(targetFile) || ".mjs"}`);
  writeFileSync(tempFile, content);
  try {
    return await loadConfigFile(tempFile, root, {
      fresh: true,
      sourceName: targetFile,
      ...(options?.silent !== undefined ? { silent: options.silent } : {}),
    });
  } finally {
    rmSync(tempFile, { force: true });
  }
}

/** Load the config: --config path, otherwise use the conventional project locations. */
export async function loadConfig(
  explicit?: string,
  cwd: string = process.cwd(),
  options?: { fresh?: boolean; silent?: boolean; skipCapabilities?: boolean; expectedHash?: string },
): Promise<{ config: AgenthaulConfig; root: string; file: string; configHash: string | null }> {
  const root = repoRoot(cwd);
  const file = explicit ? resolve(cwd, explicit) : discoverConfig(root);
  if (!file || !existsSync(file)) {
    throw new Error(`No agenthaul config found. Create ${CONFIG_FILES[0]} at ${root}, or pass --config <file>.`);
  }
  const { config, configHash } = await loadConfigFileInternal(file, root, { ...options, captureDigest: true });
  return { config, root, file, configHash };
}
