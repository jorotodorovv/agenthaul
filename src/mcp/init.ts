import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { tryParseJson } from "../core/json.js";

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
  const [cmd = "bunx", ...args] = (command?.trim() || "bunx").split(/\s+/);
  if (!args.length) {
    if (cmd === "bunx" || cmd === "npx") args.push("agenthaul");
    args.push("mcp");
  }
  if (config && !args.includes("--config")) args.push("--config", config);
  return { command: cmd, args };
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
  const record = z.record(z.string(), z.unknown());
  const current = existsSync(target) ? tryParseJson(readFileSync(target, "utf8"), record) : {};
  const servers = record.safeParse(current?.mcpServers).data ?? {};
  if (!options.force && (!current || "agenthaul" in servers)) {
    return { path: target, written: false, skipped: true, entry, snippet };
  }

  const merged = { ...current, mcpServers: { ...servers, agenthaul: entry } };
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(merged, null, 2) + "\n");
  return { path: target, written: true, skipped: false, entry, snippet };
}
