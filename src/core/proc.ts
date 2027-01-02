import { findGitRootFast, git } from "../shared/sdk/git.js";

export * from "../shared/sdk/git.js";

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
