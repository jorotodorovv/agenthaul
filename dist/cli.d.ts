#!/usr/bin/env node
interface Parsed {
    positional: string[];
    flags: Map<string, string[]>;
    rest: string[];
}
/** `--name value` flags (repeatable), positionals, and everything after `--`. Boolean flags take no value. */
export declare function parseArgs(argv: readonly string[], booleans?: readonly string[]): Parsed;
/**
 * The arguments after `prefix` exactly as given, for commands that pass them on (`phone adb`,
 * `phone type`), so `--flags` and `--` reach adb instead of being parsed as agenthaul's own.
 */
export declare function rawAfter(argv: readonly string[], prefix: readonly string[]): string[];
export declare function main(argv: readonly string[]): Promise<number>;
export {};
