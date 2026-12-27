import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { runLocal } from "../core/proc.js";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Format a dotenv value safely so it round-trips through `parseEnvFile` without evaluation. */
function formatEnvValue(value: string): string {
  if (value === "" || /[\s#"'\r\n=]/.test(value)) {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
    return `"${escaped}"`;
  }
  return value;
}

/**
 * Write or update keys in `<root>/<envFileRel>` with `0o600` permissions, preserving unrelated lines.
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

  let content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const keysWritten: string[] = [];

  for (const [key, rawValue] of entries) {
    const line = `${key}=${formatEnvValue(rawValue)}`;
    const re = new RegExp(`^(?:export\\s+)?${key}\\s*=.*$`, "m");
    if (re.test(content)) {
      content = content.replace(re, () => line);
    } else {
      const sep = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
      content = `${content}${sep}${line}\n`;
    }
    keysWritten.push(key);
  }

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
