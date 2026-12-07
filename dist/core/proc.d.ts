export interface LocalResult {
    code: number;
    stdout: Buffer;
    stderr: string;
}
/** Run a local program synchronously with an argument vector (no shell). */
export declare function runLocal(cmd: string, args: readonly string[], options?: {
    cwd?: string;
    input?: Buffer | string;
    env?: NodeJS.ProcessEnv;
}): LocalResult;
/** Run git in `cwd` and return stdout as text; throws on failure unless allowFail. */
export declare function git(cwd: string, args: readonly string[], options?: {
    allowFail?: boolean;
}): string;
/** The repository root containing `cwd`. */
export declare function repoRoot(cwd?: string): string;
