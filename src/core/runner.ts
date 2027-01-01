import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { log, seconds, sleep } from "./log.js";
import { git, runLocal } from "./proc.js";
import { assertNoSecrets } from "./secrets.js";
import { listFiles, type SyncOptions } from "./sync.js";

/** Why a batch CI runner call failed. */
export type RunnerErrorCode = "not_found" | "auth" | "quota" | "timeout" | "invalid" | "provider";

export class RunnerError extends Error {
  constructor(
    message: string,
    readonly code: RunnerErrorCode,
    readonly runner: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RunnerError";
  }
}

export type RunnerStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";

export const isTerminalStatus = (status: RunnerStatus): boolean =>
  status === "succeeded" || status === "failed" || status === "cancelled" || status === "timed_out";

export interface TriggerInput {
  /** Git branch or ref to run on. */
  ref: string;
  /** Workflow identifier (filename or workflow id in the CI platform). */
  workflow: string;
  /** Non-sensitive inputs / environment variables passed to the workflow. */
  env: Record<string, string>;
  /** Sensitive env vars (e.g. from `forwardEnv`) kept off unmasked dispatch inputs by default. */
  secretEnv?: Record<string, string>;
  /** Optional runner machine/stack override (e.g. `macos-latest`, `mac_mini_m2`). */
  machine?: string;
}

export interface RunStatus {
  id: string;
  status: RunnerStatus;
  /** Web URL to inspect the run in the CI platform's UI, if available. */
  url?: string;
  /** Short human-readable summary or failure message. */
  message?: string;
}

export interface RunnerArtifact {
  id: string;
  name: string;
  sizeBytes?: number;
}

export interface WorkflowTemplate {
  /** Relative path from repository root (e.g. `.github/workflows/agenthaul-ios.yml`). */
  path: string;
  content: string;
}

/**
 * The contract every batch CI runner implements (GitHub Actions, Codemagic, etc.).
 * Unlike interactive `Provider` VMs, batch runners trigger a workflow on a Git ref, poll until
 * completion, and expose downloadable artifacts (screenshots, JUnit reports, build outputs).
 */
export interface BatchRunner {
  readonly name: string;
  /** Default workflow identifier when the user does not set one in config. */
  readonly defaultWorkflow?: string;
  /** Trigger a workflow run and return its id (and optional web URL). */
  trigger(input: TriggerInput): Promise<{ id: string; url?: string }>;
  /** Current state of a run. */
  status(id: string): Promise<RunStatus>;
  /** Best-effort cancel of a queued or running build; already-finished runs are not an error. */
  cancel(id: string): Promise<void>;
  /** List downloadable artifacts produced by the run. */
  artifacts(id: string): Promise<RunnerArtifact[]>;
  /** Download an artifact's raw bytes. */
  downloadArtifact(runId: string, artifact: RunnerArtifact): Promise<Uint8Array>;
  /** Optional: fetch plain-text logs for the run. */
  logs?(id: string): Promise<string>;
  /** Optional: billing multiplier for a runner machine label (e.g. macOS 10x, Windows 2x on GitHub Actions). */
  billingMultiplier?(machine?: string): number;
  /** Optional: render a ready-to-commit CI workflow config file for `agenthaul ios init`. */
  workflowTemplate?(options?: { workflow?: string; machine?: string; secretNames?: readonly string[] }): WorkflowTemplate;
}

export interface WaitOptions {
  signal?: AbortSignal;
  /** Require a terminal provider status before reporting cancellation or timeout. */
  confirmCancellation?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  onStatus?: (status: RunStatus) => void;
  /** Attach SIGINT/SIGTERM handlers to cancel the remote run cleanly. Default true. */
  handleSignals?: boolean;
}

async function confirmStop(runner: BatchRunner, id: string, pollMs: number): Promise<RunStatus> {
  let requested = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!requested) {
      try {
        await runner.cancel(id);
        requested = true;
      } catch {
        log(`Cancellation request failed for ${runner.name} run ${id}. Checking provider status.`);
      }
    }
    try {
      const current = await runner.status(id);
      if (isTerminalStatus(current.status)) return current;
    } catch {
      log(`Could not confirm status for ${runner.name} run ${id}.`);
    }
    if (attempt < 2) await sleep(pollMs);
  }
  throw new RunnerError(`Cancellation unconfirmed for ${runner.name} run ${id}. Check the provider and cancel there if still active.`, "provider", runner.name);
}

/** Poll a batch runner until a terminal status is reached; cancels on timeout or interrupt. */
export async function waitForRun(runner: BatchRunner, id: string, options: WaitOptions = {}): Promise<RunStatus> {
  const timeoutMs = options.timeoutMs ?? 45 * 60_000;
  const pollMs = options.pollMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let lastStatus: RunnerStatus | undefined;
  let interrupted = false;

  const onSignal = () => {
    interrupted = true;
  };
  if (options.handleSignals !== false) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  try {
    for (;;) {
      if (interrupted || options.signal?.aborted) {
        log(`Interrupted; cancelling ${runner.name} run ${id}...`);
        if (options.confirmCancellation) return await confirmStop(runner, id, pollMs);
        await runner.cancel(id).catch(() => undefined);
        return { id, status: "cancelled", message: "Interrupted by signal" };
      }
      if (Date.now() >= deadline) {
        log(`Timed out after ${seconds(timeoutMs)}; cancelling ${runner.name} run ${id}...`);
        if (options.confirmCancellation) return await confirmStop(runner, id, pollMs);
        await runner.cancel(id).catch(() => undefined);
        return { id, status: "timed_out", message: `Timed out after ${seconds(timeoutMs)}` };
      }
      let s: RunStatus;
      try {
        s = await runner.status(id);
      } catch (error) {
        if (options.confirmCancellation && (options.signal?.aborted || interrupted || Date.now() >= deadline)) continue;
        throw error;
      }
      if (s.status !== lastStatus) {
        lastStatus = s.status;
        options.onStatus?.(s);
        log(`${runner.name} run ${id}: ${s.status} (${seconds(Date.now() - started)})${s.url ? ` ${s.url}` : ""}`);
      }
      if (isTerminalStatus(s.status)) return s;
      const wait = Math.min(pollMs, Math.max(0, deadline - Date.now()));
      if (wait > 0) {
        try {
          await delay(wait, undefined, { signal: options.signal });
        } catch (error) {
          if (!options.signal?.aborted) throw error;
        }
      }
    }
  } finally {
    if (options.handleSignals !== false) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
}

export interface RefSyncOptions {
  /** Use an explicit existing remote branch/ref without pushing a snapshot. */
  ref?: string;
  /** Git remote name. Default `origin`. */
  remote?: string;
  /** Branch prefix for temporary working-tree snapshots. Default `agenthaul/tmp`. */
  prefix?: string;
  sync?: SyncOptions;
}

/** True when `HEAD` is clean (no modified/staged/untracked uploadable files) and already pushed to `remote`. */
function pushedBranchForHead(root: string, remote: string, sync?: SyncOptions): string | undefined {
  const branch = git(root, ["symbolic-ref", "--short", "HEAD"], { allowFail: true }).trim();
  if (!branch) return undefined;
  const headSha = git(root, ["rev-parse", "HEAD"], { allowFail: true }).trim();
  if (!headSha) return undefined;
  const remoteSha = git(root, ["ls-remote", "--heads", remote, branch], { allowFail: true }).trim().split(/\s+/)[0];
  if (remoteSha !== headSha) return undefined;

  // Check for tracked modifications or staged changes.
  if (git(root, ["status", "--porcelain", "--untracked-files=no"], { allowFail: true }).trim()) return undefined;
  // Check for untracked files that would be included by listFiles (ignoring secrets/gitignored files).
  const untracked = git(root, ["ls-files", "-z", "--others", "--exclude-standard"], { allowFail: true })
    .split("\0")
    .filter(Boolean);
  if (untracked.length) {
    const allowed = new Set(listFiles(root, sync));
    if (untracked.some((f) => allowed.has(f))) return undefined;
  }
  return branch;
}

/**
 * Push a non-destructive snapshot commit of the working tree (filtered through `listFiles`, so
 * gitignored files and `.env*`/keys never leave this machine) to a temporary remote branch, run
 * `fn(ref)`, and delete the remote branch afterwards. Reuses the current branch directly when
 * `options.ref` is given or when `HEAD` is clean and already pushed.
 */
export async function withTempBranch<T>(
  root: string,
  options: RefSyncOptions,
  fn: (ref: string, temporary: boolean) => Promise<T>,
): Promise<T> {
  if (options.ref) return fn(options.ref, false);
  const remote = options.remote ?? "origin";
  const existing = pushedBranchForHead(root, remote, options.sync);
  if (existing) return fn(existing, false);

  const files = listFiles(root, options.sync);
  if (!files.length) throw new Error(`No files to snapshot in ${root}.`);
  assertNoSecrets(root, files, options.sync);

  const tmpDir = mkdtempSync(join(tmpdir(), "agenthaul-git-"));
  const indexFile = join(tmpDir, "index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const branch = `${options.prefix ?? "agenthaul/tmp"}/${randomUUID().slice(0, 10)}`;

  try {
    // Stage every allowed file into an isolated temporary index (never touching the real index).
    const chunkSize = 200;
    for (let i = 0; i < files.length; i += chunkSize) {
      const chunk = files.slice(i, i + chunkSize);
      const add = runLocal("git", ["update-index", "--add", "--", ...chunk], { cwd: root, env });
      if (add.code !== 0) throw new Error(`git update-index failed: ${add.stderr.trim()}`);
    }
    const tree = runLocal("git", ["write-tree"], { cwd: root, env });
    if (tree.code !== 0) throw new Error(`git write-tree failed: ${tree.stderr.trim()}`);
    const treeSha = tree.stdout.toString().trim();

    const parent = git(root, ["rev-parse", "HEAD"], { allowFail: true }).trim();
    const commitArgs = parent
      ? ["commit-tree", treeSha, "-p", parent, "-m", "agenthaul temporary working-tree snapshot"]
      : ["commit-tree", treeSha, "-m", "agenthaul temporary working-tree snapshot"];
    const commit = runLocal("git", commitArgs, {
      cwd: root,
      env: {
        ...env,
        GIT_AUTHOR_NAME: "agenthaul",
        GIT_AUTHOR_EMAIL: "agenthaul@localhost",
        GIT_COMMITTER_NAME: "agenthaul",
        GIT_COMMITTER_EMAIL: "agenthaul@localhost",
      },
    });
    if (commit.code !== 0) throw new Error(`git commit-tree failed: ${commit.stderr.trim()}`);
    const commitSha = commit.stdout.toString().trim();

    log(`Pushing temporary snapshot (${files.length} files) to ${remote}/${branch}...`);
    const push = runLocal("git", ["push", "--no-verify", remote, `${commitSha}:refs/heads/${branch}`], { cwd: root });
    if (push.code !== 0) throw new Error(`git push to ${remote}/${branch} failed: ${push.stderr.trim()}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  try {
    return await fn(branch, true);
  } finally {
    const del = runLocal("git", ["push", "--no-verify", remote, `:refs/heads/${branch}`], { cwd: root });
    if (del.code !== 0) log(`Warning: could not delete temporary branch ${remote}/${branch}: ${del.stderr.trim()}`);
  }
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((entry) => {
      const full = join(dir, entry);
      const st = statSync(full);
      return st.isDirectory() ? walkFiles(full) : [full];
    })
    .sort();
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return cleaned || "artifact";
}

function assertInside(root: string, candidate: string): void {
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Refusing archive entry outside target directory: ${candidate}`);
  }
}

/**
 * Unpack a downloaded artifact (`.zip`, `.tar.gz`/`.tgz`, or raw file) into `destDir` and return
 * the extracted file paths. Detects zip magic bytes even when the artifact name omits `.zip`.
 */
export function extractArtifact(bytes: Uint8Array, destDir: string, name: string): string[] {
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true });
  const isZip =
    (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) ||
    name.toLowerCase().endsWith(".zip");
  const isTgz =
    (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && /\.(tar\.gz|tgz)$/i.test(name)) ||
    /\.(tar\.gz|tgz)$/i.test(name);

  if (isZip) {
    const tmp = mkdtempSync(join(tmpdir(), "agenthaul-zip-"));
    const zipPath = join(tmp, "artifact.zip");
    const stage = join(tmp, "stage");
    mkdirSync(stage, { recursive: true });
    try {
      writeFileSync(zipPath, bytes);
      // Use python3's zipfile with explicit path traversal validation so extraction works everywhere.
      const py = runLocal("python3", [
        "-c",
        [
          "import os, sys, zipfile",
          "zf = zipfile.ZipFile(sys.argv[1])",
          "dest = os.path.realpath(sys.argv[2])",
          "for info in zf.infolist():",
          "    target = os.path.realpath(os.path.join(dest, info.filename))",
          "    if target != dest and not target.startswith(dest + os.sep):",
          "        raise SystemExit(f'unsafe zip entry: {info.filename}')",
          "    if info.is_dir():",
          "        os.makedirs(target, exist_ok=True)",
          "    else:",
          "        os.makedirs(os.path.dirname(target), exist_ok=True)",
          "        with zf.open(info) as src, open(target, 'wb') as dst:",
          "            dst.write(src.read())",
        ].join("\n"),
        zipPath,
        root,
      ]);
      if (py.code !== 0) throw new Error(`Could not extract zip artifact ${name}: ${py.stderr.trim()}`);
      const files = walkFiles(root);
      for (const f of files) assertInside(root, f);
      return files;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (isTgz) {
    const list = runLocal("tar", ["-tzf", "-"], { input: Buffer.from(bytes) });
    if (list.code !== 0) throw new Error(`Could not inspect tarball artifact ${name}: ${list.stderr.trim()}`);
    for (const entry of list.stdout.toString().split("\n").filter(Boolean)) {
      assertInside(root, resolve(root, entry));
    }
    const x = runLocal("tar", ["-xzf", "-", "-C", root], { input: Buffer.from(bytes) });
    if (x.code !== 0) throw new Error(`Could not extract tarball artifact ${name}: ${x.stderr.trim()}`);
    return walkFiles(root);
  }

  const outFile = join(root, safeFileName(name));
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, bytes);
  return [outFile];
}
