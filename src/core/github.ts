import type { z } from "zod";
import { parseJson } from "./json.js";
import { git, runLocal } from "./proc.js";

export interface GitHubOptions {
  /** `owner/name`. Default: the `origin` remote of the current repository. */
  repo?: string;
  /** Default: GITHUB_TOKEN, else GH_TOKEN, else `gh auth token`. */
  token?: string;
  /** Default: https://api.github.com (or GITHUB_API_URL). */
  apiUrl?: string;
  fetch?: typeof fetch;
}

export function repoFromRemote(url: string): string | undefined {
  const m = url.trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

function detectRepo(cwd: string = process.cwd()): string {
  const fromEnv = process.env.GITHUB_REPOSITORY;
  if (fromEnv) return fromEnv;
  const repo = repoFromRemote(git(cwd, ["remote", "get-url", "origin"], { allowFail: true }));
  if (!repo) throw new Error("Could not tell the GitHub repository from the origin remote; pass repo: 'owner/name'.");
  return repo;
}

function detectToken(): string {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) return token;
  try {
    const r = runLocal("gh", ["auth", "token"]);
    if (r.code === 0 && r.stdout.toString().trim()) return r.stdout.toString().trim();
  } catch {
    // gh is not installed.
  }
  throw new Error("No GitHub token: set GITHUB_TOKEN (or GH_TOKEN), or sign in with `gh auth login`.");
}

export class GitHub {
  readonly repo: string;
  readonly #token: () => string;
  readonly #api: string;
  readonly #fetch: typeof fetch;

  constructor(options: GitHubOptions = {}) {
    this.repo = options.repo ?? detectRepo();
    let cached = options.token;
    this.#token = () => (cached ??= detectToken());
    this.#api = (options.apiUrl ?? process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  /** Call the REST API; `path` may contain `{repo}`. Returns parsed JSON, or undefined for 404 when allow404. */
  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    options: { allow404?: boolean; schema?: z.ZodType<T> } = {},
  ): Promise<T | undefined> {
    const res = await this.#fetch(`${this.#api}${path.replace("{repo}", this.repo)}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#token()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "agenthaul",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 404 && options.allow404) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`GitHub ${method} ${path.replace("{repo}", this.repo)} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    if (res.status === 204) return undefined;
    if (options.schema) {
      return parseJson(await res.text(), options.schema, `GitHub ${method} ${path}`);
    }
    return (await res.json()) as T;
  }
}
