import type { Provider } from "./provider.js";
/** Where a job's machine comes from. */
export type MachineSpec = EphemeralSpec | PersistentSpec;
/** A fresh machine per run, deleted when the run ends (or when its lifetime runs out). */
export interface EphemeralSpec {
    provider: Provider;
    /** Snapshot, template or image to boot from (provider-specific id or slug). */
    from?: string;
    /** Hard lifetime, enforced by the provider, so a crashed run still cleans up. */
    lifetimeMinutes?: number;
    labels?: Record<string, string>;
}
/** One long-lived machine whose disk keeps caches warm; parallel runs queue for it. */
export interface PersistentSpec {
    provider: Provider;
    persistent: {
        /** The provider's machine id. */
        id?: string;
        /** The machine's name (Instabox name, Freestyle slug, or an SSH host from the pool). */
        name?: string;
    };
    /** Queue parallel runs so only one uses the machine at a time. Default true. */
    queue?: boolean;
}
export declare const isPersistent: (spec: MachineSpec) => spec is PersistentSpec;
export interface ShOptions {
    env?: Record<string, string>;
    /** Directory to run in. Default: the remote user's home. */
    cwd?: string;
    timeoutMs?: number;
}
export interface ShResult {
    ok: boolean;
    code: number | null;
    stdout: string;
    stderr: string;
    output: string;
    timedOut: boolean;
}
export interface JobOptions extends ShOptions {
    /** Called for every line of stdout and stderr as it arrives. */
    onLine?: (line: string) => void;
    /** A readable prefix for the job's id on the machine. */
    name?: string;
}
export interface JobResult {
    code: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
}
/** A machine from any provider, with bash-first helpers that work the same everywhere. */
export declare class Machine {
    #private;
    readonly provider: Provider;
    readonly id: string;
    /** True when this run created the machine and should delete it at the end. */
    readonly owned: boolean;
    constructor(provider: Provider, id: string, 
    /** True when this run created the machine and should delete it at the end. */
    owned: boolean);
    /**
     * Run a bash script and collect its output. Scripts that may run longer than the provider's
     * per-command cap run as a detached job, transparently.
     */
    sh(script: string, options?: ShOptions): Promise<ShResult>;
    /** Like sh, but throws with the output when the script fails; returns stdout. */
    must(script: string, options?: ShOptions): Promise<string>;
    /**
     * A long script as a detached job (see jobs.ts): survives per-command caps and dropped
     * connections, streams its lines to onLine, and is killed with its whole process group when
     * it runs past timeoutMs.
     */
    job(script: string, options?: JobOptions): Promise<JobResult>;
    write(path: string, data: Uint8Array | string): Promise<void>;
    read(path: string): Promise<Uint8Array>;
    /** The remote user's home directory. */
    home(): Promise<string>;
    /** Let go of the machine without deleting it (it keeps running). */
    close(): Promise<void>;
    /** Delete the machine (a static SSH host is released instead). */
    destroy(): Promise<void>;
}
/** Get the machine a spec describes: boot a fresh one, or wake and attach to the persistent one. */
export declare function acquire(spec: MachineSpec, purpose: string): Promise<Machine>;
/** Attach to a machine by id (e.g. a phone booted by an earlier `phone up`). */
export declare function attach(provider: Provider, id: string): Promise<Machine>;
