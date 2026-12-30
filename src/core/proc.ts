import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export interface LocalResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Run a local program synchronously with an argument vector (no shell). */
export function runLocal(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string; input?: Buffer | string; env?: NodeJS.ProcessEnv } = {},
): LocalResult {
  const r = spawnSync(cmd, args, {
    cwd: options.cwd,
    input: options.input,
    env: options.env,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr?.toString() ?? "" };
}

/** Run git in `cwd` and return stdout as text; throws on failure unless allowFail. */
export function git(cwd: string, args: readonly string[], options: { allowFail?: boolean } = {}): string {
  const r = runLocal("git", args, { cwd });
  if (r.code !== 0) {
    if (options.allowFail) return "";
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  }
  return r.stdout.toString();
}

/** Fast filesystem walk for the enclosing git worktree root (returns undefined to fall back to `git`). */
export function findGitRootFast(start: string): string | undefined {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES || !existsSync(start)) {
    return undefined;
  }
  let dir: string;
  try {
    dir = realpathSync(start);
  } catch {
    return undefined;
  }
  if (dir.split(sep).includes(".git")) return undefined;
  while (true) {
    const dotGit = join(dir, ".git");
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (st) {
      if (st.isDirectory()) return existsSync(join(dotGit, "HEAD")) ? dir : undefined;
      if (st.isFile()) {
        try {
          if (/^gitdir:\s*\S+/m.test(readFileSync(dotGit, "utf8"))) return dir;
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Resolve a repo's git common dir without spawning `git` in the common case. */
export function gitCommonDir(root: string): string {
  if (!process.env.GIT_DIR && !process.env.GIT_COMMON_DIR) {
    const absRoot = resolve(root);
    const dotGit = join(absRoot, ".git");
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (st?.isDirectory() && existsSync(join(dotGit, "HEAD"))) return dotGit;
    if (st?.isFile()) {
      try {
        const rawDir = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
        if (rawDir) {
          const gitDir = isAbsolute(rawDir) ? rawDir : resolve(absRoot, rawDir);
          const commonFile = join(gitDir, "commondir");
          const relCommon = existsSync(commonFile) ? readFileSync(commonFile, "utf8").trim() : "";
          return relCommon ? (isAbsolute(relCommon) ? relCommon : resolve(gitDir, relCommon)) : gitDir;
        }
      } catch {
        // Fall through to git rev-parse.
      }
    }
  }
  return git(root, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim();
}

/** The repository root containing `cwd`. */
export function repoRoot(cwd: string = process.cwd()): string {
  const root = findGitRootFast(cwd) ?? git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true }).trim();
  if (!root) throw new Error(`${cwd} is not inside a git repository.`);
  return root;
}

/** True when a local OS process with `pid` exists (treats EPERM as alive). */
export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
