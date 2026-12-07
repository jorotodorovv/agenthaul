/** Files that never leave this machine, even when .gitignore misses them. */
export declare const DEFAULT_SECRET_PATTERNS: readonly string[];
/** Files a secret pattern would drop but that are meant to be shared. */
export declare const DEFAULT_ALLOWED: readonly string[];
/** A tiny glob: `*` matches within a path segment, `**` across segments. Patterns without a slash match the basename. */
export declare function globToRegExp(pattern: string): RegExp;
export declare function matches(path: string, patterns: readonly string[]): boolean;
export interface SyncOptions {
    /** Extra patterns to leave out, on top of the secret defaults. */
    exclude?: readonly string[];
    /** Patterns to keep even when a secret pattern matches. */
    allow?: readonly string[];
}
/**
 * The files to upload: tracked and untracked, nothing gitignored (so no node_modules), never local
 * env or key files, and only files that exist (a tracked file deleted in the tree is left out).
 */
export declare function listFiles(root: string, options?: SyncOptions): string[];
/** A gzipped tarball of those files, built by the system tar. */
export declare function tarball(root: string, files: readonly string[]): Buffer;
