import { type GitHubOptions } from "../core/github.js";
import { type Sink } from "../sinks/types.js";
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
export declare function parseArtifactArg(arg: string): Artifact;
/** A Markdown table: name and caption on the left, the image (or a link) on the right. */
export declare function markdownTable(items: readonly Published[], title?: string): string;
/** Upload artifacts to a sink under `<prefix>/<timestamp>-<name>`. */
export declare function upload(sink: Sink, items: readonly Artifact[], prefix: string): Promise<Published[]>;
/** Comment the table on a pull request. */
export declare function commentOnPr(pr: number, body: string, options?: GitHubOptions): Promise<string>;
/** In GitHub Actions, add the table to the job summary. */
export declare function jobSummary(body: string): boolean;
