import type { Ctx } from "../config.js";
import { type MachineSpec } from "../core/machine.js";
import type { SyncOptions } from "../core/sync.js";
export interface RunOptions {
    /** The command, run by bash in the uploaded tree. */
    command: string;
    /** Paths or globs (relative to the tree) to copy back after the command, even when it fails. */
    artifacts?: string[];
    /** Local directory for artifacts. Default `./agenthaul-artifacts`. */
    out?: string;
    env?: Record<string, string>;
    timeoutMinutes?: number;
    sync?: SyncOptions;
}
/** `agenthaul run -- <cmd>`: upload the tree, run any command remotely, stream it, pull artifacts back. */
export declare function runRemote(spec: MachineSpec, ctx: Ctx, options: RunOptions): Promise<number>;
