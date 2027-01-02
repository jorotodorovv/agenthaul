import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { EnvConfig } from "../shared/sdk/env.js";

export { parseEnvFile, envFiles, localEnv, fromEnv, type EnvConfig } from "../shared/sdk/env.js";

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
