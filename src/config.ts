import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { validateConfigCapabilities } from "./capabilities.js";
import { log } from "./core/log.js";
import { localEnv } from "./core/env.js";
import { gitWorktreeInfo, repoRoot } from "./core/proc.js";
import type { BatchRunner } from "./core/runner.js";
import type { Sink } from "./sinks/types.js";
import type { Phone } from "./phone/index.js";
import { phoneConfigSchema } from "./phone/config.js";
import type { Provider } from "./shared/sdk/provider.js";
import { toolDefinition, type CustomToolConfig as Tool } from "./shared/sdk/config.js";
import type { Ctx, IosConfig as IosOptions, ProjectConfig } from "./shared/sdk/config.js";

export type { CheckConfig, Ctx, PublishConfig, RunConfig } from "./shared/sdk/config.js";

export type { PhoneConfig } from "./phone/config.js";
export type IosConfig = IosOptions<BatchRunner>;
export type AgenthaulConfig = ProjectConfig<Provider, BatchRunner, Sink, Ctx, Phone>;

export type CustomToolConfig = Tool<Ctx>;
export const defineTool = toolDefinition<Ctx>();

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
): string {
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
  if (!relativeInsideRoot(canonicalRoot, canonicalTarget)) {
    throw new Error(`Relative import "${spec}" from "${fromRelPath}" resolves outside repository root.`);
  }
  return canonicalTarget;
}

function computeConfigDigestWithBytes(
  root: string,
  file: string,
): { canonicalFile: string; configPath: string; hash: string; files: string[]; entryBytes: Buffer } {
  const canonicalRoot = realpathSync(root);
  const canonicalEntry = realpathSync(file);
  const configPath = relativeInsideRoot(canonicalRoot, canonicalEntry);
  if (!configPath || !isFilePath(canonicalEntry)) {
    throw new Error(`Config file ${file} resolves outside repository root ${canonicalRoot}.`);
  }

  const visited = new Map<string, { path: string; sha256: string }>();
  const queued = new Set<string>([canonicalEntry]);
  const queue: string[] = [canonicalEntry];
  let entryBytes: Buffer | undefined;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    const currentRel = relativeInsideRoot(canonicalRoot, current);
    if (!currentRel) {
      throw new Error(`Config dependency ${current} resolves outside repository root ${canonicalRoot}.`);
    }
    const bytes = readFileSync(current);
    if (current === canonicalEntry) entryBytes = bytes;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    visited.set(current, { path: currentRel, sha256 });

    if (SCANNABLE_EXTENSIONS.has(extname(current).toLowerCase())) {
      const specs = extractRelativeSpecifiers(bytes.toString("utf8"));
      for (const spec of specs) {
        const target = resolveRelativeModule(canonicalRoot, current, currentRel, spec);
        if (!visited.has(target) && !queued.has(target)) {
          queued.add(target);
          queue.push(target);
        }
      }
    }
  }

  if (!entryBytes) {
    throw new Error(`Unable to read config file ${file}.`);
  }

  const entries = [...visited.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256")
    .update(JSON.stringify({ configPath, files: entries }))
    .digest("hex");
  return {
    canonicalFile: canonicalEntry,
    configPath,
    hash,
    files: entries.map((entry) => entry.path),
    entryBytes,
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

const SELF_URL = import.meta.url;
const SELF_FILE = fileURLToPath(SELF_URL);
const SELF_DIR = dirname(SELF_FILE);
const SELF_SDK_URL = new URL(
  extname(SELF_FILE) === ".ts" ? "./shared/sdk/index.ts" : "./shared/sdk/index.js",
  SELF_URL,
).href;
const fallbackRoots = new Map<string, string>();
let fallbackResolverInstalled = false;

type ResolveContext = {
  parentURL?: string;
  conditions?: string[];
  importAttributes?: Record<string, string>;
};
type ResolveResult = { url: string; shortCircuit?: boolean; format?: string | null };
type NextResolve = (specifier: string, context?: ResolveContext) => ResolveResult;
type NodeModuleWithHooks = typeof nodeModule & {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveContext, nextResolve: NextResolve) => ResolveResult;
  }) => void;
};
type BunGlobal = {
  build?: (options: {
    entrypoints: string[];
    target: "bun";
    format: "esm";
    plugins: Array<{
      name: string;
      setup: (build: {
        onResolve: (
          options: { filter: RegExp },
          callback: (args: { path: string; importer: string }) => { path: string; external?: boolean } | undefined,
        ) => void;
      }) => void;
    }>;
  }) => Promise<{ success: boolean; outputs: Array<{ text: () => Promise<string> }> }>;
  resolveSync?: (specifier: string, parent: string) => string;
};

function isBarePackageSpecifier(specifier: string): boolean {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes("\\")) return false;
  if (specifier.includes("..")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)) return false;
  if (nodeModule.isBuiltin(specifier)) return false;
  return true;
}

function isBundledFallbackPackage(specifier: string): boolean {
  return (
    specifier === "agenthaul" ||
    specifier.startsWith("agenthaul/") ||
    specifier === "zod" ||
    specifier.startsWith("zod/")
  );
}

function findTrackedFallbackRoot(importer: string | undefined): { canonicalRoot: string; mainRoot: string; filePath: string } | undefined {
  if (!importer) return undefined;
  let filePath = importer;
  if (filePath.startsWith("file:")) {
    try {
      filePath = fileURLToPath(filePath);
    } catch {
      return undefined;
    }
  }
  let matched: { canonicalRoot: string; mainRoot: string } | undefined;
  for (const [canonicalRoot, mainRoot] of fallbackRoots) {
    if (filePath === canonicalRoot || filePath.startsWith(canonicalRoot + sep)) {
      if (!matched || canonicalRoot.length > matched.canonicalRoot.length) {
        matched = { canonicalRoot, mainRoot };
      }
    }
  }
  return matched ? { ...matched, filePath } : undefined;
}

function isMissingModuleError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /Cannot find (package|module)/i.test(message);
}

function ensureWorktreeFallbackResolver(): void {
  if (fallbackResolverInstalled) return;
  fallbackResolverInstalled = true;

  // Under Bun, runtime Bun.plugin onResolve does not intercept missing bare specifiers
  // in static ESM imports of disk files; loadWithBunFallback handles that on import error.
  if ((globalThis as { Bun?: BunGlobal }).Bun?.build) return;

  const registerHooks = (nodeModule as NodeModuleWithHooks).registerHooks;
  if (typeof registerHooks !== "function") return;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!isBarePackageSpecifier(specifier)) return nextResolve(specifier, context);
      const tracked = findTrackedFallbackRoot(context.parentURL);
      if (!tracked) return nextResolve(specifier, context);
      try {
        return nextResolve(specifier, context);
      } catch (originalError) {
        if (!isMissingModuleError(originalError)) throw originalError;
        if (tracked.mainRoot !== tracked.canonicalRoot) {
          try {
            return nextResolve(specifier, {
              ...context,
              parentURL: pathToFileURL(join(tracked.mainRoot, "package.json")).href,
            });
          } catch (mainError) {
            if (!isMissingModuleError(mainError)) throw mainError;
          }
        }
        if (specifier === "@agenthaul/sdk") {
          return { url: SELF_SDK_URL, shortCircuit: true };
        }
        if (isBundledFallbackPackage(specifier)) {
          try {
            return nextResolve(specifier, { ...context, parentURL: SELF_URL });
          } catch {
            // Rethrow the original missing-module error from the worktree.
          }
        }
        throw originalError;
      }
    },
  });
}

async function loadWithBunFallback(
  importTarget: string,
  canonicalRoot: string,
  mainRoot: string,
  originalError: unknown,
): Promise<{ default?: unknown }> {
  const bun = (globalThis as { Bun?: BunGlobal }).Bun;
  if (!bun?.build || !bun.resolveSync) throw originalError;
  const resolveSync = bun.resolveSync;
  const built = await bun.build({
    entrypoints: [importTarget],
    target: "bun",
    format: "esm",
    plugins: [
      {
        name: "agenthaul-worktree-fallback",
        setup(build) {
          build.onResolve({ filter: /^[^./\\]/ }, (args) => {
            if (!isBarePackageSpecifier(args.path)) return undefined;
            const importerDir = dirname(args.importer.startsWith("file:") ? fileURLToPath(args.importer) : args.importer);
            try {
              return { path: resolveSync(args.path, importerDir), external: true };
            } catch {
              // Fall through to the main worktree and bundled agenthaul packages.
            }
            if (mainRoot !== canonicalRoot) {
              try {
                return { path: resolveSync(args.path, mainRoot), external: true };
              } catch {
                // Continue to bundled fallbacks.
              }
            }
            if (args.path === "@agenthaul/sdk") {
              return { path: fileURLToPath(SELF_SDK_URL), external: true };
            }
            if (isBundledFallbackPackage(args.path)) {
              try {
                return { path: resolveSync(args.path, SELF_DIR), external: true };
              } catch {
                return undefined;
              }
            }
            return undefined;
          });
        },
      },
    ],
  });
  const output = built.outputs[0];
  if (!built.success || !output) throw originalError;
  const code = await output.text();
  const tempOut = join(dirname(importTarget), `.agenthaul-fallback-${randomUUID()}.mjs`);
  let written = false;
  let targetHref: string;
  try {
    writeFileSync(tempOut, code, { mode: 0o600, flag: "wx" });
    written = true;
    targetHref = pathToFileURL(tempOut).href;
  } catch (error) {
    const codeName = (error as { code?: unknown } | null)?.code;
    if (codeName === "EACCES" || codeName === "EROFS") {
      targetHref = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
    } else {
      throw error;
    }
  }
  try {
    return (await import(targetHref)) as { default?: unknown };
  } finally {
    if (written) rmSync(tempOut, { force: true });
  }
}

/** Load and validate a specific config file relative to `root` (even outside a git checkout). */
export async function loadConfigFile(
  file: string,
  root: string,
  options?: { fresh?: boolean; silent?: boolean; skipCapabilities?: boolean; sourceName?: string; expectedHash?: string },
): Promise<AgenthaulConfig> {
  const sourceName = options?.sourceName ?? file;
  let importTarget = file;
  let tempFile: string | undefined;
  let queryFallback = false;

  if (options?.expectedHash !== undefined) {
    const digest = computeConfigDigestWithBytes(root, file);
    if (digest.hash !== options.expectedHash) {
      throw new Error(`Config digest mismatch for ${sourceName}. Review changes and re-run \`agenthaul mcp trust\`.`);
    }
    const candidate = join(dirname(digest.canonicalFile), `.agenthaul-verified-${randomUUID()}${extname(digest.canonicalFile) || ".mjs"}`);
    try {
      writeFileSync(candidate, digest.entryBytes, { mode: 0o600, flag: "wx" });
      importTarget = candidate;
      tempFile = candidate;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "EACCES" || code === "EROFS") {
        importTarget = digest.canonicalFile;
        queryFallback = Boolean(options?.fresh);
      } else {
        throw error;
      }
    }
  } else if (options?.fresh) {
    const candidate = join(dirname(file), `.agenthaul-fresh-${randomUUID()}${extname(file) || ".mjs"}`);
    try {
      copyFileSync(file, candidate);
      importTarget = candidate;
      tempFile = candidate;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "EACCES" || code === "EROFS") {
        queryFallback = true;
      } else {
        throw error;
      }
    }
  }

  let canonicalRoot = root;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    // Keep provided root path.
  }
  const mainRoot = gitWorktreeInfo(canonicalRoot).main;
  fallbackRoots.set(canonicalRoot, mainRoot);
  ensureWorktreeFallbackResolver();

  try {
    const url = pathToFileURL(importTarget);
    if (queryFallback) {
      url.searchParams.set("t", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    }
    let mod: { default?: unknown };
    try {
      mod = (await import(url.href)) as { default?: unknown };
    } catch (error) {
      const bun = (globalThis as { Bun?: BunGlobal }).Bun;
      if (isMissingModuleError(error) && bun?.build && bun.resolveSync) {
        mod = await loadWithBunFallback(importTarget, canonicalRoot, mainRoot, error);
      } else {
        throw error;
      }
    }
    if (!mod.default) throw new Error(`${sourceName} has no default export (use \`export default defineConfig({...})\`).`);
    const resolved =
      typeof mod.default === "object" && mod.default !== null && "agenthaulSdk" in mod.default
        ? await (await import("./resolve-sdk.js")).resolveSdk(mod.default, root)
        : mod.default;
    return validateConfig(resolved, sourceName, {
      ...(options?.silent !== undefined ? { silent: options.silent } : {}),
      ...(options?.skipCapabilities !== undefined ? { skipCapabilities: options.skipCapabilities } : {}),
    });
  } finally {
    if (tempFile) {
      rmSync(tempFile, { force: true });
    }
  }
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
  options?: { fresh?: boolean; expectedHash?: string },
): Promise<{ config: AgenthaulConfig; root: string; file: string }> {
  const root = repoRoot(cwd);
  const file = explicit ? resolve(cwd, explicit) : discoverConfig(root);
  if (!file || !existsSync(file)) {
    throw new Error(`No agenthaul config found. Create ${CONFIG_FILES[0]} at ${root}, or pass --config <file>.`);
  }
  return { config: await loadConfigFile(file, root, options), root, file };
}
