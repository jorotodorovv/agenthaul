import { appendFileSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { resolveWithHome } from "../core/env.js";
import { GitHub, type GitHubOptions } from "../core/github.js";
import { assertNoSecretsInFiles, assertNoSecretsInText } from "../core/secrets.js";
import { isExcludedSecretPath, type SyncOptions } from "../core/sync.js";
import { githubPrArtifactSink, type GitHubPrArtifactOptions } from "../sinks/index.js";
import {
  contentTypeOf,
  safePath,
  type PrArtifactType,
  type PrReport,
  type PrReportResult,
  type Sink,
  type SinkPutContext,
} from "../sinks/types.js";

export interface Artifact {
  /** Local file. */
  file: string;
  /** Optional caption, from `file.png::caption`. */
  description?: string;
}

export interface Published extends Artifact {
  url: string;
}

export type PublishFileInput = string | (Artifact & { caption?: string });

export interface CollectPublishArtifactsOptions {
  /** Reject paths and symlinks whose canonical target escapes `root` and all allowed external dirs. */
  enforceContainment?: boolean;
  /** Additional directories (relative to `root`, absolute, or `~/...`) permitted when containment is enforced. */
  allowOutsidePaths?: readonly string[];
  /** Session-owned temporary directories permitted when containment is enforced. */
  allowedTempDirs?: readonly string[];
  /** Sync options supplying secret allowlist overrides. */
  sync?: SyncOptions;
}

export interface UploadOptions {
  /** Sync options supplying secret path allowlist and content secret-scan settings. */
  sync?: SyncOptions;
  /** Optional abort signal checked before each upload write. */
  signal?: AbortSignal;
}

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function isWithinDir(candidate: string, allowedRoot: string): boolean {
  const rel = relative(allowedRoot, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolve explicit artifact entries and an optional directory into a deduplicated file list.
 * Always rejects secret filenames (on both original and canonical symlink target paths).
 * When `options.enforceContainment` is true, also rejects any path or symlink escaping `root`,
 * `options.allowOutsidePaths`, and `options.allowedTempDirs`.
 */
export function collectPublishArtifacts(
  root: string,
  files: readonly PublishFileInput[] = [],
  dir?: string,
  options?: CollectPublishArtifactsOptions,
): Artifact[] {
  const canonicalRoot = tryRealpath(root) ?? resolve(root);
  const allowedRoots: string[] = [canonicalRoot];
  for (const p of options?.allowOutsidePaths ?? []) {
    if (!p.trim()) continue;
    const canonical = tryRealpath(resolveWithHome(p, root));
    if (canonical) allowedRoots.push(canonical);
  }
  for (const d of options?.allowedTempDirs ?? []) {
    if (!d.trim()) continue;
    const canonical = tryRealpath(resolve(d));
    if (canonical) allowedRoots.push(canonical);
  }

  const items = new Map<string, Artifact>();
  const visitedDirs = new Set<string>();
  const enforceContainment = options?.enforceContainment === true;
  const allow = options?.sync?.allow;

  function add(targetPath: string, description?: string, requireDir = false) {
    const lstat = lstatSync(targetPath, { throwIfNoEntry: false });
    if (!lstat) throw new Error(`File or directory not found: ${targetPath}`);
    const realPath = tryRealpath(targetPath);
    if (!realPath) throw new Error(`File or directory not found: ${targetPath}`);
    if (enforceContainment && !allowedRoots.some((allowed) => isWithinDir(realPath, allowed))) {
      throw new Error(
        `Refusing to publish path outside workspace: ${targetPath} (configure publish.allowOutsidePaths to permit external directories).`,
      );
    }
    const stat = statSync(realPath, { throwIfNoEntry: false });
    if (!stat) throw new Error(`File or directory not found: ${targetPath}`);
    if (stat.isDirectory()) {
      if (visitedDirs.has(realPath)) return;
      visitedDirs.add(realPath);
      for (const name of readdirSync(targetPath).sort((a, b) => a.localeCompare(b))) {
        if (!name.startsWith(".")) add(join(targetPath, name), description);
      }
    } else if (requireDir) {
      throw new Error(`Not a directory: ${targetPath}`);
    } else if (stat.isFile()) {
      if (isExcludedSecretPath(targetPath, allow) || isExcludedSecretPath(realPath, allow)) {
        throw new Error(`Refusing to publish excluded secret file: ${targetPath}`);
      }
      if (!items.has(realPath)) {
        items.set(realPath, description === undefined ? { file: targetPath } : { file: targetPath, description });
      }
    }
  }

  for (const entry of files) {
    const { file, description, caption }: Artifact & { caption?: string } =
      typeof entry === "string" ? parseArtifactArg(entry) : entry;
    add(resolve(root, file), description ?? caption);
  }
  if (dir) add(resolve(root, dir), undefined, true);
  return [...items.values()];
}

/** `shot.png::Discover, dark` → file and caption. */
export function parseArtifactArg(arg: string): Artifact {
  const i = arg.indexOf("::");
  if (i < 0) return { file: arg };
  const description = arg.slice(i + 2);
  return description ? { file: arg.slice(0, i), description } : { file: arg.slice(0, i) };
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");

/**
 * A Markdown table: name and caption on the left, the image (or a link) on the right.
 * Videos also get standalone bare-URL paragraphs below the table so GitHub renders playable players.
 */
export function markdownTable(items: readonly Published[], title = "Screenshots"): string {
  const videos: Array<{ name: string; description?: string; url: string }> = [];
  const rows = items.map((item) => {
    const name = basename(item.file).replace(/\.[^.]+$/, "");
    const label = `**${cell(name)}**${item.description ? `<br>${cell(item.description)}` : ""}`;
    const contentType = contentTypeOf(item.file);
    const isImage = /^image\//.test(contentType);
    if (/^video\//.test(contentType)) {
      videos.push({ name, ...(item.description ? { description: item.description } : {}), url: item.url });
    }
    const preview = isImage ? `<img src="${item.url}" width="260">` : `[${cell(basename(item.file))}](${item.url})`;
    return `| ${label} | ${preview} |`;
  });
  const lines = [`### ${title}`, "", "| Item | Preview |", "| :--- | :--- |", ...rows, ""];
  for (const video of videos) {
    lines.push(`#### ${video.name}`);
    if (video.description) lines.push(video.description);
    lines.push("", video.url, "");
  }
  return lines.join("\n");
}

/** Upload artifacts to a sink under `<prefix>/<timestamp>-<name>`. */
export async function upload(
  sink: Sink,
  items: readonly Artifact[],
  prefix: string,
  context?: SinkPutContext,
  options?: UploadOptions,
): Promise<Published[]> {
  if (sink.maxFiles !== undefined && items.length > sink.maxFiles) {
    throw new Error(`Sink "${sink.name}" accepts at most ${sink.maxFiles} files per publish (got ${items.length}).`);
  }
  const allow = options?.sync?.allow;
  for (const item of items) {
    const resolved = resolve(item.file);
    const real = tryRealpath(resolved);
    if (isExcludedSecretPath(resolved, allow) || (real !== undefined && isExcludedSecretPath(real, allow))) {
      throw new Error(`Refusing to upload excluded secret file: ${item.file}`);
    }
  }
  assertNoSecretsInFiles(
    items.map((item) => item.file),
    options?.sync,
  );
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  const out: Published[] = [];
  const used = new Set<string>();
  for (const item of items) {
    options?.signal?.throwIfAborted();
    const data = readFileSync(item.file);
    // Before/after directories often contain identically named screenshots.
    const name = basename(item.file);
    let path = safePath(prefix, `${stamp}-${name}`);
    for (let n = 2; used.has(path); n++) path = safePath(prefix, `${stamp}-${n}-${name}`);
    used.add(path);
    const { url } = await sink.put(path, data, contentTypeOf(item.file), context);
    out.push({ ...item, url });
  }
  return out;
}

const PrCommentResponseSchema = z.object({ html_url: z.string() });
const PrCommentListSchema = z.array(z.object({ id: z.number(), body: z.string().nullable().optional() }));

export interface CommentOnPrOptions extends GitHubOptions {
  /** Update an existing PR comment matching `marker` instead of always posting a new comment. */
  update?: boolean;
  /** HTML comment marker embedded in the body when `update` is true. Default `<!-- agenthaul:screenshots -->`. */
  marker?: string;
  /** Optional secret-scan sync options applied to the upsert marker before publishing. */
  sync?: SyncOptions;
}

/** Post Markdown on a pull request (or update an existing tagged comment when `options.update` is true). */
export async function commentOnPr(pr: number, body: string, options: CommentOnPrOptions = {}): Promise<string> {
  if (options.update) {
    if (options.marker !== undefined && !options.marker.trim()) {
      throw new Error("PR comment update marker must not be empty.");
    }
    const marker = options.marker ?? "<!-- agenthaul:screenshots -->";
    assertNoSecretsInText("PR comment marker", marker, options.sync);
    const gh = new GitHub(options);
    const taggedBody = body.includes(marker) ? body : `${body}\n${marker}`;
    const comments = await gh.request(
      "GET",
      `/repos/{repo}/issues/${pr}/comments?per_page=100`,
      undefined,
      { schema: PrCommentListSchema },
    );
    const existing = comments?.findLast((c) => typeof c.body === "string" && c.body.includes(marker));
    if (existing) {
      const updated = await gh.request(
        "PATCH",
        `/repos/{repo}/issues/comments/${existing.id}`,
        { body: taggedBody },
        { schema: PrCommentResponseSchema },
      );
      if (!updated) throw new Error(`GitHub returned no comment payload when updating comment ${existing.id} on PR #${pr}.`);
      return updated.html_url;
    }
    const created = await gh.request(
      "POST",
      `/repos/{repo}/issues/${pr}/comments`,
      { body: taggedBody },
      { schema: PrCommentResponseSchema },
    );
    if (!created) throw new Error(`GitHub returned no comment payload for PR #${pr}.`);
    return created.html_url;
  }
  const gh = new GitHub(options);
  const r = await gh.request("POST", `/repos/{repo}/issues/${pr}/comments`, { body }, { schema: PrCommentResponseSchema });
  if (!r) throw new Error(`GitHub returned no comment payload for PR #${pr}.`);
  return r.html_url;
}

export interface PublishPrArtifactOptions extends GitHubPrArtifactOptions {
  /** Artifact name on the PR (alias of `name`). Default `"Screenshots"`. */
  title?: string;
  /** Artifact type (`"generic"` Markdown or `"embedded_html"`). Default `"generic"`. */
  type?: PrArtifactType;
}

/** Publish a Markdown or HTML document directly to a pull request's Artifacts tab. */
export async function publishPrArtifact(
  pr: number,
  body: string,
  options: PublishPrArtifactOptions = {},
): Promise<PrReportResult> {
  const sink = githubPrArtifactSink(options);
  if (!sink.publishPr) throw new Error("githubPrArtifactSink does not implement publishPr.");
  return sink.publishPr({
    pr,
    body,
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.type !== undefined ? { type: options.type } : {}),
    ...(options.commitOid !== undefined ? { commitOid: options.commitOid } : {}),
  });
}

/**
 * Publish a PR report using `sink.publishPr` when the sink provides a PR-native destination
 * (such as GitHub Pull Request Artifacts), otherwise fall back to `commentOnPr`.
 */
export async function publishPrReport(
  sink: Sink | undefined,
  report: PrReport,
  commentOptions: CommentOnPrOptions = {},
): Promise<PrReportResult> {
  if (sink?.publishPr) {
    return sink.publishPr(report);
  }
  const url = await commentOnPr(report.pr, report.body, {
    ...commentOptions,
    ...(report.update !== undefined ? { update: report.update } : {}),
    ...(report.marker !== undefined ? { marker: report.marker } : {}),
  });
  return { url, kind: "comment" };
}

/** In GitHub Actions, add the table to the job summary. */
export function jobSummary(body: string): boolean {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return false;
  appendFileSync(file, `${body}\n`);
  return true;
}
