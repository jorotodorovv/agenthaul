import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { AgenthaulConfig, Ctx } from "../config.js";
import type { GitHubOptions } from "../core/github.js";
import { log } from "../core/log.js";
import { git, runLocal } from "../core/proc.js";
import {
  jobSummary,
  publishPrReport,
  upload,
  type Artifact,
  type Published,
} from "../reporters/index.js";
import { localSink } from "../sinks/index.js";
import { contentTypeOf, type Sink } from "../sinks/types.js";

/** An opaque capture unit defined by the consumer. */
export interface EvidenceCapture {
  /** Unique capture name (e.g. `"basket-bg"`). */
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

/** A single paired artifact after uploading to a sink. */
export interface PublishedEvidencePair {
  /** Relative filename. */
  name: string;
  /** Uploaded URL for the base ref file, if present. */
  baseUrl?: string;
  /** Uploaded URL for the head ref file, if present. */
  headUrl?: string;
}

/** Published result for one capture unit. */
export interface PublishedEvidenceCapture {
  name: string;
  pairs: PublishedEvidencePair[];
}

export interface EvidenceCommandInput {
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
  refRole: "base" | "head";
  gitRef: string;
  captureName: string;
  outDir: string;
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
  /** Optional GitHub options forwarded to PR comment/artifact publishing. */
  github?: GitHubOptions;
  /** Optional command runner override (primarily for tests). */
  commandRunner?: EvidenceCommandRunner;
  /** Optional progress callback. */
  onProgress?: (message: string) => void;
}

export interface EvidenceResult {
  baseRef: string;
  headRef: string;
  sink: string;
  prefix: string;
  captures: PublishedEvidenceCapture[];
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
        files.push(relative(dir, full).split("\\").join("/"));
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

const escapeCell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");

function renderMediaCell(name: string, url: string | undefined): string {
  if (!url) return "_missing_";
  const ct = contentTypeOf(name);
  if (ct.startsWith("image/")) {
    return `<img src="${url}" width="260">`;
  }
  return `[${escapeCell(name)}](${url})`;
}

/** Render paired base/head captures as a generic Markdown report. */
export function pairedMarkdownTable(
  captures: readonly PublishedEvidenceCapture[],
  options: { title?: string; baseRef?: string; headRef?: string } = {},
): string {
  const title = options.title ?? "Evidence";
  const baseHeader = options.baseRef ? `Base (\`${escapeCell(options.baseRef)}\`)` : "Base";
  const headHeader = options.headRef ? `Head (\`${escapeCell(options.headRef)}\`)` : "Head";
  const lines: string[] = [`### ${title}`, ""];

  for (const capture of captures) {
    lines.push(`#### ${capture.name}`, "");
    if (!capture.pairs.length) {
      lines.push("_No media files collected._", "");
      continue;
    }
    lines.push(`| File | ${baseHeader} | ${headHeader} |`, "| :--- | :--- | :--- |");
    const videos: Array<{ label: string; url: string }> = [];
    for (const pair of capture.pairs) {
      lines.push(
        `| \`${escapeCell(pair.name)}\` | ${renderMediaCell(pair.name, pair.baseUrl)} | ${renderMediaCell(pair.name, pair.headUrl)} |`,
      );
      if (contentTypeOf(pair.name).startsWith("video/")) {
        if (pair.baseUrl) videos.push({ label: `${pair.name} (base)`, url: pair.baseUrl });
        if (pair.headUrl) videos.push({ label: `${pair.name} (head)`, url: pair.headUrl });
      }
    }
    lines.push("");
    for (const video of videos) {
      lines.push(`**${escapeCell(video.label)}**`, "", video.url, "");
    }
  }

  return lines.join("\n");
}

function defaultBaseRef(root: string): string {
  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    const check = git(root, ["rev-parse", "--verify", "--quiet", candidate], { allowFail: true });
    if (check) return candidate;
  }
  return "HEAD";
}

function defaultCommandRunner(input: EvidenceCommandInput): void {
  const result = runLocal("bash", ["-lc", input.command], {
    cwd: input.cwd,
    env: input.env,
  });
  if (result.code !== 0) {
    const stderr = result.stderr.trim();
    const stdout = result.stdout.toString().trim();
    const detail = (stderr || stdout).slice(-500);
    throw new Error(
      `Evidence capture "${input.captureName}" failed on ${input.refRole} (${input.gitRef}) with exit code ${result.code}${detail ? `:\n${detail}` : ""}`,
    );
  }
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
  const baseRef = options.baseRef ?? evidence.baseRef ?? defaultBaseRef(ctx.root);
  const headRef = options.headRef ?? "HEAD";
  const sinkName = options.sink ?? evidence.sink ?? "default";
  const sink: Sink | undefined =
    config.sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
  if (!sink) {
    throw new Error(`No sink named ${sinkName} in the config.`);
  }

  const title = options.title ?? evidence.title ?? "Evidence";
  const marker = options.marker ?? DEFAULT_EVIDENCE_MARKER;
  const prefix = options.prefix ?? (options.pr !== undefined ? `pr-${options.pr}/evidence` : "evidence");
  const runner = options.commandRunner ?? defaultCommandRunner;
  const emit = options.onProgress ?? ((msg: string) => log(msg));

  const scratchRoot = mkdtempSync(join(tmpdir(), "agenthaul-evidence-out-"));
  const worktrees: string[] = [];

  try {
    const baseCwd = options.commandRunner ? ctx.root : resolveWorktree(ctx.root, baseRef, worktrees);
    const headCwd =
      options.commandRunner || !options.headRef || options.headRef === "HEAD"
        ? ctx.root
        : resolveWorktree(ctx.root, headRef, worktrees);

    const firstCapture = selected[0];
    if (evidence.setup && firstCapture) {
      emit(`Running evidence setup on base (${baseRef})...`);
      await runner({
        command: evidence.setup,
        cwd: baseCwd,
        env: buildCaptureEnv(ctx, evidence, firstCapture, "base", baseRef, scratchRoot),
        refRole: "base",
        gitRef: baseRef,
        captureName: "setup",
        outDir: scratchRoot,
      });
      if (headCwd !== baseCwd) {
        emit(`Running evidence setup on head (${headRef})...`);
        await runner({
          command: evidence.setup,
          cwd: headCwd,
          env: buildCaptureEnv(ctx, evidence, firstCapture, "head", headRef, scratchRoot),
          refRole: "head",
          gitRef: headRef,
          captureName: "setup",
          outDir: scratchRoot,
        });
      }
    }

    const publishedCaptures: PublishedEvidenceCapture[] = [];

    for (const capture of selected) {
      const configuredOutDir = capture.outDir ?? evidence.outDir;
      const baseOutDir = configuredOutDir
        ? resolve(baseCwd, configuredOutDir)
        : join(scratchRoot, capture.name, "base");
      const headOutDir = configuredOutDir
        ? resolve(headCwd, configuredOutDir)
        : join(scratchRoot, capture.name, "head");
      mkdirSync(baseOutDir, { recursive: true });
      mkdirSync(headOutDir, { recursive: true });

      emit(`Running capture "${capture.name}" on base (${baseRef})...`);
      await runner({
        command: capture.run,
        cwd: baseCwd,
        env: buildCaptureEnv(ctx, evidence, capture, "base", baseRef, baseOutDir),
        refRole: "base",
        gitRef: baseRef,
        captureName: capture.name,
        outDir: baseOutDir,
      });

      emit(`Running capture "${capture.name}" on head (${headRef})...`);
      await runner({
        command: capture.run,
        cwd: headCwd,
        env: buildCaptureEnv(ctx, evidence, capture, "head", headRef, headOutDir),
        refRole: "head",
        gitRef: headRef,
        captureName: capture.name,
        outDir: headOutDir,
      });

      const pairs = pairByFilename(baseOutDir, headOutDir);
      const publishedPairs = await uploadPairs(sink, pairs, `${prefix}/${capture.name}`, options.pr);
      publishedCaptures.push({ name: capture.name, pairs: publishedPairs });
    }

    const markdown = pairedMarkdownTable(publishedCaptures, { title, baseRef, headRef });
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
        },
        options.github,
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
  const out: EvidenceCapture[] = [];
  for (const name of requested) {
    const found = byName.get(name);
    if (!found) {
      const available = all.map((c) => c.name).join(", ");
      throw new Error(`Unknown evidence capture "${name}". Available captures: ${available}.`);
    }
    out.push(found);
  }
  return out;
}

async function uploadPairs(
  sink: Sink,
  pairs: readonly EvidencePair[],
  prefix: string,
  pr?: number,
): Promise<PublishedEvidencePair[]> {
  const baseArtifacts: Array<{ idx: number; artifact: Artifact }> = [];
  const headArtifacts: Array<{ idx: number; artifact: Artifact }> = [];
  for (const [i, pair] of pairs.entries()) {
    if (pair.base) baseArtifacts.push({ idx: i, artifact: { file: pair.base } });
    if (pair.head) headArtifacts.push({ idx: i, artifact: { file: pair.head } });
  }

  const context = pr !== undefined ? { pr } : undefined;
  const basePublished: Published[] = baseArtifacts.length
    ? await upload(
        sink,
        baseArtifacts.map((b) => b.artifact),
        `${prefix}/base`,
        context,
      )
    : [];
  const headPublished: Published[] = headArtifacts.length
    ? await upload(
        sink,
        headArtifacts.map((h) => h.artifact),
        `${prefix}/head`,
        context,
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
