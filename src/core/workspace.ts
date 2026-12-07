import { basename, dirname, isAbsolute, resolve } from "node:path";
import { git } from "./proc.js";
import type { Machine } from "./machine.js";
import { listFiles, tarball, type SyncOptions } from "./sync.js";
import { quote } from "./shell.js";

export interface Workspace {
  /** Absolute path of the uploaded tree on the machine. */
  dir: string;
  home: string;
  files: number;
  bytes: number;
}

/**
 * The repository's name, the same for all of its git worktrees (the main checkout's directory
 * name), so worktrees share one work directory and one warm node_modules on a shared machine.
 */
export function repoName(root: string): string {
  const common = git(root, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim();
  if (!common) return basename(root);
  return basename(dirname(isAbsolute(common) ? common : resolve(root, common)));
}

/**
 * Upload the working tree (see listFiles) into a fresh `~/.agenthaul/work/<repo>` on the machine.
 * One directory per repository (not per worktree), so projects share a machine without filling its disk.
 */
export async function uploadTree(machine: Machine, root: string, sync?: SyncOptions): Promise<Workspace> {
  const files = listFiles(root, sync);
  const archive = tarball(root, files);
  const home = await machine.home();
  const dir = `${home}/.agenthaul/work/${repoName(root)}`;
  await machine.must('mkdir -p "$HOME/.agenthaul"');
  await machine.write(`${home}/.agenthaul/src.tgz`, archive);
  await machine.must(
    `rm -rf ${quote(dir)} && mkdir -p ${quote(dir)} && tar -xzf "$HOME/.agenthaul/src.tgz" -C ${quote(dir)} && rm -f "$HOME/.agenthaul/src.tgz"`,
    { timeoutMs: 300_000 },
  );
  return { dir, home, files: files.length, bytes: archive.length };
}
