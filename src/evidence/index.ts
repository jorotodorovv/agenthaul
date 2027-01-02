import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgenthaulConfig, Ctx } from "../config.js";
import type { GitHubOptions } from "../core/github.js";
import { log } from "../core/log.js";
import { git, runLocal } from "../core/proc.js";
import { assertNoSecretsInText, scanContent } from "../core/secrets.js";
import type { SyncOptions } from "../core/sync.js";
import { redactSecrets } from "../doctor.js";
import {
  jobSummary,
  publishPrReport,
  upload,
  type Artifact,
  type Published,
} from "../reporters/index.js";
import { localSink } from "../sinks/index.js";
import { contentTypeOf, type Sink } from "../sinks/types.js";
import {
  appendPairedCaptureSection,
  createEvidenceManifest,
  formatEvidenceManifestMarkdown,
  serializeEvidenceManifest,
  writeEvidenceManifest,
  type EvidenceCostEstimate,
  type EvidenceManifest,
  type EvidenceManifestCaptureInput,
  type EvidenceViewport,
  type PublishedEvidenceCapture,
  type PublishedEvidencePair,
} from "./manifest.js";

export {
  EVIDENCE_MANIFEST_SCHEMA_VERSION,
  EvidenceArtifactSchema,
  EvidenceCostEstimateSchema,
  EvidenceManifestCaptureSchema,
  EvidenceManifestSchema,
  EvidenceViewportInputSchema,
  EvidenceViewportSchema,
  PublishedEvidencePairSchema,
  createEvidenceManifest,
  formatEvidenceManifestMarkdown,
  parseEvidenceManifest,
  serializeEvidenceManifest,
  writeEvidenceManifest,
  type CreateEvidenceManifestInput,
  type EvidenceArtifact,
  type EvidenceCostEstimate,
  type EvidenceManifest,
  type EvidenceManifestCapture,
  type EvidenceManifestCaptureInput,
  type EvidenceManifestMarkdownOptions,
  type EvidenceViewport,
  type MultiCaptureManifestInput,
  type PublishedEvidenceCapture,
  type PublishedEvidencePair,
  type SingleCaptureManifestInput,
} from "./manifest.js";

/** An opaque capture unit defined by the consumer. */
export interface EvidenceCapture {
  /** Unique capture name (e.g. `"home-screen"`). */
  name: string;
  /** Opaque shell command executed for each ref (base and head). */
  run: string;
  /**
   * Output directory where `run` writes collected files, relative to the worktree root
   * (or absolute). When omitted, falls back to `evidence.outDir` or a fresh temp directory
   * provided via `AGENTHAUL_EVIDENCE_OUT`.
   */
  outDir?: string;
  /** Optional extra environment variables passed to `run`. */
  env?: Record<string, string>;
  /** Optional device label recorded in the evidence manifest. */
  device?: string;
  /** Optional viewport specification recorded in the evidence manifest. */
  viewport?: string | EvidenceViewport;
}

/** Generic paired-evidence configuration in `agenthaul.config.*`. */
export interface EvidenceConfig {
  /** Opaque named capture units defined by the consumer. */
  captures: EvidenceCapture[];
  /** Default output directory relative to the worktree. */
  outDir?: string;
  /** Default base git ref when `--base` is omitted (e.g. `"origin/main"`). */
  baseRef?: string;
  /** Default sink name in `config.sinks` (default `"default"`). */
  sink?: string;
  /** Default PR comment/artifact title (default `"Evidence"`). */
  title?: string;
  /** Variable names forwarded from `.env.local` / environment into capture commands. */
  forwardEnv?: string[];
  /** Optional command run in each ref's worktree before captures. */
  setup?: string;
}

/** A single collected file paired by relative filename across base and head refs. */
export interface EvidencePair {
  /** Relative filename (forward slashes). */
  name: string;
  /** Absolute path to the base ref file, if present. */
  base?: string;
  /** Absolute path to the head ref file, if present. */
  head?: string;
}

export interface EvidenceCommandInput {
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
  refRole: "base" | "head";
  gitRef: string;
  captureName: string;
  outDir: string;
  signal?: AbortSignal;
}

export type EvidenceCommandRunner = (input: EvidenceCommandInput) => Promise<void> | void;

export interface RunEvidenceOptions {
  /** Subset of capture names to run. Runs all configured captures when omitted or empty. */
  captures?: string[];
  /** Base git ref (defaults to `evidence.baseRef`, else `origin/main`, else `main`). */
  baseRef?: string;
  /** Head git ref (defaults to current working tree `"HEAD"`). */
  headRef?: string;
  /** Pull request number to publish/upsert evidence on. */
  pr?: number;
  /** Sink name in `config.sinks` (defaults to `evidence.sink` or `"default"`). */
  sink?: string;
  /** PR comment/artifact title (defaults to `evidence.title` or `"Evidence"`). */
  title?: string;
  /** HTML comment marker used for PR comment upsert (default `<!-- agenthaul:evidence -->`). */
  marker?: string;
  /** Upload path prefix in the sink. */
  prefix?: string;
  /** Upload artifacts and return paired URLs without posting/updating a PR comment. */
  uploadOnly?: boolean;
  /** Optional default/override device label recorded in the evidence manifest. */
  device?: string;
  /** Optional default/override viewport recorded in the evidence manifest. */
  viewport?: string | EvidenceViewport;
  /** Optional cost estimate recorded in the evidence manifest. */
  costEstimate?: EvidenceCostEstimate;
  /** Consumer-supplied notes listing what was not checked in this run. */
  notChecked?: string[];
  /** Optional path (relative to repo root or absolute) where the JSON manifest is written. */
  manifestOut?: string;
  /** Secret-scan / allowlist sync options applied to uploaded artifacts and PR markdown. */
  sync?: SyncOptions;
  /** Optional GitHub options forwarded to PR comment/artifact publishing. */
  github?: GitHubOptions;
  /** Optional command runner override (primarily for tests). */
  commandRunner?: EvidenceCommandRunner;
  /** Optional abort signal to cancel in-flight captures and skip remaining side effects. */
  signal?: AbortSignal;
  /** Optional progress callback. */
  onProgress?: (message: string) => void;
}

export interface EvidenceResult {
  baseRef: string;
  headRef: string;
  sink: string;
  prefix: string;
  captures: PublishedEvidenceCapture[];
  manifest: EvidenceManifest;
  manifestPath?: string;
  markdown: string;
  prCommentUrl?: string;
  prArtifactUrl?: string;
  artifactNumber?: number;
  artifactName?: string;
  created?: boolean;
  jobSummary: boolean;
}

const DEFAULT_EVIDENCE_MARKER = "<!-- agenthaul:evidence -->";

function isMediaFile(file: string): boolean {
  const ct = contentTypeOf(file);
  return ct.startsWith("image/") || ct.startsWith("video/");
}

/** Recursively collect image/video files under `dir`, returning sorted relative paths (forward slashes). */
export function collectEvidenceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isMediaFile(entry.name)) {
        const rel = relative(dir, full);
        files.push(sep === "/" ? rel : rel.split(sep).join("/"));
      }
    }
  };
  walk(dir);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

/** Collect media files from `baseDir` and `headDir` and pair them by relative filename. */
export function pairByFilename(baseDir: string, headDir: string): EvidencePair[] {
  const baseFiles = new Set(collectEvidenceFiles(baseDir));
  const headFiles = new Set(collectEvidenceFiles(headDir));
  const allNames = [...new Set([...baseFiles, ...headFiles])].sort((a, b) => a.localeCompare(b));
  return allNames.map((name) => ({
    name,
    ...(baseFiles.has(name) ? { base: resolve(baseDir, name) } : {}),
    ...(headFiles.has(name) ? { head: resolve(headDir, name) } : {}),
  }));
}

/** Render paired base/head captures as a generic Markdown report. */
export function pairedMarkdownTable(
  captures: readonly PublishedEvidenceCapture[],
  options: { title?: string; baseRef?: string; headRef?: string } = {},
): string {
  const title = options.title ?? "Evidence";
  const lines: string[] = [`### ${title}`, ""];

  for (const capture of captures) {
    appendPairedCaptureSection(lines, capture, options);
  }

  return lines.join("\n");
}

function resolveOptionalCommitSha(root: string, ref: string): string | undefined {
  const sha = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true }).trim();
  return sha || undefined;
}

function defaultBaseRef(root: string): string {
  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    const check = git(root, ["rev-parse", "--verify", "--quiet", candidate], { allowFail: true });
    if (check) return candidate;
  }
  return "HEAD";
}

const CAPTURE_ABORT_KILL_GRACE_MS = 250;
const CAPTURE_ABORT_POLL_MS = 20;
const CAPTURE_ABORT_SIGKILL_WAIT_MS = 500;

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const SENSITIVE_ENV_KEY_RE =
  /(?:secret|token|key|pass(?:word|wd)?|auth|cred(?:ential)?|cookie|session|private|dsn|cert)/i;
const AMBIENT_NON_SECRET_ENV_KEY_RE = /^(?:XDG_SESSION_|DBUS_SESSION_|SESSION_MANAGER$|COLORTERM$)/i;
const TRIVIAL_ENV_VALUE_RE = /^(?:true|false|null|none)$/i;

interface CollectedEnvSecrets {
  redactValues: string[];
  suppressValues: string[];
}

function collectSensitiveEnvValues(
  env: Record<string, string | undefined>,
  extraKeys?: readonly string[],
): CollectedEnvSecrets {
  const extra = new Set(extraKeys ?? []);
  const redactValues: string[] = [];
  const suppressValues: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!value || key.startsWith("AGENTHAUL_EVIDENCE_")) continue;
    const isExplicit = extra.has(key);
    if (!isExplicit && (AMBIENT_NON_SECRET_ENV_KEY_RE.test(key) || !SENSITIVE_ENV_KEY_RE.test(key))) {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (trimmed.length < 4 || TRIVIAL_ENV_VALUE_RE.test(trimmed)) {
      suppressValues.push(value);
      if (trimmed !== value) suppressValues.push(trimmed);
      continue;
    }
    redactValues.push(value);
    if (trimmed !== value) redactValues.push(trimmed);
  }
  return { redactValues, suppressValues };
}

function sanitizeCaptureDiagnostic(raw: string, secrets: CollectedEnvSecrets): string {
  if (!raw) return "";
  const windowText = raw.length > 8192 ? raw.slice(-8192) : raw;
  if (secrets.suppressValues.some((val) => windowText.includes(val))) {
    return "[capture output redacted: potential secret detected]";
  }
  const redacted = redactSecrets(windowText, secrets.redactValues);
  if (scanContent("capture diagnostic", redacted).length > 0) {
    return "[capture output redacted: potential secret detected]";
  }
  return redacted.slice(-500);
}

function defaultCommandRunner(
  input: EvidenceCommandInput,
  extraSecretKeys?: readonly string[],
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (input.signal?.aborted) {
      rejectPromise(input.signal.reason ?? new Error("Evidence capture aborted."));
      return;
    }
    const useProcessGroup = process.platform !== "win32";
    const child = spawn("bash", ["-lc", input.command], {
      cwd: input.cwd,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: useProcessGroup,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let abortStartedAt: number | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let groupPollTimer: ReturnType<typeof setInterval> | undefined;
    let sigkilled = false;
    let settled = false;

    const signalProcessTree = (sig: NodeJS.Signals) => {
      if (useProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Process group may already have exited; fall back to signaling the direct child.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore ESRCH if the child already exited.
      }
    };

    const escalateSigkill = () => {
      if (sigkilled) return;
      sigkilled = true;
      signalProcessTree("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const cleanup = () => {
      input.signal?.removeEventListener("abort", onAbort);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (groupPollTimer !== undefined) {
        clearInterval(groupPollTimer);
        groupPollTimer = undefined;
      }
    };

    const onAbort = () => {
      if (abortStartedAt !== undefined) return;
      abortStartedAt = Date.now();
      signalProcessTree("SIGTERM");
      killTimer = setTimeout(() => {
        escalateSigkill();
      }, CAPTURE_ABORT_KILL_GRACE_MS);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const waitForProcessGroupExit = (onDone: () => void) => {
      if (!useProcessGroup || child.pid === undefined || !isProcessGroupAlive(child.pid)) {
        cleanup();
        onDone();
        return;
      }
      const pgid = child.pid;
      const finish = () => {
        cleanup();
        onDone();
      };
      groupPollTimer = setInterval(() => {
        if (!isProcessGroupAlive(pgid)) {
          finish();
          return;
        }
        const elapsed = Date.now() - (abortStartedAt ?? Date.now());
        if (!sigkilled && elapsed >= CAPTURE_ABORT_KILL_GRACE_MS) {
          escalateSigkill();
        } else if (sigkilled && elapsed >= CAPTURE_ABORT_KILL_GRACE_MS + CAPTURE_ABORT_SIGKILL_WAIT_MS) {
          signalProcessTree("SIGKILL");
          finish();
        }
      }, CAPTURE_ABORT_POLL_MS);
    };

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    child.on("close", (code, signalName) => {
      if (settled) return;
      if (input.signal?.aborted) {
        onAbort();
        waitForProcessGroupExit(() => {
          if (settled) return;
          settled = true;
          rejectPromise(input.signal?.reason ?? new Error("Evidence capture aborted."));
        });
        return;
      }
      settled = true;
      cleanup();
      if (code === 0) {
        resolvePromise();
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const secretValues = collectSensitiveEnvValues(input.env, extraSecretKeys);
      const detail = sanitizeCaptureDiagnostic(stderr || stdout, secretValues);
      const status = code !== null ? `exit code ${code}` : `signal ${signalName ?? "unknown"}`;
      rejectPromise(
        new Error(
          `Evidence capture "${input.captureName}" failed on ${input.refRole} (${input.gitRef}) with ${status}${detail ? `:\n${detail}` : ""}`,
        ),
      );
    });
  });
}

interface FileSnapshot {
  ino: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
  atimeMs: number;
  mtimeMs: number;
  sha256: string;
}

function hashFile(filePath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function snapshotMediaDir(dir: string): Map<string, FileSnapshot> {
  const map = new Map<string, FileSnapshot>();
  for (const rel of collectEvidenceFiles(dir)) {
    const full = resolve(dir, rel);
    const st = statSync(full, { bigint: true });
    const ms = statSync(full);
    map.set(rel, {
      ino: st.ino,
      ctimeNs: st.ctimeNs,
      mtimeNs: st.mtimeNs,
      size: st.size,
      atimeMs: ms.atimeMs,
      mtimeMs: ms.mtimeMs,
      sha256: hashFile(full),
    });
  }
  return map;
}

function isFileModified(full: string, prev: FileSnapshot): boolean {
  const st = statSync(full, { bigint: true });
  return (
    prev.ino !== st.ino ||
    prev.ctimeNs !== st.ctimeNs ||
    prev.mtimeNs !== st.mtimeNs ||
    prev.size !== st.size ||
    hashFile(full) !== prev.sha256
  );
}

function backupMediaDir(sourceDir: string, snapshot: Map<string, FileSnapshot>, backupDir: string): void {
  mkdirSync(backupDir, { recursive: true });
  for (const [rel, snap] of snapshot) {
    const src = resolve(sourceDir, rel);
    const dst = resolve(backupDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    utimesSync(dst, snap.atimeMs / 1000, snap.mtimeMs / 1000);
  }
}

function restoreMediaDir(
  sourceDir: string,
  original: Map<string, FileSnapshot>,
  backupDir: string | undefined,
): void {
  for (const rel of collectEvidenceFiles(sourceDir)) {
    if (!original.has(rel)) {
      rmSync(resolve(sourceDir, rel), { force: true });
    }
  }
  if (!backupDir) return;
  for (const [rel, snap] of original) {
    const target = resolve(sourceDir, rel);
    const backup = resolve(backupDir, rel);
    if (!existsSync(backup)) continue;
    if (!existsSync(target) || isFileModified(target, snap)) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(backup, target);
      utimesSync(target, snap.atimeMs / 1000, snap.mtimeMs / 1000);
    }
  }
}

function stageNewMedia(
  sourceDir: string,
  before: Map<string, FileSnapshot>,
  destDir: string,
  removeNewlyCreatedFromSource: boolean,
): void {
  mkdirSync(destDir, { recursive: true });
  for (const rel of collectEvidenceFiles(sourceDir)) {
    const full = resolve(sourceDir, rel);
    const prev = before.get(rel);
    const isNew = !prev;
    const isModified = prev !== undefined && isFileModified(full, prev);
    if (isNew || isModified) {
      const target = resolve(destDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(full, target);
      if (removeNewlyCreatedFromSource && isNew) {
        rmSync(full, { force: true });
      }
    }
  }
}

function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isSameOrWithinPath(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

interface DirtyCheckExclusions {
  /** Configured capture output dirs where untracked media files are ignored (tracked or non-media source files are never ignored). */
  mediaOutputDirs: readonly string[];
  /** Exact generated output file paths (such as `manifestOut`) ignored when untracked. */
  untrackedFiles: readonly string[];
  /** Dedicated sink directories (such as default `agenthaul-published`) ignored when untracked. */
  untrackedDirs: readonly string[];
}

function hasDirtyWorkingTree(root: string, exclusions: DirtyCheckExclusions): boolean {
  const res = runLocal("git", ["status", "--porcelain=v1", "--untracked-files=all", "-z"], { cwd: root });
  const stdout = res.stdout.toString("utf8");
  if (res.code !== 0 || !stdout) return false;
  const gitTop = git(root, ["rev-parse", "--show-toplevel"], { allowFail: true }).trim();
  const baseDir = canonicalPath(gitTop || root);
  const canonicalMediaDirs = exclusions.mediaOutputDirs.map(canonicalPath);
  const canonicalUntrackedFiles = new Set(exclusions.untrackedFiles.map(canonicalPath));
  const canonicalUntrackedDirs = exclusions.untrackedDirs.map(canonicalPath);
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const relPath = entry.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i++;
    }
    // Any tracked/staged change (including inside a configured output directory) is a dirty working tree.
    if (x !== "?" || y !== "?") {
      return true;
    }
    const absPath = canonicalPath(resolve(baseDir, relPath));
    if (canonicalUntrackedFiles.has(absPath)) continue;
    if (canonicalUntrackedDirs.some((dir) => isSameOrWithinPath(absPath, dir))) continue;
    if (isMediaFile(absPath) && canonicalMediaDirs.some((dir) => isSameOrWithinPath(absPath, dir))) {
      continue;
    }
    return true;
  }
  return false;
}

function resolveWorktree(root: string, ref: string, worktrees: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "agenthaul-evidence-wt-"));
  const res = runLocal("git", ["worktree", "add", "--detach", dir, ref], { cwd: root });
  if (res.code !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`Failed to create git worktree for ref "${ref}": ${res.stderr.trim()}`);
  }
  worktrees.push(dir);
  return dir;
}

function cleanupWorktrees(root: string, worktrees: string[]): void {
  for (const dir of worktrees) {
    runLocal("git", ["worktree", "remove", "--force", dir], { cwd: root });
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildCaptureEnv(
  ctx: Ctx,
  evidence: EvidenceConfig,
  capture: EvidenceCapture,
  refRole: "base" | "head",
  gitRef: string,
  outDir: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of evidence.forwardEnv ?? []) {
    const val = ctx.env(name);
    if (val !== undefined) env[name] = val;
  }
  if (capture.env) {
    Object.assign(env, capture.env);
  }
  env.AGENTHAUL_EVIDENCE_OUT = outDir;
  env.AGENTHAUL_EVIDENCE_REF = refRole;
  env.AGENTHAUL_EVIDENCE_GIT_REF = gitRef;
  env.AGENTHAUL_EVIDENCE_CAPTURE = capture.name;
  return env;
}

/**
 * Run paired base/head captures, collect media from each output folder, pair by filename,
 * upload via the configured sink, and optionally upsert one tagged PR comment.
 */
export async function runEvidence(
  config: AgenthaulConfig,
  ctx: Ctx,
  options: RunEvidenceOptions = {},
): Promise<EvidenceResult> {
  const evidence = config.evidence;
  if (!evidence?.captures.length) {
    throw new Error("No evidence captures configured. Add `evidence: { captures: [...] }` to agenthaul.config.*.");
  }

  const selected = selectCaptures(evidence.captures, options.captures);
  for (const capture of selected) {
    if (!capture.name.trim()) {
      throw new Error("Evidence capture name must not be empty.");
    }
  }
  const baseRef = options.baseRef ?? evidence.baseRef ?? defaultBaseRef(ctx.root);
  const headRef = options.headRef ?? "HEAD";
  const sinkName = options.sink ?? evidence.sink ?? "default";
  const usingDefaultLocalSink = !config.sinks?.[sinkName] && sinkName === "default";
  const defaultLocalSinkDir = resolve(ctx.root, "agenthaul-published");
  const sink: Sink | undefined =
    config.sinks?.[sinkName] ?? (usingDefaultLocalSink ? localSink({ dir: defaultLocalSinkDir }) : undefined);
  if (!sink) {
    throw new Error(`No sink named ${sinkName} in the config.`);
  }

  if (options.marker !== undefined && !options.marker.trim()) {
    throw new Error("Evidence PR comment marker must not be empty.");
  }

  const title = options.title ?? evidence.title ?? "Evidence";
  const marker = options.marker ?? DEFAULT_EVIDENCE_MARKER;
  const prefix = options.prefix ?? (options.pr !== undefined ? `pr-${options.pr}/evidence` : "evidence");
  assertNoSecretsInText("evidence upload prefix", prefix, options.sync);
  assertNoSecretsInText("evidence capture names", selected.map((c) => c.name).join("\n"), options.sync);
  assertNoSecretsInText("evidence PR comment marker", marker, options.sync);
  const runner: EvidenceCommandRunner =
    options.commandRunner ?? ((input) => defaultCommandRunner(input, evidence.forwardEnv));
  const signal = options.signal;
  const emit = options.onProgress ?? ((msg: string) => log(msg));
  const checkAborted = () => {
    signal?.throwIfAborted();
  };

  checkAborted();
  const baseCommitSha = resolveOptionalCommitSha(ctx.root, baseRef);
  const resolvedHeadCommitSha = resolveOptionalCommitSha(ctx.root, headRef);
  const isLiveHeadCheckout = !options.headRef || options.headRef === "HEAD";
  const canonicalRoot = canonicalPath(ctx.root);
  const dirtyExclusions: DirtyCheckExclusions = {
    mediaOutputDirs: [
      ...(evidence.outDir ? [resolve(ctx.root, evidence.outDir)] : []),
      ...selected.flatMap((c) => (c.outDir ? [resolve(ctx.root, c.outDir)] : [])),
    ].filter((p) => canonicalPath(p) !== canonicalRoot),
    untrackedFiles: options.manifestOut ? [resolve(ctx.root, options.manifestOut)] : [],
    untrackedDirs: usingDefaultLocalSink && canonicalPath(defaultLocalSinkDir) !== canonicalRoot ? [defaultLocalSinkDir] : [],
  };
  let headDirty = false;
  const scratchRoot = mkdtempSync(join(tmpdir(), "agenthaul-evidence-out-"));
  const worktrees: string[] = [];

  try {
    const baseCwd = options.commandRunner ? ctx.root : resolveWorktree(ctx.root, baseCommitSha ?? baseRef, worktrees);
    checkAborted();
    const headCwd =
      options.commandRunner || isLiveHeadCheckout
        ? ctx.root
        : resolveWorktree(ctx.root, resolvedHeadCommitSha ?? headRef, worktrees);

    const firstCapture = selected[0];
    if (evidence.setup && firstCapture) {
      checkAborted();
      emit(`Running evidence setup on base (${baseRef})...`);
      await runner({
        command: evidence.setup,
        cwd: baseCwd,
        env: buildCaptureEnv(ctx, evidence, firstCapture, "base", baseRef, scratchRoot),
        refRole: "base",
        gitRef: baseRef,
        captureName: "setup",
        outDir: scratchRoot,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (headCwd !== baseCwd) {
        checkAborted();
        emit(`Running evidence setup on head (${headRef})...`);
        await runner({
          command: evidence.setup,
          cwd: headCwd,
          env: buildCaptureEnv(ctx, evidence, firstCapture, "head", headRef, scratchRoot),
          refRole: "head",
          gitRef: headRef,
          captureName: "setup",
          outDir: scratchRoot,
          ...(signal !== undefined ? { signal } : {}),
        });
      }
    }

    const stagedCaptures: Array<{ capture: EvidenceCapture; pairs: EvidencePair[]; durationMs: number }> = [];

    for (const [captureIndex, capture] of selected.entries()) {
      checkAborted();
      const captureStart = Date.now();
      const configuredOutDir = capture.outDir ?? evidence.outDir;
      const stagedBaseDir = join(scratchRoot, String(captureIndex), "base");
      const stagedHeadDir = join(scratchRoot, String(captureIndex), "head");
      const baseOutDir = configuredOutDir ? resolve(baseCwd, configuredOutDir) : stagedBaseDir;
      const headOutDir = configuredOutDir ? resolve(headCwd, configuredOutDir) : stagedHeadDir;
      mkdirSync(baseOutDir, { recursive: true });
      mkdirSync(headOutDir, { recursive: true });

      const isSharedOutDir = configuredOutDir !== undefined && baseOutDir === headOutDir;
      const beforeBase = configuredOutDir ? snapshotMediaDir(baseOutDir) : undefined;
      const backupDir =
        isSharedOutDir && beforeBase && beforeBase.size > 0
          ? join(scratchRoot, String(captureIndex), "backup")
          : undefined;
      if (backupDir && beforeBase) {
        backupMediaDir(baseOutDir, beforeBase, backupDir);
      }

      try {
        emit(`Running capture "${capture.name}" on base (${baseRef})...`);
        await runner({
          command: capture.run,
          cwd: baseCwd,
          env: buildCaptureEnv(ctx, evidence, capture, "base", baseRef, baseOutDir),
          refRole: "base",
          gitRef: baseRef,
          captureName: capture.name,
          outDir: baseOutDir,
          ...(signal !== undefined ? { signal } : {}),
        });
        if (configuredOutDir && beforeBase) {
          stageNewMedia(baseOutDir, beforeBase, stagedBaseDir, isSharedOutDir);
        }
        if (isSharedOutDir && beforeBase) {
          restoreMediaDir(baseOutDir, beforeBase, backupDir);
        }

        checkAborted();
        if (isLiveHeadCheckout && resolvedHeadCommitSha !== undefined && !headDirty) {
          headDirty = hasDirtyWorkingTree(ctx.root, dirtyExclusions);
        }
        const beforeHead = configuredOutDir ? snapshotMediaDir(headOutDir) : undefined;
        emit(`Running capture "${capture.name}" on head (${headRef})...`);
        await runner({
          command: capture.run,
          cwd: headCwd,
          env: buildCaptureEnv(ctx, evidence, capture, "head", headRef, headOutDir),
          refRole: "head",
          gitRef: headRef,
          captureName: capture.name,
          outDir: headOutDir,
          ...(signal !== undefined ? { signal } : {}),
        });
        if (configuredOutDir && beforeHead) {
          stageNewMedia(headOutDir, beforeHead, stagedHeadDir, true);
        }
      } finally {
        if (isSharedOutDir && beforeBase) {
          restoreMediaDir(baseOutDir, beforeBase, backupDir);
        }
      }

      checkAborted();
      const pairs = pairByFilename(stagedBaseDir, stagedHeadDir);
      const durationMs = Math.max(0, Date.now() - captureStart);
      stagedCaptures.push({ capture, pairs, durationMs });
    }

    const stagedFilenames = stagedCaptures.flatMap((entry) => entry.pairs.map((pair) => pair.name));
    if (stagedFilenames.length > 0) {
      assertNoSecretsInText("evidence artifact filenames", stagedFilenames.join("\n"), options.sync);
    }

    const headCommitSha =
      resolvedHeadCommitSha !== undefined
        ? headDirty
          ? `${resolvedHeadCommitSha}-dirty`
          : resolvedHeadCommitSha
        : headRef;
    const publishedCaptures: PublishedEvidenceCapture[] = [];
    const manifestCaptures: EvidenceManifestCaptureInput[] = [];
    for (const { capture, pairs, durationMs } of stagedCaptures) {
      checkAborted();
      const publishedPairs = await uploadPairs(sink, pairs, `${prefix}/${capture.name}`, options.pr, options.sync, signal);
      const device = options.device ?? capture.device;
      const viewport = options.viewport ?? capture.viewport;
      publishedCaptures.push({ name: capture.name, pairs: publishedPairs });
      manifestCaptures.push({
        captureName: capture.name,
        commitSha: headCommitSha,
        ...(device !== undefined ? { device } : {}),
        ...(viewport !== undefined ? { viewport } : {}),
        command: capture.run,
        durationMs,
        pairs: publishedPairs,
      });
    }

    checkAborted();
    const manifest = createEvidenceManifest({
      commitSha: headCommitSha,
      ...(headDirty ? { dirty: true } : {}),
      baseRef,
      ...(baseCommitSha !== undefined ? { baseCommitSha } : {}),
      headRef,
      ...(options.costEstimate !== undefined ? { costEstimate: options.costEstimate } : {}),
      ...(options.notChecked !== undefined ? { notChecked: options.notChecked } : {}),
      captures: manifestCaptures,
    });
    const manifestJson = serializeEvidenceManifest(manifest, { pretty: true });
    const markdown = formatEvidenceManifestMarkdown(manifest, { title });
    assertNoSecretsInText("evidence manifest", manifestJson, options.sync);
    assertNoSecretsInText("evidence markdown", markdown, options.sync);

    const manifestPath =
      options.manifestOut !== undefined
        ? writeEvidenceManifest(resolve(ctx.root, options.manifestOut), manifest)
        : undefined;
    let prCommentUrl: string | undefined;
    let prArtifactUrl: string | undefined;
    let artifactNumber: number | undefined;
    let artifactName: string | undefined;
    let created: boolean | undefined;

    if (options.pr !== undefined && !options.uploadOnly) {
      emit(
        sink.publishPr
          ? `Publishing evidence PR artifact on PR #${options.pr}...`
          : `Upserting evidence comment on PR #${options.pr}...`,
      );
      const report = await publishPrReport(
        sink,
        {
          pr: options.pr,
          body: markdown,
          title,
          update: true,
          marker,
          commitOid: headDirty ? "" : (resolvedHeadCommitSha ?? ""),
        },
        {
          ...options.github,
          ...(options.sync !== undefined ? { sync: options.sync } : {}),
        },
      );
      if (report.kind === "artifact") {
        prArtifactUrl = report.url;
        artifactNumber = report.number;
        artifactName = report.name;
        created = report.created;
      } else {
        prCommentUrl = report.url;
      }
    }

    const addedJobSummary = options.uploadOnly ? false : jobSummary(markdown);
    return {
      baseRef,
      headRef,
      sink: sinkName,
      prefix,
      captures: publishedCaptures,
      manifest,
      ...(manifestPath !== undefined ? { manifestPath } : {}),
      markdown,
      ...(prCommentUrl !== undefined ? { prCommentUrl } : {}),
      ...(prArtifactUrl !== undefined ? { prArtifactUrl } : {}),
      ...(artifactNumber !== undefined ? { artifactNumber } : {}),
      ...(artifactName !== undefined ? { artifactName } : {}),
      ...(created !== undefined ? { created } : {}),
      jobSummary: addedJobSummary,
    };
  } finally {
    cleanupWorktrees(ctx.root, worktrees);
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

function selectCaptures(all: readonly EvidenceCapture[], requested?: readonly string[]): EvidenceCapture[] {
  if (!requested?.length) return [...all];
  const byName = new Map(all.map((c) => [c.name, c]));
  const seen = new Set<string>();
  const out: EvidenceCapture[] = [];
  for (const name of requested) {
    const found = byName.get(name);
    if (!found) {
      const available = all.map((c) => c.name).join(", ");
      throw new Error(`Unknown evidence capture "${name}". Available captures: ${available}.`);
    }
    if (seen.has(found.name)) continue;
    seen.add(found.name);
    out.push(found);
  }
  return out;
}

async function uploadPairs(
  sink: Sink,
  pairs: readonly EvidencePair[],
  prefix: string,
  pr?: number,
  sync?: SyncOptions,
  signal?: AbortSignal,
): Promise<PublishedEvidencePair[]> {
  const baseArtifacts: Array<{ idx: number; artifact: Artifact }> = [];
  const headArtifacts: Array<{ idx: number; artifact: Artifact }> = [];
  for (const [i, pair] of pairs.entries()) {
    if (pair.base) baseArtifacts.push({ idx: i, artifact: { file: pair.base } });
    if (pair.head) headArtifacts.push({ idx: i, artifact: { file: pair.head } });
  }

  const context = pr !== undefined ? { pr } : undefined;
  const uploadOptions =
    sync !== undefined || signal !== undefined
      ? { ...(sync !== undefined ? { sync } : {}), ...(signal !== undefined ? { signal } : {}) }
      : undefined;
  signal?.throwIfAborted();
  const basePublished: Published[] = baseArtifacts.length
    ? await upload(
        sink,
        baseArtifacts.map((b) => b.artifact),
        `${prefix}/base`,
        context,
        uploadOptions,
      )
    : [];
  signal?.throwIfAborted();
  const headPublished: Published[] = headArtifacts.length
    ? await upload(
        sink,
        headArtifacts.map((h) => h.artifact),
        `${prefix}/head`,
        context,
        uploadOptions,
      )
    : [];

  const result: PublishedEvidencePair[] = pairs.map((p) => ({ name: p.name }));
  baseArtifacts.forEach((entry, i) => {
    const url = basePublished[i]?.url;
    const target = result[entry.idx];
    if (url && target) target.baseUrl = url;
  });
  headArtifacts.forEach((entry, i) => {
    const url = headPublished[i]?.url;
    const target = result[entry.idx];
    if (url && target) target.headUrl = url;
  });
  return result;
}
