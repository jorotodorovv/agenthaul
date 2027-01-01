import { readFileSync } from "node:fs";
import { observer } from "../core/telemetry.js";
/** Progress goes to stderr so stdout stays machine-readable (`vm=$(agenthaul phone up)`). */
export const log = (message: string) => {
  const run = observer.getStore();
  if (run?.line) { run.line("stderr", message); return true; }
  return process.stderr.write(`${message}\n`);
};

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function seconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}

/** Format string matrix rows as a two-space-padded terminal table. */
export function formatTable(rows: readonly (readonly string[])[]): string {
  if (!rows.length) return "";
  const widths = (rows[0] ?? []).map((_, col) => Math.max(...rows.map((r) => (r[col] ?? "").length)));
  return rows.map((r) => r.map((cell, col) => (col === widths.length - 1 ? cell : cell.padEnd(widths[col] ?? 0))).join("  ")).join("\n");
}

let cachedVersion: string | undefined;

/** Read agenthaul's package.json version without loading Zod. */
export function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const version = parsed && typeof parsed === "object" && "version" in parsed ? parsed.version : undefined;
    if (typeof version === "string" && version.length > 0) return (cachedVersion = version);
  } catch {
    // Fallback below when package.json cannot be read.
  }
  return "0.0.0";
}
