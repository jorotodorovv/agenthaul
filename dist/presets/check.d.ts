import type { CheckConfig, Ctx } from "../config.js";
import type { SyncOptions } from "../core/sync.js";
/** Runs on one shared machine wait in this queue, whatever command they are. */
export declare const MACHINE_QUEUE = "machine";
export interface CheckResult {
    ok: boolean;
    steps: {
        name: string;
        ok: boolean;
        ms: number;
    }[];
    logs: string;
}
/** `~/x` → `<home>/x`, for paths in env values. */
export declare function expandHome(env: Record<string, string>, home: string): Record<string, string>;
export declare function pickSteps(config: CheckConfig, requested: readonly string[]): string[];
export declare function statusLine(name: string, ok: boolean, ms: number): string;
export declare function tail(text: string, lines: number): string[];
/**
 * Run the repo's checks on the check machine: one line per step, the failing log's tail, and a
 * non-zero result when any step fails. Every step runs even when an earlier one fails; a failing
 * setup stops the run.
 */
export declare function runCheck(config: CheckConfig, ctx: Ctx, requested: readonly string[], options?: {
    sync?: SyncOptions;
    logsDir?: string;
}): Promise<CheckResult>;
