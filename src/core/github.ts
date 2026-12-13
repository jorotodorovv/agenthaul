import type { z } from "zod";
import { parseJson } from "./json.js";
import { git, runLocal } from "./proc.js";

export interface GitHubOptions {
  /** `owner/name`. Default: the `origin` remote of the current repository. */
  repo?: string | undefined;
  /** Default: GITHUB_TOKEN, else GH_TOKEN, else `gh auth token`. */
  token?: string | undefined;
  /** Default: https://api.github.com (or GITHUB_API_URL). */
  apiUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

export class GitHubHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
    readonly headers?: Headers,
  ) {
    super(message);
    this.name = "GitHubHttpError";
  }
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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class GitHub {
  readonly repo: string;
  readonly #token: () => string;
  readonly #knownToken: () => string | undefined;
  readonly #api: string;
  readonly #fetch: typeof fetch;

  constructor(options: GitHubOptions = {}) {
    this.repo = options.repo ?? detectRepo();
    let cached = options.token?.trim() || undefined;
    this.#token = () => (cached ??= detectToken());
    this.#knownToken = () => cached;
    this.#api = (options.apiUrl ?? process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  #redact(text: string): string {
    const secret = this.#knownToken();
    return secret ? text.split(secret).join("[REDACTED]") : text;
  }

  #resolvePath(path: string): string {
    return path.replace("{repo}", this.repo);
  }

  /** Perform an authenticated REST request and return the raw `Response`. */
  async raw(
    method: string,
    path: string,
    options: { body?: unknown; redirect?: RequestInit["redirect"] } = {},
  ): Promise<Response> {
    const resolved = this.#resolvePath(path);
    return this.#fetch(`${this.#api}${resolved}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#token()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "agenthaul",
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.redirect !== undefined ? { redirect: options.redirect } : {}),
    });
  }

  /** Call the REST API; `path` may contain `{repo}`. Returns parsed JSON, or undefined for 404 when allow404. */
  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    options: { allow404?: boolean; schema?: z.ZodType<T> } = {},
  ): Promise<T | undefined> {
    const resolved = this.#resolvePath(path);
    const res = await this.raw(method, path, body !== undefined ? { body } : {});
    if (res.status === 404 && options.allow404) return undefined;
    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      const safeBody = this.#redact(rawText);
      throw new GitHubHttpError(
        `GitHub ${method} ${resolved} failed (${res.status}): ${safeBody.slice(0, 300)}`,
        res.status,
        safeBody,
        res.headers,
      );
    }
    if (res.status === 204) return undefined;
    const text = await res.text();
    if (options.schema) {
      return parseJson(text, options.schema, `GitHub ${method} ${path}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /**
   * Download binary bytes from a GitHub REST endpoint, handling redirects manually so the
   * GitHub `Authorization` header is never forwarded to external blob storage hosts.
   */
  async download(path: string, options: { maxRedirects?: number } = {}): Promise<Uint8Array> {
    const resolved = this.#resolvePath(path);
    const maxRedirects = options.maxRedirects ?? 5;
    let currentUrl = `${this.#api}${resolved}`;
    let res = await this.raw("GET", path, { redirect: "manual" });

    for (let hops = 0; REDIRECT_STATUSES.has(res.status); hops++) {
      if (hops >= maxRedirects) {
        throw new GitHubHttpError(`GitHub GET ${resolved} exceeded ${maxRedirects} redirects`, res.status, "", res.headers);
      }
      const location = res.headers.get("location");
      if (!location) {
        throw new GitHubHttpError(`GitHub GET ${resolved} returned ${res.status} without a Location header`, res.status, "", res.headers);
      }
      currentUrl = new URL(location, currentUrl).toString();
      res = await this.#fetch(currentUrl, {
        method: "GET",
        headers: { "User-Agent": "agenthaul" },
        redirect: "manual",
      });
    }

    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      const safeBody = this.#redact(rawText);
      throw new GitHubHttpError(
        `GitHub GET ${resolved} failed (${res.status}): ${safeBody.slice(0, 300)}`,
        res.status,
        safeBody,
        res.headers,
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  }
}
