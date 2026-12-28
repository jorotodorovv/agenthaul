import type {
  ConfigFormat,
  ConfigImportMode,
  ConfigSection,
  InitPresetId,
  InitProviderId,
  RepoDefaults,
} from "./catalog.js";

export interface SshHostSelection {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

export interface InitSelection {
  provider: InitProviderId;
  preset: InitPresetId;
  section: ConfigSection;
  extraSections?: readonly ConfigSection[];
  importMode: ConfigImportMode;
  format: ConfigFormat;
  supportsTs: boolean;
  defaults: RepoDefaults;
  machine?: string;
  template?: string;
  repo?: string;
  machineType?: string;
  image?: string;
  gpu?: string;
  ssh?: SshHostSelection;
  snapshot?: string;
  setup?: string;
  steps?: Record<string, string>;
  /** True only when GITHUB_TOKEN was stored in .env.local so SDK/agenthaul configs reference fromEnv("GITHUB_TOKEN"). */
  includeGithubTokenEnv?: boolean;
}

export interface GeneratedConfig {
  filename: string;
  content: string;
  importMode: ConfigImportMode;
  section: ConfigSection;
  extraSections: ConfigSection[];
}

function resolveConfigFilename(
  importMode: ConfigImportMode,
  format: ConfigFormat,
  supportsTs: boolean,
): string {
  if (format === "ts") return "agenthaul.config.ts";
  if (format === "mjs") return "agenthaul.config.mjs";
  return importMode === "standalone" || !supportsTs ? "agenthaul.config.mjs" : "agenthaul.config.ts";
}

function fmtScalar(value: unknown): string {
  return JSON.stringify(value);
}

function fmtObjectProps(props: readonly [string, string][]): string {
  if (props.length === 0) return "{}";
  return `{ ${props.map(([k, v]) => `${k}: ${v}`).join(", ")} }`;
}

function formatFactoryCall(
  importMode: ConfigImportMode,
  kind: string,
  fnName: string,
  props: readonly [string, string][],
): string {
  if (importMode === "standalone") {
    if (props.length === 0) return `{ kind: ${fmtScalar(kind)}, options: {} }`;
    return `{ kind: ${fmtScalar(kind)}, options: ${fmtObjectProps(props)} }`;
  }
  return props.length === 0 ? `${fnName}()` : `${fnName}(${fmtObjectProps(props)})`;
}

interface ProviderExprResult {
  expr: string;
  importFrom?: { pkg: string; specifiers: string[] };
  usesFromEnv: boolean;
}

function buildProviderExpr(selection: InitSelection): ProviderExprResult {
  const { importMode, provider, preset } = selection;
  const props: [string, string][] = [];
  let usesFromEnv = false;

  const addEnv = (key: string, envName: string) => {
    if (importMode !== "standalone") {
      props.push([key, `fromEnv(${fmtScalar(envName)})`]);
      usesFromEnv = true;
    }
  };

  switch (provider) {
    case "instabox": {
      addEnv("apiKey", "INSTABOX_API_KEY");
      const template = selection.template ?? (preset === "t3os" ? "t3os" : undefined);
      if (template) props.push(["template", fmtScalar(template)]);
      return {
        expr: formatFactoryCall(importMode, "instabox", "instabox", props),
        importFrom: { pkg: "agenthaul/instabox", specifiers: ["instabox"] },
        usesFromEnv,
      };
    }
    case "freestyle": {
      addEnv("apiKey", "FREESTYLE_API_KEY");
      if (selection.snapshot && preset !== "phone") {
        props.push(["snapshot", fmtScalar(selection.snapshot)]);
      }
      return {
        expr: formatFactoryCall(importMode, "freestyle", "freestyle", props),
        importFrom: { pkg: "agenthaul/freestyle", specifiers: ["freestyle"] },
        usesFromEnv,
      };
    }
    case "codespaces": {
      if (selection.repo ?? selection.defaults.gitRepo) {
        props.push(["repo", fmtScalar(selection.repo ?? selection.defaults.gitRepo)]);
      }
      props.push(["machine", fmtScalar(selection.machineType ?? "basicLinux32gb")]);
      props.push(["idleTimeoutMinutes", "15"]);
      props.push(["retentionPeriodHours", "0"]);
      return {
        expr: formatFactoryCall(importMode, "codespaces", "codespaces", props),
        importFrom: { pkg: "agenthaul/codespaces", specifiers: ["codespaces"] },
        usesFromEnv,
      };
    }
    case "modal": {
      addEnv("tokenId", "MODAL_TOKEN_ID");
      addEnv("tokenSecret", "MODAL_TOKEN_SECRET");
      props.push(["image", fmtScalar(selection.image ?? selection.defaults.defaultModalImage)]);
      const gpu = selection.gpu ?? (preset === "gpu" ? "T4" : undefined);
      if (gpu) props.push(["gpu", fmtScalar(gpu)]);
      props.push(["idleTimeoutMinutes", "5"]);
      props.push(["volumes", '{ "/cache": "agenthaul-cache" }']);
      return {
        expr: formatFactoryCall(importMode, "modal", "modal", props),
        importFrom: { pkg: "agenthaul/modal", specifiers: ["modal"] },
        usesFromEnv,
      };
    }
    case "ssh": {
      const host = selection.ssh;
      if (!host) throw new Error("SSH provider requires a host configuration.");
      const hostProps: [string, string][] = [["host", fmtScalar(host.host)]];
      if (host.user) hostProps.push(["user", fmtScalar(host.user)]);
      if (host.port !== undefined) hostProps.push(["port", String(host.port)]);
      if (host.identityFile) hostProps.push(["identityFile", fmtScalar(host.identityFile)]);
      props.push(["hosts", `[${fmtObjectProps(hostProps)}]`]);
      return {
        expr: formatFactoryCall(importMode, "ssh", "ssh", props),
        importFrom: { pkg: "agenthaul/ssh", specifiers: ["ssh"] },
        usesFromEnv,
      };
    }
    case "github-actions": {
      if (selection.repo) props.push(["repo", fmtScalar(selection.repo)]);
      if (selection.includeGithubTokenEnv) addEnv("token", "GITHUB_TOKEN");
      const machine = selection.machineType ?? (preset === "ios" ? "macos-latest" : "ubuntu-latest");
      props.push(["machine", fmtScalar(machine)]);
      return {
        expr: formatFactoryCall(importMode, "github-actions", "githubActions", props),
        importFrom: { pkg: "agenthaul/github-actions", specifiers: ["githubActions"] },
        usesFromEnv,
      };
    }
    case "codemagic": {
      addEnv("appId", "CODEMAGIC_APP_ID");
      addEnv("apiToken", "CODEMAGIC_API_TOKEN");
      const instanceType = selection.machineType ?? (preset === "checks" ? "linux_x2" : "mac_mini_m2");
      props.push(["instanceType", fmtScalar(instanceType)]);
      return {
        expr: formatFactoryCall(importMode, "codemagic", "codemagic", props),
        importFrom: { pkg: "agenthaul/codemagic", specifiers: ["codemagic"] },
        usesFromEnv,
      };
    }
  }
}

function buildMachineLines(selection: InitSelection, section: ConfigSection, providerExpr: string): string[] {
  const persistentName =
    selection.machine ??
    (selection.provider === "ssh" && selection.preset !== "phone" && selection.ssh
      ? selection.ssh.user
        ? `${selection.ssh.user}@${selection.ssh.host}`
        : selection.ssh.host
      : undefined);

  if (section === "phone") {
    return [
      `      provider: ${providerExpr},`,
      "      lifetimeMinutes: 60,",
    ];
  }

  if (section === "workspace") {
    return [
      `      provider: ${providerExpr},`,
      `      persistent: { name: ${fmtScalar(persistentName ?? "dev-box")} },`,
    ];
  }

  if (persistentName) {
    return [
      `      provider: ${providerExpr},`,
      `      persistent: { name: ${fmtScalar(persistentName)} },`,
    ];
  }

  const lines = [`      provider: ${providerExpr},`];
  if (selection.provider === "instabox" && selection.template) {
    lines.push(`      from: ${fmtScalar(selection.template)},`);
  }
  lines.push("      lifetimeMinutes: 30,");
  return lines;
}

function buildSectionProperty(selection: InitSelection, section: ConfigSection, providerExpr: string): string {
  const setup = selection.setup ?? selection.defaults.setup;
  const steps = selection.steps ?? selection.defaults.steps;

  if (section === "workspace") {
    return [
      "  workspace: {",
      "    machine: {",
      ...buildMachineLines(selection, "workspace", providerExpr),
      "    },",
      "  },",
    ].join("\n");
  }

  if (section === "run") {
    return [
      "  run: {",
      "    machine: {",
      ...buildMachineLines(selection, "run", providerExpr),
      "    },",
      "    timeoutMinutes: 30,",
      "  },",
    ].join("\n");
  }

  if (section === "phone") {
    const lines = [
      "  phone: {",
      "    machine: {",
      ...buildMachineLines(selection, "phone", providerExpr),
      "    },",
    ];
    if (selection.provider === "freestyle") {
      lines.push(
        "    image: {",
        `      snapshot: ${fmtScalar(selection.snapshot ?? "agenthaul-android")},`,
        '      label: () => "android-v1",',
        "    },",
      );
    }
    lines.push("  },");
    return lines.join("\n");
  }

  if (section === "ios") {
    const lines = [
      "  ios: {",
      `    runner: ${providerExpr},`,
    ];
    if (selection.preset === "ios") {
      lines.push('    device: "iPhone 16",');
    }
    if (setup) {
      lines.push(`    setup: ${fmtScalar(setup)},`);
    }
    const stepEntries = Object.entries(steps);
    if (stepEntries.length > 0) {
      lines.push("    checks: {");
      for (const [k, v] of stepEntries) {
        lines.push(`      ${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : fmtScalar(k)}: ${fmtScalar(v)},`);
      }
      lines.push("    },");
    }
    lines.push("  },");
    return lines.join("\n");
  }

  // Default: check
  const lines = [
    "  check: {",
    "    machine: {",
    ...buildMachineLines(selection, "check", providerExpr),
    "    },",
  ];
  if (setup) {
    lines.push(`    setup: ${fmtScalar(setup)},`);
  }
  lines.push("    steps: {");
  for (const [k, v] of Object.entries(steps)) {
    lines.push(`      ${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : fmtScalar(k)}: ${fmtScalar(v)},`);
  }
  lines.push("    },");
  if (selection.provider === "modal" && selection.defaults.isBun) {
    lines.push('    env: { BUN_INSTALL_CACHE_DIR: "/cache/bun" },');
  }
  lines.push("  },");
  return lines.join("\n");
}

function buildImportLines(
  importMode: ConfigImportMode,
  providerImport: ProviderExprResult["importFrom"],
  usesFromEnv: boolean,
): string[] {
  if (importMode === "standalone") return [];
  if (importMode === "sdk") {
    const specifiers = ["defineConfig"];
    if (usesFromEnv) specifiers.push("fromEnv");
    if (providerImport) specifiers.push(...providerImport.specifiers);
    return [`import { ${specifiers.join(", ")} } from "@agenthaul/sdk";`];
  }
  const lines: string[] = [];
  if (providerImport) {
    lines.push(`import { ${providerImport.specifiers.join(", ")} } from ${fmtScalar(providerImport.pkg)};`);
  }
  const coreSpecifiers = usesFromEnv ? ["defineConfig", "fromEnv"] : ["defineConfig"];
  lines.push(`import { ${coreSpecifiers.join(", ")} } from "agenthaul";`);
  return lines;
}

/** Generate a complete `agenthaul.config.{mjs,ts}` file without embedding any secret values. */
export function generateConfigSource(selection: InitSelection): GeneratedConfig {
  const filename = resolveConfigFilename(selection.importMode, selection.format, selection.supportsTs);
  const extraSections = [...(selection.extraSections ?? [])];
  const allSections: ConfigSection[] = [selection.section, ...extraSections];
  const providerResult = buildProviderExpr(selection);
  const sectionsBody = allSections
    .map((sec) => buildSectionProperty(selection, sec, providerResult.expr))
    .join("\n");

  let content: string;
  if (selection.importMode === "standalone") {
    content = [
      "// Generated by `agenthaul init`. Credentials are loaded from env or .env.local automatically.",
      "export default {",
      "  agenthaulSdk: 1,",
      "  config: {",
      sectionsBody.replace(/^/gm, "  "),
      "  },",
      "};",
      "",
    ].join("\n");
  } else {
    const imports = buildImportLines(selection.importMode, providerResult.importFrom, providerResult.usesFromEnv);
    content = [
      ...imports,
      "",
      "export default defineConfig({",
      sectionsBody,
      "});",
      "",
    ].join("\n");
  }

  return {
    filename,
    content,
    importMode: selection.importMode,
    section: selection.section,
    extraSections,
  };
}

/** Detect which import convention an existing config file uses. */
export function detectExistingImportMode(source: string): ConfigImportMode {
  if (/from\s+["']@agenthaul\/sdk["']/.test(source)) return "sdk";
  if (/from\s+["']agenthaul["']/.test(source) || /from\s+["']agenthaul\//.test(source)) return "agenthaul";
  return "standalone";
}

function skipStringOrComment(source: string, index: number): number {
  const ch = source[index];
  const next = source[index + 1];

  if (ch === "/" && next === "/") {
    const nl = source.indexOf("\n", index + 2);
    return nl < 0 ? source.length : nl + 1;
  }
  if (ch === "/" && next === "*") {
    const end = source.indexOf("*/", index + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (ch === "'" || ch === '"') {
    let i = index + 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === ch) return i + 1;
      i++;
    }
    return source.length;
  }
  if (ch === "`") {
    let i = index + 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === "$" && source[i + 1] === "{") {
        i += 2;
        let depth = 1;
        while (i < source.length && depth > 0) {
          const skipped = skipStringOrComment(source, i);
          if (skipped > i) {
            i = skipped;
            continue;
          }
          if (source[i] === "{") depth++;
          else if (source[i] === "}") depth--;
          i++;
        }
        continue;
      }
      if (source[i] === "`") return i + 1;
      i++;
    }
    return source.length;
  }
  return index;
}

function findMatchingBrace(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; ) {
    const skipped = skipStringOrComment(source, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function skipWsAndComments(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    if (/\s/.test(source[i] ?? "")) {
      i++;
      continue;
    }
    const ch = source[i];
    const next = source[i + 1];
    if ((ch === "/" && next === "/") || (ch === "/" && next === "*")) {
      i = skipStringOrComment(source, i);
      continue;
    }
    break;
  }
  return i;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function findKeyword(source: string, pattern: RegExp, startIndex = 0): { start: number; end: number } | undefined {
  for (let i = startIndex; i < source.length; ) {
    const skipped = skipStringOrComment(source, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    if (i > 0 && isIdentChar(source[i - 1])) {
      i++;
      continue;
    }
    pattern.lastIndex = i;
    const match = pattern.exec(source);
    if (match && match.index === i) {
      return { start: match.index, end: match.index + match[0].length };
    }
    i++;
  }
  return undefined;
}

function matchPropertyKey(
  source: string,
  index: number,
  propName: string,
): number | undefined {
  const ch = source[index];
  if (ch === '"' || ch === "'") {
    const end = skipStringOrComment(source, index);
    if (end <= index + 2) return undefined;
    const inner = source.slice(index + 1, end - 1);
    if (inner !== propName) return undefined;
    const afterKey = skipWsAndComments(source, end);
    return source[afterKey] === ":" ? afterKey + 1 : undefined;
  }
  if (!isIdentChar(source[index - 1])) {
    const slice = source.slice(index);
    const match = new RegExp(`^${propName}(?![A-Za-z0-9_$])`).exec(slice);
    if (match) {
      const afterKey = skipWsAndComments(source, index + match[0].length);
      return source[afterKey] === ":" ? afterKey + 1 : undefined;
    }
  }
  return undefined;
}

function hasTopLevelProperty(
  source: string,
  openIndex: number,
  closeIndex: number,
  propName: string,
): boolean {
  let depth = 0;
  for (let i = openIndex + 1; i < closeIndex; ) {
    if (depth === 0 && matchPropertyKey(source, i, propName) !== undefined) {
      return true;
    }
    const skipped = skipStringOrComment(source, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return false;
}

function findTopLevelPropertyObject(
  source: string,
  openIndex: number,
  closeIndex: number,
  propName: string,
): { open: number; close: number } | undefined {
  let depth = 0;
  for (let i = openIndex + 1; i < closeIndex; ) {
    if (depth === 0) {
      const afterColon = matchPropertyKey(source, i, propName);
      if (afterColon !== undefined) {
        const valueStart = skipWsAndComments(source, afterColon);
        if (source[valueStart] === "{") {
          const propClose = findMatchingBrace(source, valueStart);
          if (propClose >= 0 && propClose < closeIndex) {
            return { open: valueStart, close: propClose };
          }
        }
        return undefined;
      }
    }
    const skipped = skipStringOrComment(source, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return undefined;
}

/** Locate the `{ ... }` span of the exported config object inside an existing config file. */
function findConfigObjectSpan(source: string): { open: number; close: number } | undefined {
  const ed = findKeyword(source, /export\s+default\b/y);
  if (!ed) return undefined;

  const afterExport = skipWsAndComments(source, ed.end);
  const dcPattern = /defineConfig\s*\(/y;
  dcPattern.lastIndex = afterExport;
  const dcMatch = dcPattern.exec(source);
  if (dcMatch && dcMatch.index === afterExport) {
    const open = skipWsAndComments(source, dcMatch.index + dcMatch[0].length);
    if (source[open] === "{") {
      const close = findMatchingBrace(source, open);
      if (close >= 0) return { open, close };
    }
    return undefined;
  }

  if (source[afterExport] === "{") {
    const close = findMatchingBrace(source, afterExport);
    if (close < 0) return undefined;
    if (hasTopLevelProperty(source, afterExport, close, "agenthaulSdk")) {
      // Never fall back to the outer SDK wrapper object.
      return findTopLevelPropertyObject(source, afterExport, close, "config");
    }
    return { open: afterExport, close };
  }

  return undefined;
}

function lastSignificantIndex(source: string, openIndex: number, closeIndex: number): number | undefined {
  let last: number | undefined;
  for (let i = openIndex + 1; i < closeIndex; ) {
    const ch = source[i];
    if (ch !== undefined && /\s/.test(ch)) {
      i++;
      continue;
    }
    const next = source[i + 1];
    if ((ch === "/" && next === "/") || (ch === "/" && next === "*")) {
      i = skipStringOrComment(source, i);
      continue;
    }
    const skipped = skipStringOrComment(source, i);
    if (skipped > i) {
      last = skipped - 1;
      i = skipped;
      continue;
    }
    last = i;
    i++;
  }
  return last;
}

function mergeNamedImport(source: string, pkg: string, needed: readonly string[]): { content: string; changed: boolean } {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*(["'])${escaped}\\2\\s*;?`);
  const match = re.exec(source);
  if (!match) return { content: source, changed: false };

  const existing = (match[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const existingLocalBindings = new Set<string>();
  for (const spec of existing) {
    if (/^type\s+/.test(spec)) continue;
    const parts = spec.split(/\s+as\s+/);
    const local = (parts[1] ?? parts[0] ?? "").trim();
    if (local) existingLocalBindings.add(local);
  }
  const missing = needed.filter((name) => !existingLocalBindings.has(name));
  if (missing.length === 0) return { content: source, changed: true };

  const updated = `import { ${[...existing, ...missing].join(", ")} } from ${match[2]}${pkg}${match[2]};`;
  return {
    content: source.slice(0, match.index) + updated + source.slice(match.index + match[0].length),
    changed: true,
  };
}

function insertImportLine(source: string, line: string): string {
  const importMatches = [...source.matchAll(/^import\b[^;\n]*;?\s*$/gm)];
  const lastImport = importMatches.at(-1);
  if (lastImport && lastImport.index !== undefined) {
    const end = lastImport.index + lastImport[0].length;
    return `${source.slice(0, end)}\n${line}${source.slice(end)}`;
  }
  return `${line}\n${source}`;
}

/**
 * Safely extend an existing `agenthaul.config.{ts,mjs}` source with one or more new sections,
 * updating imports and trailing commas automatically. Throws with a ready-to-paste snippet if the
 * file structure cannot be edited safely.
 */
export function extendConfigSource(
  existingSource: string,
  selection: InitSelection,
): { content: string; section: ConfigSection; extraSections: ConfigSection[] } {
  const importMode = detectExistingImportMode(existingSource);
  const effectiveSelection: InitSelection = { ...selection, importMode };
  const extraSections = [...(selection.extraSections ?? [])];
  const allSections: ConfigSection[] = [selection.section, ...extraSections];
  const providerResult = buildProviderExpr(effectiveSelection);
  const blocks = allSections
    .map((sec) => buildSectionProperty(effectiveSelection, sec, providerResult.expr))
    .join("\n");

  const span = findConfigObjectSpan(existingSource);
  if (!span) {
    throw new Error(
      `Could not safely locate the config object in the existing config file. Add this block manually:\n\n${blocks}\n`,
    );
  }

  // Insert section properties first (higher indices stay valid before modifying imports above).
  const lineStart = existingSource.lastIndexOf("\n", span.close - 1) + 1;
  const closeIndent = /^[ \t]*/.exec(existingSource.slice(lineStart, span.close))?.[0] ?? "";
  const propIndent = `${closeIndent}  `;
  const indentedBlocks = blocks
    .split("\n")
    .map((line) => (line.length === 0 ? line : `${propIndent}${line.slice(2)}`))
    .join("\n");

  const lastSig = lastSignificantIndex(existingSource, span.open, span.close);
  const needsComma = lastSig !== undefined && existingSource[lastSig] !== ",";
  const beforeClose = existingSource.slice(span.open, span.close);
  const hasTrailingNewline = /\n[ \t]*$/.test(beforeClose);

  let updated: string;
  if (lastSig === undefined) {
    // Empty object `{}`
    updated =
      existingSource.slice(0, span.open + 1) +
      `\n${indentedBlocks}\n${closeIndent}` +
      existingSource.slice(span.close);
  } else {
    const commaInsertAt = lastSig + 1;
    const withComma = needsComma
      ? existingSource.slice(0, commaInsertAt) + "," + existingSource.slice(commaInsertAt, span.close)
      : existingSource.slice(0, span.close);
    const insertion = hasTrailingNewline ? `${indentedBlocks}\n${closeIndent}` : `\n${indentedBlocks}\n${closeIndent}`;
    const trimmedTarget = hasTrailingNewline ? withComma.replace(/[ \t]*$/, "") : withComma;
    updated = trimmedTarget + insertion + existingSource.slice(span.close);
  }

  // Merge or insert imports for sdk / agenthaul modes.
  if (importMode === "sdk") {
    const needed: string[] = [];
    if (providerResult.usesFromEnv) needed.push("fromEnv");
    if (providerResult.importFrom) needed.push(...providerResult.importFrom.specifiers);
    if (needed.length > 0) {
      const merged = mergeNamedImport(updated, "@agenthaul/sdk", needed);
      updated = merged.changed
        ? merged.content
        : insertImportLine(updated, `import { ${needed.join(", ")} } from "@agenthaul/sdk";`);
    }
  } else if (importMode === "agenthaul") {
    if (providerResult.usesFromEnv) {
      const merged = mergeNamedImport(updated, "agenthaul", ["fromEnv"]);
      updated = merged.changed
        ? merged.content
        : insertImportLine(updated, 'import { fromEnv } from "agenthaul";');
    }
    if (providerResult.importFrom) {
      const { pkg, specifiers } = providerResult.importFrom;
      const merged = mergeNamedImport(updated, pkg, specifiers);
      updated = merged.changed
        ? merged.content
        : insertImportLine(updated, `import { ${specifiers.join(", ")} } from ${fmtScalar(pkg)};`);
    }
  }

  return { content: updated, section: selection.section, extraSections };
}
