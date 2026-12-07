/** Where artifacts (screenshots, recordings, reports) are stored. */
export interface Sink {
  readonly name: string;
  /** Store `data` at `path` (forward slashes, no leading slash) and return a URL to it. */
  put(path: string, data: Uint8Array, contentType: string): Promise<{ url: string }>;
}

export function contentTypeOf(file: string): string {
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  return (
    {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      mp4: "video/mp4",
      webm: "video/webm",
      json: "application/json",
      txt: "text/plain; charset=utf-8",
      log: "text/plain; charset=utf-8",
      html: "text/html; charset=utf-8",
      xml: "application/xml",
      apk: "application/vnd.android.package-archive",
    } as Record<string, string>
  )[ext] ?? "application/octet-stream";
}

/** Paths are joined with slashes and stripped of anything that could climb out of the prefix. */
export function safePath(...parts: string[]): string {
  return parts
    .flatMap((p) => p.split("/"))
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => s.replace(/[^A-Za-z0-9._@+-]/g, "_"))
    .join("/");
}
