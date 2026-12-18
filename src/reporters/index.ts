import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { GitHub, type GitHubOptions } from "../core/github.js";
import { contentTypeOf, safePath, type Sink } from "../sinks/types.js";

export interface Artifact {
  /** Local file. */
  file: string;
  /** Optional caption, from `file.png::caption`. */
  description?: string;
}

export interface Published extends Artifact {
  url: string;
}

/** `shot.png::Discover, dark` → file and caption. */
export function parseArtifactArg(arg: string): Artifact {
  const i = arg.indexOf("::");
  if (i < 0) return { file: arg };
  const description = arg.slice(i + 2);
  return description ? { file: arg.slice(0, i), description } : { file: arg.slice(0, i) };
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");

/** A Markdown table: name and caption on the left, the image (or a link) on the right. */
export function markdownTable(items: readonly Published[], title = "Screenshots"): string {
  const rows = items.map((item) => {
    const name = basename(item.file).replace(/\.[^.]+$/, "");
    const label = `**${cell(name)}**${item.description ? `<br>${cell(item.description)}` : ""}`;
    const isImage = /^image\//.test(contentTypeOf(item.file));
    const preview = isImage ? `<img src="${item.url}" width="260">` : `[${cell(basename(item.file))}](${item.url})`;
    return `| ${label} | ${preview} |`;
  });
  return [`### ${title}`, "", "| Item | Preview |", "| :--- | :--- |", ...rows, ""].join("\n");
}

/** Upload artifacts to a sink under `<prefix>/<timestamp>-<name>`. */
export async function upload(sink: Sink, items: readonly Artifact[], prefix: string): Promise<Published[]> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  const out: Published[] = [];
  const used = new Set<string>();
  for (const item of items) {
    const data = readFileSync(item.file);
    // Before/after directories often contain identically named screenshots.
    const name = basename(item.file);
    let path = safePath(prefix, `${stamp}-${name}`);
    for (let n = 2; used.has(path); n++) path = safePath(prefix, `${stamp}-${n}-${name}`);
    used.add(path);
    const { url } = await sink.put(path, data, contentTypeOf(item.file));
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
}

/** Post Markdown on a pull request (or update an existing tagged comment when `options.update` is true). */
export async function commentOnPr(pr: number, body: string, options: CommentOnPrOptions = {}): Promise<string> {
  const gh = new GitHub(options);
  if (options.update) {
    const marker = options.marker ?? "<!-- agenthaul:screenshots -->";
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
  const r = await gh.request("POST", `/repos/{repo}/issues/${pr}/comments`, { body }, { schema: PrCommentResponseSchema });
  if (!r) throw new Error(`GitHub returned no comment payload for PR #${pr}.`);
  return r.html_url;
}

/** In GitHub Actions, add the table to the job summary. */
export function jobSummary(body: string): boolean {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return false;
  appendFileSync(file, `${body}\n`);
  return true;
}
