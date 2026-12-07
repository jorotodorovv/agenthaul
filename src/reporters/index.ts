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
  for (const item of items) {
    const data = readFileSync(item.file);
    const path = safePath(prefix, `${stamp}-${basename(item.file)}`);
    const { url } = await sink.put(path, data, contentTypeOf(item.file));
    out.push({ ...item, url });
  }
  return out;
}

const PrCommentResponseSchema = z.object({ html_url: z.string() });

/** Comment the table on a pull request. */
export async function commentOnPr(pr: number, body: string, options: GitHubOptions = {}): Promise<string> {
  const gh = new GitHub(options);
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
