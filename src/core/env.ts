import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { findGitRootFast, git, gitCommonDir } from "./proc.js";

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "none"]);

/** True when an env toggle string is explicitly disabled (`0`, `false`, `off`, `none`). */
export function isEnvDisabled(raw: string | undefined, emptyDisables = false): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return (emptyDisables && normalized === "") || DISABLED_ENV_VALUES.has(normalized);
}

/** Expand leading `~` or `~/` to the user's home directory. */
export function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** Resolve a configured path against `base`, expanding leading `~` / `~/`. */
export function resolveWithHome(value: string, base: string): string {
  if (value === "~" || value.startsWith("~/")) return expandTilde(value);
  return resolve(base, value);
}

/** Collect defined environment variables named in `names` via `read`. */
function collectEnv(names: readonly string[] | undefined, read: (name: string) => string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names ?? []) {
    const value = read(name);
    if (value !== undefined) Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** Parse a dotenv file's text. Later assignments win; values are never evaluated. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const [, key, rest] = match as unknown as [string, string, string];
    let value = rest;
    if (value.startsWith('"')) {
      const end = value.match(/^"((?:[^"\\]|\\.)*)"/);
      const inner = end?.[1];
      value =
        inner !== undefined
          ? inner.replace(/\\(["\\nr])/g, (_, ch: string) => (ch === "n" ? "\n" : ch === "r" ? "\r" : ch))
          : value.slice(1);
    } else if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      value = end >= 0 ? value.slice(1, end) : value.slice(1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[key] = value;
  }
  return out;
}

/**
 * The .env.local files to read, in order: the checkout's own, then the main checkout's when this
 * is a linked git worktree, so worktrees work without copying secrets around.
 */
export function envFiles(root: string): string[] {
  const files = [join(root, ".env.local")];
  const common = gitCommonDir(root);
  if (common) {
    const main = dirname(isAbsolute(common) ? common : resolve(root, common));
    if (resolve(main) !== resolve(root)) files.push(join(main, ".env.local"));
  }
  return files;
}

/**
 * Read a variable from the process environment, else the checkout's .env.local, else the main
 * checkout's. Returns undefined when unset or empty. Never logs the value.
 */
export function localEnv(name: string, root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
  const direct = env[name];
  if (direct) return direct;
  for (const file of envFiles(root)) {
    if (!existsSync(file)) continue;
    const value = parseEnvFile(readFileSync(file, "utf8"))[name];
    if (value) return value;
  }
  return undefined;
}

export type EnvConfig =
  | Record<string, string>
  | ((ctx: { root: string; env(name: string): string | undefined }) => Record<string, string> | undefined);

export interface EnvSource {
  env?: EnvConfig;
  forwardEnv?: readonly string[];
}

/** `~/x` → `<home>/x`, for paths in env values. */
export function expandHome(env: Record<string, string>, home: string): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.startsWith("~/") ? `${home}/${v.slice(2)}` : v]));
}

/** Resolve ordered env/forwardEnv layers into one map (expanding `~/` only on non-forwarded env entries). */
export function resolveJobEnv(
  ctx: { root: string; env(name: string): string | undefined },
  sources: readonly (EnvSource | undefined)[],
  options: { base?: Record<string, string>; home?: string } = {},
): Record<string, string> {
  let out: Record<string, string> = { ...options.base };
  for (const src of sources) {
    if (!src) continue;
    const resolved = typeof src.env === "function" ? src.env(ctx) : src.env;
    if (resolved) out = { ...out, ...(options.home ? expandHome(resolved, options.home) : resolved) };
    out = { ...out, ...collectEnv(src.forwardEnv, ctx.env) };
  }
  return out;
}

/**
 * For config files: read a variable from the environment or the current checkout's .env.local
 * (falling back to the main checkout's), e.g. `freestyle({ apiKey: fromEnv("FREESTYLE_API_KEY") })`.
 */
export function fromEnv(name: string): string | undefined {
  const cwd = process.cwd();
  let root = findGitRootFast(cwd);
  if (!root) {
    try {
      root = git(cwd, ["rev-parse", "--show-toplevel"]).trim() || cwd;
    } catch {
      // Not in a git checkout: only the environment and ./.env.local count.
      root = cwd;
    }
  }
  return localEnv(name, root);
}
