import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { findGitRootFast, git } from "../shared/sdk/git.js";

export * from "../shared/sdk/git.js";

/** The repository root containing `cwd`. */
export function repoRoot(cwd: string = process.cwd()): string {
  const root = findGitRootFast(cwd) ?? git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true }).trim();
  if (!root) throw new Error(`${cwd} is not inside a git repository.`);
  return root;
}

/**
 * Resolve the main worktree root and all existing registered worktrees for `root`.
 * Verifies `root` appears in the common dir's worktree list so an untrusted directory
 * with a spoofed `.git` file cannot inherit trust or module resolution from another repo.
 */
export function gitWorktreeInfo(root: string): { main: string; worktrees: Set<string> } {
  let canonical = root;
  try {
    canonical = realpathSync(root);
  } catch {
    return { main: root, worktrees: new Set([root]) };
  }
  const common = git(canonical, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim();
  if (!common) return { main: canonical, worktrees: new Set([canonical]) };
  let commonDir: string;
  try {
    commonDir = realpathSync(isAbsolute(common) ? common : resolve(canonical, common));
  } catch {
    return { main: canonical, worktrees: new Set([canonical]) };
  }
  const lines = git(commonDir, ["worktree", "list", "--porcelain"], { allowFail: true }).split(/\r?\n/);
  let main: string | undefined;
  const worktrees = new Set<string>();
  for (const line of lines) {
    if (!line.startsWith("worktree ")) continue;
    const raw = line.slice("worktree ".length);
    if (!main) {
      try {
        main = realpathSync(raw);
      } catch {
        return { main: canonical, worktrees: new Set([canonical]) };
      }
    }
    try {
      worktrees.add(realpathSync(raw));
    } catch {
      // Ignore stale worktree entries whose directories were deleted.
    }
  }
  if (!main || !worktrees.has(canonical)) {
    return { main: canonical, worktrees: new Set([canonical]) };
  }
  return { main, worktrees };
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
