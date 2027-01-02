import type { Provider } from "./provider.js";

/** Where a job's machine comes from. */
export type MachineSpec<P = Provider> = EphemeralSpec<P> | PersistentSpec<P>;

/** A fresh machine per run, deleted when the run ends (or when its lifetime runs out). */
export interface EphemeralSpec<P = Provider> {
  provider: P;
  /** Snapshot, template or image to boot from (provider-specific id or slug). */
  from?: string;
  /** Hard lifetime, enforced by the provider, so a crashed run still cleans up. */
  lifetimeMinutes?: number;
  labels?: Record<string, string>;
}

/** One long-lived machine whose disk keeps caches warm; parallel runs queue for it. */
export interface PersistentSpec<P = Provider> {
  provider: P;
  persistent: {
    /** The provider's machine id. */
    id?: string;
    /** The machine's name (Instabox name, Freestyle slug, or an SSH host from the pool). */
    name?: string;
  };
  /** Queue parallel runs so only one uses the machine at a time. Default true. */
  queue?: boolean;
  /**
   * Maximum FIFO queue depth (active holder + waiting tickets) tolerated before spilling over
   * to the next fallback spec. Only applies when fallback specs are configured.
   */
  maxQueueDepth?: number;
}

export interface JobLeaseFence {
  name: string;
  token: string;
}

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
  /** Abort polling and kill the remote job process group early. */
  signal?: AbortSignal;
  /** Optional machine queue lease that fences the remote job so expiry/reassignment stops it. */
  lease?: JobLeaseFence;
  /** Called if cancellation happened while remote start was still in flight and could not be confirmed stopped. */
  onUncleanAbort?: () => void;
}

export interface JobResult {
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** Public machine operations available to configuration callbacks. */
export interface Machine {
  readonly provider: Provider;
  readonly id: string;
  readonly owned: boolean;
  readonly woke: boolean;
  readonly startedAt: Date;
  readonly spec: MachineSpec | undefined;
  sh(script: string, options?: ShOptions): Promise<ShResult>;
  must(script: string, options?: ShOptions): Promise<string>;
  job(script: string, options?: JobOptions): Promise<JobResult>;
  write(path: string, data: Uint8Array | string): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  home(): Promise<string>;
  close(): Promise<void>;
  destroy(): Promise<void>;
}
