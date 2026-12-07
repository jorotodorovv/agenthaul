export interface GitHubOptions {
    /** `owner/name`. Default: the `origin` remote of the current repository. */
    repo?: string;
    /** Default: GITHUB_TOKEN, else GH_TOKEN, else `gh auth token`. */
    token?: string;
    /** Default: https://api.github.com (or GITHUB_API_URL). */
    apiUrl?: string;
    fetch?: typeof fetch;
}
export declare function repoFromRemote(url: string): string | undefined;
export declare function detectRepo(cwd?: string): string;
export declare function detectToken(): string;
export declare class GitHub {
    #private;
    readonly repo: string;
    constructor(options?: GitHubOptions);
    /** Call the REST API; `path` may contain `{repo}`. Returns parsed JSON, or undefined for 404 when allow404. */
    request<T = Record<string, unknown>>(method: string, path: string, body?: unknown, options?: {
        allow404?: boolean;
    }): Promise<T | undefined>;
}
