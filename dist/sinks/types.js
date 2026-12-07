export function contentTypeOf(file) {
    const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
    return {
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
    }[ext] ?? "application/octet-stream";
}
/** Paths are joined with slashes and stripped of anything that could climb out of the prefix. */
export function safePath(...parts) {
    return parts
        .flatMap((p) => p.split("/"))
        .filter((s) => s && s !== "." && s !== "..")
        .map((s) => s.replace(/[^A-Za-z0-9._@+-]/g, "_"))
        .join("/");
}
//# sourceMappingURL=types.js.map