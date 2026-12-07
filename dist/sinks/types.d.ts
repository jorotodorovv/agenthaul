/** Where artifacts (screenshots, recordings, reports) are stored. */
export interface Sink {
    readonly name: string;
    /** Store `data` at `path` (forward slashes, no leading slash) and return a URL to it. */
    put(path: string, data: Uint8Array, contentType: string): Promise<{
        url: string;
    }>;
}
export declare function contentTypeOf(file: string): string;
/** Paths are joined with slashes and stripped of anything that could climb out of the prefix. */
export declare function safePath(...parts: string[]): string;
