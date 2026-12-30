import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    "expectedCheckout must specify at least one field to verify",
  );

export type CheckoutExpectation = z.infer<typeof CheckoutExpectationSchema>;

export interface CheckoutMismatch {
  field: keyof CheckoutExpectation;
  expected: string | boolean;
  actual: string | boolean | null;
}

export interface InspectCheckoutOptions {
  /** Explicit config file path (defaults to `discoverConfig(root)`). */
  configFile?: string;
  /**
   * Optional SHA-256 digest captured from the exact config bytes loaded by a long-lived worker.
   * When provided, `inspectCheckout` and `checkCheckout` report and assert against this loaded digest
   * rather than re-hashing the file on disk.
   */
  configHash?: string | null;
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

const HELPER_PREFIX = /^([a-zA-Z][a-zA-Z0-9+.-]*)::([\s\S]+)$/;
const UNSAFE_HELPER_NAMES = new Set(["ext", "fd"]);

function validateCheckoutExpectation(expected: CheckoutExpectation): CheckoutExpectation {
  const parsed = CheckoutExpectationSchema.safeParse(expected);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map(({ path, message }) => (path.length ? `${path.join(".")}: ${message}` : message))
      .join("; ");
    throw new Error(`Invalid expectedCheckout: ${details}`);
  }
  return parsed.data;
}

/**
 * Strip embedded credentials, query strings, and fragments from a git remote URL before exposing
 * or comparing it. Returns `""` when safe redaction is not possible.
 */
export function sanitizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const helperMatch = HELPER_PREFIX.exec(trimmed);
  if (helperMatch) {
    const helper = helperMatch[1];
    const inner = helperMatch[2]?.trim() ?? "";
    if (!helper || !inner || UNSAFE_HELPER_NAMES.has(helper.toLowerCase()) || /\s/.test(inner)) {
      return "";
    }
    const sanitizedInner = sanitizeRemoteUrl(inner);
    return sanitizedInner ? `${helper}::${sanitizedInner}` : "";
  }

  if (/\s/.test(trimmed)) return "";

  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      const isHttp = url.protocol === "http:" || url.protocol === "https:";
      const isSsh = url.protocol === "ssh:" || url.protocol === "git+ssh:";
      const stripUser = isHttp || Boolean(url.password) || (!isSsh && Boolean(url.username));
      const hasQueryOrHash = Boolean(url.search || url.hash) || trimmed.includes("?") || trimmed.includes("#");
      if (stripUser || hasQueryOrHash) {
        if (stripUser) {
          url.username = "";
          url.password = "";
        }
        url.search = "";
        url.hash = "";
        return url.toString();
      }
      return trimmed;
    } catch {
      const withoutQuery = trimmed.replace(/[?#][\s\S]*$/, "");
      const sanitized = withoutQuery.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/, "$1");
      const schemeEnd = sanitized.indexOf("://");
      const afterScheme = sanitized.slice(schemeEnd + 3);
      const firstSlash = afterScheme.indexOf("/");
      const authority = firstSlash === -1 ? afterScheme : afterScheme.slice(0, firstSlash);
      if (!authority || authority.includes("@")) return "";
      return sanitized;
    }
  }

  const withoutQuery = trimmed.replace(/[?#][\s\S]*$/, "");
  const slashIdx = withoutQuery.indexOf("/");
  const head = slashIdx === -1 ? withoutQuery : withoutQuery.slice(0, slashIdx);
  if (head.includes("@")) {
    const atIdx = head.lastIndexOf("@");
    const userinfo = head.slice(0, atIdx);
    const hostPart = head.slice(atIdx + 1);
    if (!hostPart) return "";
    if (userinfo.includes(":") || userinfo.includes("@")) {
      const tail = slashIdx === -1 ? "" : withoutQuery.slice(slashIdx);
      return `${hostPart}${tail}`;
    }
  }
  return withoutQuery;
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
  if (origin.ok && origin.stdout.trim()) {
    const sanitized = sanitizeRemoteUrl(origin.stdout);
    return sanitized || null;
  }
  const remotes = tryGit(cwd, ["remote"]);
  if (!remotes.ok) return null;
  const first = remotes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return null;
  const firstUrl = tryGit(cwd, ["config", "--get", `remote.${first}.url`]);
  if (!firstUrl.ok || !firstUrl.stdout.trim()) return null;
  const sanitized = sanitizeRemoteUrl(firstUrl.stdout);
  return sanitized || null;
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

function configPathFor(canonicalRoot: string, candidate: string): string {
  let canonicalFile = canonicalPath(candidate);
  if (!existsSync(candidate)) {
    const parent = dirname(resolve(candidate));
    try {
      canonicalFile = join(realpathSync(parent), basename(candidate));
    } catch {
      // Keep resolved path when parent cannot be canonicalized.
    }
  }
  const rel = relative(canonicalRoot, canonicalFile);
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    ? rel.split(sep).join("/")
    : canonicalFile;
}

function resolveConfigIdentity(
  canonicalRoot: string,
  explicitFile?: string,
  loadedConfigHash?: string | null,
): { configPath: string | null; configHash: string | null } {
  const candidate = explicitFile ? resolve(canonicalRoot, explicitFile) : discoverConfig(canonicalRoot);
  if (loadedConfigHash !== undefined) {
    return {
      configPath:
        candidate && (explicitFile !== undefined || isExistingFile(candidate))
          ? configPathFor(canonicalRoot, candidate)
          : null,
      configHash: loadedConfigHash,
    };
  }
  if (!candidate || !isExistingFile(candidate)) {
    return { configPath: null, configHash: null };
  }
  try {
    const digest = computeConfigDigest(canonicalRoot, candidate);
    return { configPath: digest.configPath, configHash: digest.hash };
  } catch {
    return { configPath: configPathFor(canonicalRoot, candidate), configHash: null };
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

  const { configPath, configHash } = resolveConfigIdentity(canonicalRoot, options.configFile, options.configHash);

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
  const validated = validateCheckoutExpectation(expected);
  const mismatches: CheckoutMismatch[] = [];
  if (validated.root !== undefined) {
    const expectedRoot = canonicalPath(validated.root);
    if (actual.root !== expectedRoot) {
      mismatches.push({ field: "root", expected: expectedRoot, actual: actual.root });
    }
  }
  if (validated.mainRoot !== undefined) {
    const expectedMainRoot = canonicalPath(validated.mainRoot);
    if (actual.mainRoot !== expectedMainRoot) {
      mismatches.push({ field: "mainRoot", expected: expectedMainRoot, actual: actual.mainRoot });
    }
  }
  if (validated.repo !== undefined && actual.repo !== validated.repo) {
    mismatches.push({ field: "repo", expected: validated.repo, actual: actual.repo });
  }
  if (validated.remote !== undefined) {
    const expectedRemote = sanitizeRemoteUrl(validated.remote);
    if (!expectedRemote || actual.remote !== expectedRemote) {
      mismatches.push({ field: "remote", expected: expectedRemote || "[redacted]", actual: actual.remote });
    }
  }
  if (validated.worktree !== undefined && actual.worktree !== validated.worktree) {
    mismatches.push({ field: "worktree", expected: validated.worktree, actual: actual.worktree });
  }
  if (validated.branch !== undefined && actual.branch !== validated.branch) {
    mismatches.push({ field: "branch", expected: validated.branch, actual: actual.branch });
  }
  if (validated.commit !== undefined) {
    const expectedCommit = validated.commit.toLowerCase();
    if (!actual.commit || !actual.commit.toLowerCase().startsWith(expectedCommit)) {
      mismatches.push({ field: "commit", expected: validated.commit, actual: actual.commit });
    }
  }
  if (validated.dirty !== undefined && actual.dirty !== validated.dirty) {
    mismatches.push({ field: "dirty", expected: validated.dirty, actual: actual.dirty });
  }
  if (validated.configPath !== undefined) {
    const expectedConfigPath = normalizeConfigPath(validated.configPath);
    const actualConfigPath = actual.configPath === null ? null : normalizeConfigPath(actual.configPath);
    if (actualConfigPath !== expectedConfigPath) {
      mismatches.push({ field: "configPath", expected: expectedConfigPath, actual: actual.configPath });
    }
  }
  if (validated.configHash !== undefined) {
    const expectedConfigHash = validated.configHash.toLowerCase();
    if (!actual.configHash || !actual.configHash.toLowerCase().startsWith(expectedConfigHash)) {
      mismatches.push({ field: "configHash", expected: validated.configHash, actual: actual.configHash });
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
  const validated = validateCheckoutExpectation(expected);
  const actual = inspectCheckout(root, options);
  const mismatches = matchCheckout(actual, validated);
  if (mismatches.length === 0) return { ok: true, actual };
  return {
    ok: false,
    error: new CheckoutMismatchError(actual, validated, mismatches, options.action),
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
