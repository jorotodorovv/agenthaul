import type { Machine } from "./machine.js";
import { type SyncOptions } from "./sync.js";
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
export declare function repoName(root: string): string;
/**
 * Upload the working tree (see listFiles) into a fresh `~/.agenthaul/work/<repo>` on the machine.
 * One directory per repository (not per worktree), so projects share a machine without filling its disk.
 */
export declare function uploadTree(machine: Machine, root: string, sync?: SyncOptions): Promise<Workspace>;
