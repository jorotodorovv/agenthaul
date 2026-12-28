import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { runLocal } from "../core/proc.js";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const STATIC_ASSIGN_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Format a dotenv value safely so it round-trips through `parseEnvFile` without evaluation. */
function formatEnvValue(value: string): string {
  if (value === "" || /[\s#"'\r\n=\\]/.test(value)) {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r");
    return `"${escaped}"`;
  }
  return value;
}

/**
 * Write or update keys in `<root>/<envFileRel>` with `0o600` permissions, preserving unrelated lines.
 * Removes earlier duplicate assignments for updated keys so the written value is authoritative.
 * Never logs or returns secret values.
 */
export function writeEnvVars(
  root: string,
  vars: Record<string, string>,
  envFileRel = ".env.local",
): { path: string; keysWritten: string[] } {
  const entries = Object.entries(vars);
  const filePath = resolve(root, envFileRel);
  if (entries.length === 0) return { path: filePath, keysWritten: [] };

  for (const [key] of entries) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name "${key}".`);
    }
  }

  const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const lines = existing.length === 0 ? [] : existing.split(/\r?\n/);
  if (lines.length > 0 && existing.endsWith("\n")) {
    lines.pop();
  }
  const keysWritten: string[] = [];

  for (const [key, rawValue] of entries) {
    const formatted = `${key}=${formatEnvValue(rawValue)}`;
    const matchIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const trimmed = (lines[i] ?? "").trim();
      const match = STATIC_ASSIGN_RE.exec(trimmed);
      if (match?.[1] === key) matchIndices.push(i);
    }
    if (matchIndices.length > 0) {
      const lastIndex = matchIndices[matchIndices.length - 1];
      if (lastIndex !== undefined) lines[lastIndex] = formatted;
      for (let i = matchIndices.length - 2; i >= 0; i--) {
        const dropIndex = matchIndices[i];
        if (dropIndex !== undefined) lines.splice(dropIndex, 1);
      }
    } else {
      lines.push(formatted);
    }
    keysWritten.push(key);
  }

  const content = lines.length > 0 ? `${lines.join("\n")}\n` : "";

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best effort on filesystems without POSIX chmod.
  }

  return { path: filePath, keysWritten };
}

export interface GitignoreResult {
  path: string;
  envFile: string;
  ignored: boolean;
  added: boolean;
  tracked: boolean;
  warning?: string;
}

function matchesStaticGitignore(gitignoreText: string, relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const base = basename(normalized);
  for (const raw of gitignoreText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const cleaned = line.replace(/^\.\//, "").replace(/^\/+/, "");
    if (cleaned === normalized || cleaned === base) return true;
    if (cleaned === ".env*" && base.startsWith(".env")) return true;
    if (cleaned === "*.env" && base.endsWith(".env")) return true;
  }
  return false;
}

/**
 * Ensure `envFileRel` is protected from accidental commits via `.gitignore` and warn loudly if it
 * is already tracked in git or left unignored.
 */
export function checkAndProtectGitignore(
  root: string,
  envFileRel: string,
  options: { autoAdd: boolean; isGitRepo: boolean },
): GitignoreResult {
  const gitignorePath = join(root, ".gitignore");
  const normalized = envFileRel.replace(/\\/g, "/").replace(/^\.\//, "");

  const tracked =
    options.isGitRepo &&
    runLocal("git", ["ls-files", "--error-unmatch", "--", normalized], { cwd: root }).code === 0;

  let ignored = false;
  if (options.isGitRepo) {
    ignored = runLocal("git", ["check-ignore", "-q", "--", normalized], { cwd: root }).code === 0;
  } else if (existsSync(gitignorePath)) {
    ignored = matchesStaticGitignore(readFileSync(gitignorePath, "utf8"), normalized);
  }

  if (tracked) {
    return {
      path: gitignorePath,
      envFile: normalized,
      ignored: false,
      added: false,
      tracked: true,
      warning: `SECURITY WARNING: ${normalized} is tracked by git! Remove it immediately with \`git rm --cached ${normalized}\` and rotate any committed keys.`,
    };
  }

  if (ignored) {
    return { path: gitignorePath, envFile: normalized, ignored: true, added: false, tracked: false };
  }

  if (options.autoAdd) {
    const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
    const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    writeFileSync(gitignorePath, `${existing}${prefix}# agenthaul local secrets\n${normalized}\n`);
    return { path: gitignorePath, envFile: normalized, ignored: true, added: true, tracked: false };
  }

  return {
    path: gitignorePath,
    envFile: normalized,
    ignored: false,
    added: false,
    tracked: false,
    warning: `WARNING: ${normalized} is not ignored by .gitignore. Add "${normalized}" to .gitignore before committing so secrets never enter git history.`,
  };
}
