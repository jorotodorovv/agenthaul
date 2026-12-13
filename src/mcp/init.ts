import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface McpServerEntry {
  command: string;
  args: string[];
}

export interface McpInitOptions {
  /** Target `.mcp.json` file path, or `"-"` to print the JSON snippet without writing a file. Default `".mcp.json"`. */
  path?: string;
  /** Command used to launch `agenthaul mcp` (e.g. `"bunx agenthaul mcp"`, `"npx agenthaul mcp"`, `"agenthaul"`). */
  command?: string;
  /** Optional `--config <file>` flag to include in the generated `args`. */
  config?: string;
  /** Overwrite an existing `mcpServers.agenthaul` entry (or non-JSON target file). Default false. */
  force?: boolean;
  /** Working directory for resolving relative `--path`. Default `process.cwd()`. */
  cwd?: string;
}

export interface McpInitResult {
  /** Absolute path written or checked (undefined when `path === "-"`). */
  path?: string;
  written: boolean;
  skipped: boolean;
  entry: McpServerEntry;
  /** Pretty-printed JSON snippet representing `{ mcpServers: { agenthaul: entry } }`. */
  snippet: string;
}

/** Build the `{ command, args }` entry for an MCP client config. */
export function buildMcpEntry(command?: string, config?: string): McpServerEntry {
  const trimmed = command?.trim();
  let cmd: string;
  let args: string[];
  if (!trimmed) {
    cmd = "bunx";
    args = ["agenthaul", "mcp"];
  } else {
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    cmd = tokens[0] ?? "bunx";
    if (tokens.length > 1) {
      args = tokens.slice(1);
    } else if (cmd === "bunx" || cmd === "npx") {
      args = ["agenthaul", "mcp"];
    } else {
      args = ["mcp"];
    }
  }
  if (config && !args.includes("--config")) {
    args = [...args, "--config", config];
  }
  return { command: cmd, args };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Write or merge an `agenthaul` MCP server entry into `.mcp.json` (or return the snippet when `path === "-"`).
 * Works even before `agenthaul.config.ts` exists.
 */
export function initMcpConfig(options: McpInitOptions = {}): McpInitResult {
  const entry = buildMcpEntry(options.command, options.config);
  const snippet = `${JSON.stringify({ mcpServers: { agenthaul: entry } }, null, 2)}\n`;

  if (options.path === "-") {
    return { written: false, skipped: false, entry, snippet };
  }

  const target = resolve(options.cwd ?? process.cwd(), options.path ?? ".mcp.json");
  const force = options.force === true;

  if (existsSync(target)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(target, "utf8"));
    } catch {
      if (!force) {
        return { path: target, written: false, skipped: true, entry, snippet };
      }
      writeFileSync(target, snippet);
      return { path: target, written: true, skipped: false, entry, snippet };
    }

    if (!isRecord(parsed)) {
      if (!force) {
        return { path: target, written: false, skipped: true, entry, snippet };
      }
      writeFileSync(target, snippet);
      return { path: target, written: true, skipped: false, entry, snippet };
    }

    const existingServers = isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
    if (existingServers && "agenthaul" in existingServers && !force) {
      return { path: target, written: false, skipped: true, entry, snippet };
    }

    const merged = {
      ...parsed,
      mcpServers: {
        ...(existingServers ?? {}),
        agenthaul: entry,
      },
    };
    writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`);
    return { path: target, written: true, skipped: false, entry, snippet };
  }

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, snippet);
  return { path: target, written: true, skipped: false, entry, snippet };
}
