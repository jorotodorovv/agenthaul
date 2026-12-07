import type { Ctx, PhoneConfig } from "../../config.js";
import { type Machine } from "../../core/machine.js";
import { type UiNode } from "./ui.js";
export declare const EXPO_GO = "host.exp.exponent";
export declare function phoneDefaults(config: PhoneConfig): {
    avd: string;
    sdk: string;
    user: string;
    quickBoot: string;
};
/**
 * Run a script as the phone's Linux user (the AVD, Maestro and Expo Go cache live in its home),
 * starting in that user's home, since the caller's directory may be unreadable to it.
 */
export declare function asUser(user: string, script: string): string;
/** A cloud Android phone: an emulator on a KVM-capable machine. */
export declare class Phone {
    readonly machine: Machine;
    readonly config: PhoneConfig;
    readonly ctx: Ctx;
    readonly d: ReturnType<typeof phoneDefaults>;
    constructor(machine: Machine, config: PhoneConfig, ctx: Ctx);
    get adb(): string;
    /** Run adb on the phone with an argument vector; returns stdout. */
    adbRun(args: readonly string[], timeoutMs?: number): Promise<{
        ok: boolean;
        code: number | null;
        stdout: string;
        stderr: string;
        output: string;
    }>;
    /** Start the emulator (Quick Boot snapshot first) and wait until it is booted and online. */
    boot(): Promise<void>;
    /** Install the Expo Go that matches the app's Expo SDK when the phone has another one. */
    ensureExpoGo(): Promise<void>;
    /** Open a URL (exp://, https://, deep link) in Expo Go, or in the default handler when `pkg` is empty. */
    open(url: string, pkg?: string): Promise<void>;
    nodes(): Promise<UiNode[]>;
    /** On-screen labels with tap points; retries once while the UI settles. */
    ui(): Promise<string>;
    /** Tap the nth element with exactly this label, waiting up to ~10 s and dismissing ANR dialogs. */
    tap(label: string, nth?: number): Promise<UiNode>;
    /** Type text into the focused field ("@" goes through KEYCODE_AT, which `input text` cannot type). */
    type(text: string): Promise<void>;
    /** Save a PNG screenshot to `file` on this machine; returns its absolute path. */
    shot(file: string): Promise<string>;
    /** The React Native log, and the lines that match any of `failOn`. */
    logcat(failOn?: readonly string[]): Promise<{
        text: string;
        hits: string[];
    }>;
    /** Run Maestro flows (a file or directory) and copy reports and screenshots back. */
    maestro(target: string | undefined, artifacts?: string): Promise<{
        code: number | null;
        files: string[];
    }>;
}
/**
 * Pack flows for the phone. Inside the flows root the whole root goes, so nested suites keep
 * `../subflows`; elsewhere a directory goes as is, and a single file takes a sibling `subflows/`.
 */
export declare function packFlows(target: string, root: string): {
    tar: Buffer;
    entry: string;
    text: string;
};
/** `phone up`: boot a phone and print nothing but its id to stdout. */
export declare function phoneUp(config: PhoneConfig, ctx: Ctx): Promise<Phone>;
/** Attach to a phone booted earlier. */
export declare function phoneAt(config: PhoneConfig, ctx: Ctx, id: string): Promise<Phone>;
