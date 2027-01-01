import { lstatSync } from "node:fs";
import { join } from "node:path";
import { git, runLocal } from "./proc.js";
import type { SecretScanConfig } from "./secrets.js";

/** Files that never leave this machine, even when .gitignore misses them. */
export const DEFAULT_SECRET_PATTERNS: readonly string[] = [
  ".env*",
  "*.env",
  ".dev.vars",
  ".claude/settings.local.json",
  "*.pem",
  "*.p12",
  "*.keystore",
  "id_rsa*",
  "id_ed25519*",
];

/** Files a secret pattern would drop but that are meant to be shared. */
export const DEFAULT_ALLOWED: readonly string[] = [".env.example", ".env.sample", ".env.template"];

const globCache = new Map<string, RegExp>();
const segmentGlobCache = new Map<string, RegExp>();

/** A tiny glob: `*` matches within a path segment, `**` across segments. Patterns without a slash match the basename. */
export function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === undefined) continue;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const compiled = new RegExp(`^${re}$`);
  globCache.set(pattern, compiled);
  return compiled;
}

function segmentGlobToRegExp(pattern: string): RegExp {
  const cached = segmentGlobCache.get(pattern);
  if (cached) return cached;
  const compiled = new RegExp(`(?:^|/)${globToRegExp(pattern).source.slice(1)}`);
  segmentGlobCache.set(pattern, compiled);
  return compiled;
}

export function matches(path: string, patterns: readonly string[]): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return patterns.some((p) => globToRegExp(p).test(p.includes("/") ? path : base));
}

/**
 * Like `matches`, but normalizes backslashes and allows slash-containing patterns (e.g.
 * `.claude/settings.local.json`) to match at a segment boundary in absolute paths.
 */
export function matchesPath(filePath: string, patterns: readonly string[]): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return patterns.some((p) => {
    if (!p.includes("/")) return globToRegExp(p).test(base);
    return globToRegExp(p).test(normalized) || segmentGlobToRegExp(p).test(normalized);
  });
}

/** Return true when `filePath` matches `DEFAULT_SECRET_PATTERNS` and is not allowed by `DEFAULT_ALLOWED` or `allow`. */
export function isExcludedSecretPath(filePath: string, allow?: readonly string[]): boolean {
  const keep = allow?.length ? [...DEFAULT_ALLOWED, ...allow] : DEFAULT_ALLOWED;
  return matchesPath(filePath, DEFAULT_SECRET_PATTERNS) && !matchesPath(filePath, keep);
}

export interface SyncOptions {
  /** Extra patterns to leave out, on top of the secret defaults. */
  exclude?: readonly string[];
  /** Patterns to keep even when a secret pattern matches. */
  allow?: readonly string[];
  /** Pre-upload content secret scanning configuration (`false` to disable). Default enabled. */
  secretScan?: SecretScanConfig;
}

/**
 * The files to upload: tracked and untracked, nothing gitignored (so no node_modules), never local
 * env or key files, and only files that exist (a tracked file deleted in the tree is left out).
 */
export function listFiles(root: string, options: SyncOptions = {}): string[] {
  const out = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const drop = [...DEFAULT_SECRET_PATTERNS, ...(options.exclude ?? [])];
  const keep = [...DEFAULT_ALLOWED, ...(options.allow ?? [])];
  const seen = new Set<string>();
  return out
    .split("\0")
    .filter((f) => {
      if (!f || seen.has(f)) return false;
      seen.add(f);
      if (matches(f, drop) && !matches(f, keep)) return false;
      // Keep symlinks as links; skip paths that no longer exist.
      return lstatSync(join(root, f), { throwIfNoEntry: false }) !== undefined;
    })
    .sort();
}

/** A gzipped tarball of those files, built by the system tar. */
export function tarball(root: string, files: readonly string[]): Buffer {
  const r = runLocal("tar", ["--null", "-T", "-", "-czf", "-"], { cwd: root, input: `${files.join("\0")}\0` });
  if (r.code !== 0) throw new Error(`tar failed: ${r.stderr.trim()}`);
  return r.stdout;
}
