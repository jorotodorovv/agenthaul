export interface InstaboxOptions {
  /** Default: INSTABOX_API_KEY from the environment. */
  apiKey?: string | undefined;
  /** Default: INSTABOX_API_URL, else https://api.instabox.sh. */
  baseUrl?: string | undefined;
  /** Template for new machines when a spec gives no `from` (a snapshot id `sn_...` or a template id). */
  template?: string | undefined;
  /** Base backoff delay in ms for transient retries. Default 500. */
  retryDelayMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

export interface FreestyleOptions {
  /** Default: FREESTYLE_API_KEY from the environment. */
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  /** Snapshot new machines boot from when a spec gives no `from`. Default: Freestyle's `freestyle/ubuntu`. */
  snapshot?: string | undefined;
  /** Linux user commands run as. Default `root`. */
  user?: string;
  /** Pause a machine after this long without network activity. Default: never. */
  idleTimeoutMinutes?: number;
  /** Base backoff delay in ms for transient retries. Default 500. */
  retryDelayMs?: number;
  /** For tests: a client with the parts of the Freestyle SDK this provider uses. */
  client?: FreestyleClient;
}

export interface FreestyleVmData {
  id: string;
  state: string;
  slug?: string | null;
  displayName?: string | null;
  metadata?: Record<string, string>;
  createdAt?: string;
  ttlSeconds?: number | null;
}

/** The slice of the `freestyle` SDK agenthaul uses (so tests can pass a fake). */
export interface FreestyleClient {
  vms: {
    create(options: {
      snapshotId?: string | null;
      ttlSeconds?: number | null;
      idleTimeoutSeconds?: number | null;
      metadata?: Record<string, string>;
      firewall: { rules: { action: "allow"; source: Record<string, never>; destination: { public: true } }[] };
    }): Promise<{ vmId: string }>;
    list(options?: { limit?: number; offset?: number }): Promise<{ vms: FreestyleVmData[]; totalCount?: number }>;
    get(vmIdOrSlug: string): Promise<{ id: string; state: string }>;
    ref(vmIdOrSlug: string): FreestyleVm;
    snapshots: {
      get(snapshotIdOrSlug: string): Promise<{ id: string; displayName?: string | null }>;
      update(snapshotId: string, options: { slug?: string; displayName?: string }): Promise<unknown>;
      delete(snapshotId: string): Promise<void>;
    };
  };
}

export interface FreestyleVm {
  exec(options: { command: string; linuxUser?: string; timeoutMs?: number }): Promise<{
    stdout?: string | null;
    stderr?: string | null;
    statusCode?: number | null;
  }>;
  start(): Promise<unknown>;
  delete(): Promise<void>;
  snapshot(options: { slug?: string; displayName?: string }): Promise<unknown>;
  fs: {
    writeFile(path: string, content: Uint8Array): Promise<void>;
    readFile(path: string): Promise<Uint8Array>;
  };
}

export interface SshHost {
  host: string;
  port?: number;
  /** Default: your SSH config's user for the host, else your login name. */
  user?: string;
  identityFile?: string;
}

export interface SshOptions {
  hosts: SshHost[];
  /**
   * Host key policy. "accept-new" (default) trusts a host on first contact and refuses a changed
   * key afterwards; "yes" needs the key in known_hosts already; "no" checks nothing (test hosts only).
   */
  hostKeyChecking?: "accept-new" | "yes" | "no";
  /** Absolute directory for claim state on each host. Default `$HOME/.agenthaul/ssh`. */
  stateDir?: string;
  /** Extra `ssh` options, e.g. ["-o", "ProxyJump=bastion"]. */
  sshArgs?: string[];
}

export interface ModalOptions {
  /** Modal App name that owns the sandboxes (created if missing). Default `"agenthaul"`. */
  app?: string;
  /** Default container registry image when a spec gives no `from`. Default `"ubuntu:24.04"`. */
  image?: string;
  /** Optional Dockerfile commands layered onto the image via `Image.dockerfileCommands()`. */
  dockerfileCommands?: string[];
  /** Physical CPU core reservation (can be fractional). */
  cpu?: number;
  /** Memory reservation in MiB. */
  memoryMiB?: number;
  /** GPU reservation (e.g. `"T4"`, `"A10G"`, `"H100"`), or a ranked preference list. */
  gpu?: string | string[];
  /** Terminate a sandbox after this many idle minutes to avoid burning credits. */
  idleTimeoutMinutes?: number;
  /** Map of mount path (e.g. `"/cache"`) to Modal Volume name (created if missing). */
  volumes?: Record<string, string>;
  /** Optional Modal environment name (falls back to `MODAL_ENVIRONMENT` / profile). */
  environment?: string;
  /** Optional Modal token ID (falls back to `MODAL_TOKEN_ID` / `~/.modal.toml`). */
  tokenId?: string;
  /** Optional Modal token secret (falls back to `MODAL_TOKEN_SECRET` / `~/.modal.toml`). */
  tokenSecret?: string;
  /** For tests: a client with the slice of the Modal SDK this provider uses. */
  client?: ModalClient;
}

export interface ModalApp {
  readonly appId: string;
  readonly name?: string;
}

export interface ModalVolume {
  readonly volumeId: string;
  readonly name?: string;
}

export interface ModalImage {
  readonly imageId?: string;
  dockerfileCommands(commands: string[]): ModalImage;
}

export interface ModalReadStream {
  readText(): Promise<string>;
  getReader?(): {
    read(): Promise<{ done: boolean; value?: string | undefined }>;
    releaseLock(): void;
  };
}

export interface ModalProcess {
  readonly stdout: ModalReadStream;
  readonly stderr: ModalReadStream;
  wait(): Promise<number>;
}

export interface ModalSandboxFilesystem {
  writeBytes(data: Uint8Array | ArrayBuffer | Buffer, remotePath: string): Promise<void>;
  readBytes(remotePath: string): Promise<Uint8Array>;
}

export interface ModalSandbox {
  readonly sandboxId: string;
  readonly filesystem: ModalSandboxFilesystem;
  exec(
    command: string[],
    params?: {
      mode?: "text" | "binary";
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore";
      timeoutMs?: number;
    },
  ): Promise<ModalProcess>;
  poll(): Promise<number | null>;
  terminate(params?: { wait?: boolean }): Promise<void | number>;
  waitUntilReady?(timeoutMs?: number): Promise<void>;
  getTags(): Promise<Record<string, string>>;
  detach?(): void;
}

/** The slice of the `modal` SDK agenthaul uses (so tests can pass a fake). */
export interface ModalClient {
  apps: {
    fromName(name: string, params?: { createIfMissing?: boolean }): Promise<ModalApp>;
  };
  images: {
    fromId(imageId: string): Promise<ModalImage>;
    fromRegistry(tag: string): ModalImage;
  };
  volumes: {
    fromName(name: string, params?: { createIfMissing?: boolean }): Promise<ModalVolume>;
  };
  sandboxes: {
    create(
      app: ModalApp,
      image: ModalImage,
      params?: {
        cpu?: number;
        memoryMiB?: number;
        gpu?: string | string[];
        timeoutMs?: number;
        idleTimeoutMs?: number;
        volumes?: Record<string, ModalVolume>;
        tags?: Record<string, string>;
      },
    ): Promise<ModalSandbox>;
    fromId(sandboxId: string): Promise<ModalSandbox>;
    fromName(appName: string, name: string, params?: { includeTerminated?: boolean }): Promise<ModalSandbox>;
    list(params?: { appId?: string; tags?: Record<string, string> }): AsyncIterable<ModalSandbox>;
  };
}

export interface CommandResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface CommandOptions {
  stdin?: Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Injectable command runner for tests (runs `gh`, `ssh`, `git`). */
export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export interface CodespacesOptions {
  /** Repository (`owner/repo`). If omitted on `create`, detected from `git remote get-url origin`. */
  repo?: string | undefined;
  /** Branch to create new codespaces on. */
  branch?: string | undefined;
  /** Hardware machine type slug (e.g. `basicLinux32gb`, `standardLinux32gb`). */
  machine?: string;
  /** Path to `devcontainer.json` to use on `create`. */
  devcontainerPath?: string;
  /** Region (`EastUs`, `WestEurope`, `WestUs2`, `SouthEastAsia`). Auto-selected when omitted. */
  location?: string;
  /**
   * Inactivity timeout in minutes before GitHub stops the codespace (clamped to 5..240).
   * Default: 15 (conserves the free-tier 120 core-hours/month).
   */
  idleTimeoutMinutes?: number;
  /**
   * Hours after stopping before GitHub automatically deletes an ephemeral codespace (0..720).
   * Default: 0 (deleted immediately when stopped or timed out, conserving the 15 GB-month quota).
   */
  retentionPeriodHours?: number;
  /** Extra `ssh` options passed on every SSH invocation, e.g. `["-i", "~/.ssh/id_ed25519"]`. */
  sshArgs?: string[];
  /** Path to the `gh` binary. Default: `"gh"`. */
  ghBin?: string;
  /** Path to the `ssh` binary. Default: `"ssh"`. */
  sshBin?: string;
  /** Poll interval in ms while waiting for a codespace to become Available / SSH-ready. Default: 3000. */
  pollIntervalMs?: number;
  /** Readiness timeout in ms for `create` and `wake`. Default: 10 minutes. */
  readyTimeoutMs?: number;
  /** Directory for SSH ControlMaster sockets and per-codespace SSH configs. */
  controlDir?: string;
  /** For tests: replaces spawning `gh`, `ssh`, and `git`. */
  run?: CommandRunner;
}
