#!/usr/bin/env node
interface Parsed {
    positional: string[];
    flags: Map<string, string[]>;
    rest: string[];
}
/** `--name value` flags (repeatable), positionals, and everything after `--`. Boolean flags take no value. */
export declare function parseArgs(argv: readonly string[], booleans?: readonly string[]): Parsed;
export declare function main(argv: readonly string[]): Promise<number>;
export {};
