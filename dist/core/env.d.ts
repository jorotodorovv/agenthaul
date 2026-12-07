/** Parse a dotenv file's text. Later assignments win; values are never evaluated. */
export declare function parseEnvFile(text: string): Record<string, string>;
/**
 * The .env.local files to read, in order: the checkout's own, then the main checkout's when this
 * is a linked git worktree, so worktrees work without copying secrets around.
 */
export declare function envFiles(root: string): string[];
/**
 * Read a variable from the process environment, else the checkout's .env.local, else the main
 * checkout's. Returns undefined when unset or empty. Never logs the value.
 */
export declare function localEnv(name: string, root: string, env?: NodeJS.ProcessEnv): string | undefined;
/** Like localEnv, but throws a clear error naming where to set it. */
export declare function requireEnv(name: string, root: string): string;
/**
 * For config files: read a variable from the environment or the current checkout's .env.local
 * (falling back to the main checkout's), e.g. `freestyle({ apiKey: fromEnv("FREESTYLE_API_KEY") })`.
 */
export declare function fromEnv(name: string): string | undefined;
