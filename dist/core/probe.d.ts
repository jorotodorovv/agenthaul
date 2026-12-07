import type { Machine } from "./machine.js";
/** What a machine actually offers, measured rather than taken from a provider's docs. */
export interface Capabilities {
    user: string;
    home: string;
    arch: string;
    cpus: number;
    memMiB: number;
    diskFreeGiB: number;
    kvm: "rw" | "present" | "absent";
    sudo: boolean;
    systemd: boolean;
    tools: Record<string, boolean>;
}
export declare const PROBE_TOOLS: readonly ["bash", "tar", "git", "curl", "python3", "flock", "setsid", "bun", "node", "docker"];
export declare const PROBE_SCRIPT: string;
export declare function parseProbe(text: string): Capabilities;
export declare function probe(machine: Machine): Promise<Capabilities>;
