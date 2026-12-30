import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { computeConfigDigest, discoverConfig } from "./config.js";
import { runLocal } from "./core/proc.js";

export interface CheckoutIdentity {
  /** Canonical path of the selected checkout root. */
  root: string;
  /** Canonical path of the repository's main worktree (same as `root` for a primary checkout; `null` outside git). */
  mainRoot: string | null;
  /** Repository name (main worktree directory name, or basename of `root` outside git). */
  repo: string;
  /** Primary git remote URL (with any embedded credentials stripped), or `null` if unavailable. */
  remote: string | null;
  /** `true` when the checkout is a linked git worktree (`mainRoot !== null && mainRoot !== toplevel`). */
  worktree: boolean;
  /** Current git branch name, or `null` on detached HEAD / outside git. */
  branch: string | null;
  /** Current HEAD commit SHA (40-char hex), or `null` when unborn / outside git. */
  commit: string | null;
  /** `true` when the working tree has uncommitted or untracked changes, `false` when clean, `null` outside git. */
  dirty: boolean | null;
  /** Config file path relative to `root` (or canonical path if outside `root`), or `null` if no config file exists. */
  configPath: string | null;
  /** SHA-256 config digest (matching `computeConfigDigest` / `agenthaul mcp trust`), or `null` if unavailable. */
  configHash: string | null;
}

const absolutePathSchema = z
  .string()
  .min(1)
  .refine((value) => isAbsolute(value), "must be an absolute path");

export const CheckoutExpectationSchema = z
  .strictObject({
    root: absolutePathSchema
      .optional()
      .describe("Expected absolute checkout root path (canonicalized; distinguishes linked worktrees)."),
    mainRoot: absolutePathSchema
      .optional()
      .describe("Expected absolute main worktree root path (canonicalized)."),
    repo: z.string().min(1).optional().describe("Expected repository name."),
    remote: z.string().min(1).optional().describe("Expected primary git remote URL."),
    worktree: z.boolean().optional().describe("Expected linked-worktree boolean."),
    branch: z.string().min(1).optional().describe("Expected git branch name."),
    commit: z
      .string()
      .regex(/^[0-9a-fA-F]{7,40}$/, "commit must be a 7-40 character hex SHA or prefix")
      .optional()
      .describe("Expected HEAD commit SHA (full 40-char or 7+ char hex prefix)."),
    dirty: z.boolean().optional().describe("Expected dirty working-tree state."),
    configPath: z.string().min(1).optional().describe("Expected config path relative to checkout root."),
    configHash: z
      .string()
      .regex(/^[0-9a-fA-F]{12,64}$/, "configHash must be a 12-64 character hex SHA-256 digest or prefix")
      .optional()
      .describe("Expected SHA-256 config digest (full 64-char or 12+ char hex prefix)."),
  })
  .refine((value) => Object.keys(value).length > 0, "expectedCheckout must specify at least one field to verify");

export type CheckoutExpectation = z.infer<typeof CheckoutExpectationSchema>;

export interface CheckoutMismatch {
  field: keyof CheckoutExpectation;
  expected: string | boolean;
  actual: string | boolean | null;
}

export interface InspectCheckoutOptions {
  /** Explicit config file path (defaults to `discoverConfig(root)`). */
  configFile?: string;
}

export interface AssertCheckoutOptions extends InspectCheckoutOptions {
  /** Operation label included in mismatch error messages (e.g. `agenthaul_run`). */
  action?: string;
}

export class CheckoutMismatchError extends Error {
  readonly mismatches: CheckoutMismatch[];
  readonly expected: CheckoutExpectation;
  readonly actual: CheckoutIdentity;

  constructor(
    actual: CheckoutIdentity,
    expected: CheckoutExpectation,
    mismatches: CheckoutMismatch[],
    action?: string,
  ) {
    const summary = mismatches
      .map((m) => `${m.field}: expected ${JSON.stringify(m.expected)}, got ${JSON.stringify(m.actual)}`)
      .join("; ");
    const prefix = action ? `Checkout mismatch before ${action}` : "Checkout mismatch";
    super(`${prefix}: ${summary}. No machine was acquired and no files were uploaded.`);
    this.name = "CheckoutMismatchError";
    this.mismatches = mismatches;
    this.expected = expected;
    this.actual = actual;
  }
}

export type CheckoutCheckResult =
  | { ok: true; actual: CheckoutIdentity }
  | { ok: false; error: CheckoutMismatchError };

function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function tryGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string } {
  if (!existsSync(cwd)) return { ok: false, stdout: "" };
  try {
    const r = runLocal("git", args, { cwd });
    return { ok: r.code === 0, stdout: r.stdout.toString("utf8") };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/** Strip embedded credentials from a git remote URL before exposing or comparing it. */
export function sanitizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes("://")) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") {
      if (url.username || url.password) {
        url.username = "";
        url.password = "";
        return url.toString();
      }
    } else if (url.password) {
      url.username = "";
      url.password = "";
      return url.toString();
    }
  } catch {
    return trimmed.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1");
  }
  return trimmed;
}

function resolveMainRoot(canonicalRoot: string, toplevel: string): string {
  const commonRes = tryGit(canonicalRoot, ["rev-parse", "--git-common-dir"]);
  const common = commonRes.ok ? commonRes.stdout.trim() : "";
  if (!common) return toplevel;
  const commonDir = canonicalPath(isAbsolute(common) ? common : resolve(canonicalRoot, common));
  const listRes = tryGit(commonDir, ["worktree", "list", "--porcelain"]);
  if (listRes.ok) {
    let main: string | undefined;
    let isRegistered = false;
    for (const line of listRes.stdout.split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      const candidate = canonicalPath(line.slice("worktree ".length));
      if (!main) main = candidate;
      if (candidate === toplevel) isRegistered = true;
    }
    if (main && isRegistered) return main;
  }
  return toplevel;
}

function resolvePrimaryRemote(cwd: string): string | null {
  const origin = tryGit(cwd, ["config", "--get", "remote.origin.url"]);
  if (origin.ok && origin.stdout.trim()) return sanitizeRemoteUrl(origin.stdout);
  const remotes = tryGit(cwd, ["remote"]);
  if (!remotes.ok) return null;
  const first = remotes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return null;
  const firstUrl = tryGit(cwd, ["config", "--get", `remote.${first}.url`]);
  return firstUrl.ok && firstUrl.stdout.trim() ? sanitizeRemoteUrl(firstUrl.stdout) : null;
}

function isExistingFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function normalizeConfigPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolveConfigIdentity(
  canonicalRoot: string,
  explicitFile?: string,
): { configPath: string | null; configHash: string | null } {
  const candidate = explicitFile ? resolve(canonicalRoot, explicitFile) : discoverConfig(canonicalRoot);
  if (!candidate || !isExistingFile(candidate)) {
    return { configPath: null, configHash: null };
  }
  try {
    const digest = computeConfigDigest(canonicalRoot, candidate);
    return { configPath: digest.configPath, configHash: digest.hash };
  } catch {
    const canonicalFile = canonicalPath(candidate);
    const rel = relative(canonicalRoot, canonicalFile);
    const configPath =
      rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
        ? rel.split(sep).join("/")
        : canonicalFile;
    return { configPath, configHash: null };
  }
}

/** Inspect the selected checkout's git and config identity without acquiring any remote resources. */
export function inspectCheckout(root: string, options: InspectCheckoutOptions = {}): CheckoutIdentity {
  const canonicalRoot = canonicalPath(root);
  const insideRes = tryGit(canonicalRoot, ["rev-parse", "--is-inside-work-tree"]);
  const inGit = insideRes.ok && insideRes.stdout.trim() === "true";

  let mainRoot: string | null = null;
  let worktree = false;
  let repo = basename(canonicalRoot);
  let remote: string | null = null;
  let branch: string | null = null;
  let commit: string | null = null;
  let dirty: boolean | null = null;

  if (inGit) {
    const topRes = tryGit(canonicalRoot, ["rev-parse", "--show-toplevel"]);
    const toplevel = topRes.ok && topRes.stdout.trim() ? canonicalPath(topRes.stdout.trim()) : canonicalRoot;
    mainRoot = resolveMainRoot(canonicalRoot, toplevel);
    worktree = mainRoot !== toplevel;
    repo = basename(mainRoot);
    remote = resolvePrimaryRemote(canonicalRoot);

    const branchRes = tryGit(canonicalRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;

    const commitRes = tryGit(canonicalRoot, ["rev-parse", "--verify", "HEAD"]);
    commit = commitRes.ok && commitRes.stdout.trim() ? commitRes.stdout.trim() : null;

    const statusRes = tryGit(canonicalRoot, ["status", "--porcelain", "--untracked-files=normal"]);
    dirty = statusRes.ok ? statusRes.stdout.trim().length > 0 : null;
  }

  const { configPath, configHash } = resolveConfigIdentity(canonicalRoot, options.configFile);

  return {
    root: canonicalRoot,
    mainRoot,
    repo,
    remote,
    worktree,
    branch,
    commit,
    dirty,
    configPath,
    configHash,
  };
}

/** Compare an observed `CheckoutIdentity` against a caller's `CheckoutExpectation`. */
export function matchCheckout(actual: CheckoutIdentity, expected: CheckoutExpectation): CheckoutMismatch[] {
  const mismatches: CheckoutMismatch[] = [];
  if (expected.root !== undefined) {
    const expectedRoot = canonicalPath(expected.root);
    if (actual.root !== expectedRoot) {
      mismatches.push({ field: "root", expected: expectedRoot, actual: actual.root });
    }
  }
  if (expected.mainRoot !== undefined) {
    const expectedMainRoot = canonicalPath(expected.mainRoot);
    if (actual.mainRoot !== expectedMainRoot) {
      mismatches.push({ field: "mainRoot", expected: expectedMainRoot, actual: actual.mainRoot });
    }
  }
  if (expected.repo !== undefined && actual.repo !== expected.repo) {
    mismatches.push({ field: "repo", expected: expected.repo, actual: actual.repo });
  }
  if (expected.remote !== undefined) {
    const expectedRemote = sanitizeRemoteUrl(expected.remote);
    if (actual.remote !== expectedRemote) {
      mismatches.push({ field: "remote", expected: expectedRemote, actual: actual.remote });
    }
  }
  if (expected.worktree !== undefined && actual.worktree !== expected.worktree) {
    mismatches.push({ field: "worktree", expected: expected.worktree, actual: actual.worktree });
  }
  if (expected.branch !== undefined && actual.branch !== expected.branch) {
    mismatches.push({ field: "branch", expected: expected.branch, actual: actual.branch });
  }
  if (expected.commit !== undefined) {
    const expectedCommit = expected.commit.toLowerCase();
    if (!actual.commit || !actual.commit.toLowerCase().startsWith(expectedCommit)) {
      mismatches.push({ field: "commit", expected: expected.commit, actual: actual.commit });
    }
  }
  if (expected.dirty !== undefined && actual.dirty !== expected.dirty) {
    mismatches.push({ field: "dirty", expected: expected.dirty, actual: actual.dirty });
  }
  if (expected.configPath !== undefined) {
    const expectedConfigPath = normalizeConfigPath(expected.configPath);
    const actualConfigPath = actual.configPath === null ? null : normalizeConfigPath(actual.configPath);
    if (actualConfigPath !== expectedConfigPath) {
      mismatches.push({ field: "configPath", expected: expectedConfigPath, actual: actual.configPath });
    }
  }
  if (expected.configHash !== undefined) {
    const expectedConfigHash = expected.configHash.toLowerCase();
    if (!actual.configHash || !actual.configHash.toLowerCase().startsWith(expectedConfigHash)) {
      mismatches.push({ field: "configHash", expected: expected.configHash, actual: actual.configHash });
    }
  }
  return mismatches;
}

/** Check `root` against `expected` and return a structured result without throwing. */
export function checkCheckout(
  root: string,
  expected: CheckoutExpectation,
  options: AssertCheckoutOptions = {},
): CheckoutCheckResult {
  const actual = inspectCheckout(root, options);
  const mismatches = matchCheckout(actual, expected);
  if (mismatches.length === 0) return { ok: true, actual };
  return {
    ok: false,
    error: new CheckoutMismatchError(actual, expected, mismatches, options.action),
  };
}

/** Assert `root` matches `expected`, throwing `CheckoutMismatchError` if any field disagrees. */
export function assertCheckout(
  root: string,
  expected: CheckoutExpectation,
  options: AssertCheckoutOptions = {},
): CheckoutIdentity {
  const result = checkCheckout(root, expected, options);
  if (!result.ok) throw result.error;
  return result.actual;
}
