// GitHub Codespaces as machines, driven through the user's existing `gh` CLI login and
// multiplexed OpenSSH (`gh codespace ssh --config` + ControlMaster). Zero extra runtime
// dependencies: `gh` handles auth, creation, wake and deletion; OpenSSH handles fast,
// binary-safe command execution and file transfer.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { getProviderCapabilities } from "../capabilities.js";
import { errorMessage } from "../core/json.js";
import { CREATE_ID_LABEL, CREATE_SUFFIX_LABEL, createIdSuffix, DEFAULT_EPHEMERAL_LIFETIME_MINUTES } from "../core/machine.js";
import {
  ProviderError,
  type CreateInput,
  type ExecResult,
  type ListedMachine,
  type MachineInfo,
  type MachineState,
  type Provider,
} from "../core/provider.js";
import { log, sleep } from "../core/log.js";
import { quote as q } from "../core/shell.js";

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

interface GhCodespaceRecord {
  name: string;
  displayName?: string;
  state: string;
  createdAt?: string;
  repository?: string;
}

interface SshTarget {
  host: string;
  configPath: string;
}

const NAME = "codespaces";
const DEFAULT_IDLE_TIMEOUT_MINUTES = 15;
const DEFAULT_RETENTION_PERIOD_HOURS = 0;
const MIN_IDLE_TIMEOUT_MINUTES = 5;
const MAX_IDLE_TIMEOUT_MINUTES = 240;
const MAX_RETENTION_PERIOD_HOURS = 720;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_READY_TIMEOUT_MS = 10 * 60_000;
const MAX_DISPLAY_NAME_LENGTH = 48;
const LIST_JSON_FIELDS = "name,displayName,state,createdAt,repository";

const fail = (message: string, code: ProviderError["code"], cause?: unknown) =>
  new ProviderError(message, code, NAME, { cause });

/** Map a GitHub Codespaces API state string to agenthaul's `MachineState`. */
export function stateOf(state: string): MachineState {
  switch (state.toLowerCase()) {
    case "available":
      return "running";
    case "starting":
    case "queued":
    case "provisioning":
    case "rebuilding":
    case "updating":
    case "created":
    case "awaiting":
    case "exporting":
      return "starting";
    default:
      return "stopped";
  }
}

const isDeletedState = (state: string) => state.toLowerCase() === "deleted";
const isFailedState = (state: string) => state.toLowerCase() === "failed";

/** Parse `owner/repo` out of an HTTPS or SSH git remote URL. */
export function parseGitHubRepo(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return undefined;
  // SCP-style: git@github.com:owner/repo(.git)
  const scp = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (scp) return scp[1];
  // URL-style: https://github.com/owner/repo(.git), ssh://git@github.com(:22)/owner/repo(.git)
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").split("/");
    if (segments.length === 2 && segments[0] && segments[1]) return `${segments[0]}/${segments[1]}`;
  } catch {
    // Not a URL.
  }
  return undefined;
}

const isValidRepo = (repo: string) => /^[^/\s]+\/[^/\s]+$/.test(repo);

/**
 * Build a GitHub Codespaces display name (<= 48 chars) that carries agenthaul's purpose
 * and optional lifetime so `list()` and `agenthaul reap` can identify ephemeral codespaces.
 */
export function buildDisplayName(
  labels: Record<string, string>,
  lifetimeMinutes?: number,
  suffix: string = randomBytes(2).toString("hex"),
): string {
  const rawPurpose = (labels.agenthaul || "run").replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^-+|-+$/g, "") || "run";
  const cleanSuffix = suffix.toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 8) || "0000";
  const lifePart =
    lifetimeMinutes !== undefined && Number.isFinite(lifetimeMinutes) && lifetimeMinutes > 0
      ? `-${Math.round(lifetimeMinutes)}m`
      : "";
  const prefix = "agenthaul-";
  const tail = `${lifePart}-${cleanSuffix}`;
  const maxPurpose = Math.max(1, MAX_DISPLAY_NAME_LENGTH - prefix.length - tail.length);
  const purpose = rawPurpose.slice(0, maxPurpose).replace(/-+$/g, "") || "run";
  return `${prefix}${purpose}${tail}`;
}

/** Extract agenthaul labels and optional lifetime from a codespace display name. */
export function parseDisplayName(displayName: string | undefined): {
  labels: Record<string, string>;
  lifetimeMinutes?: number;
} {
  if (!displayName) return { labels: {} };
  const withLifetime = /^agenthaul-([A-Za-z0-9_.-]+)-(\d+)m-([0-9a-f]{4,8})$/.exec(displayName);
  if (withLifetime?.[1] && withLifetime[2] && withLifetime[3]) {
    const purpose = withLifetime[1];
    const lifetimeMinutes = Number(withLifetime[2]);
    return {
      labels: {
        agenthaul: purpose,
        agenthaul_lifetime_minutes: String(lifetimeMinutes),
        [CREATE_SUFFIX_LABEL]: withLifetime[3],
      },
      lifetimeMinutes,
    };
  }
  const withoutLifetime = /^agenthaul-([A-Za-z0-9_.-]+)-([0-9a-f]{4,8})$/.exec(displayName);
  if (withoutLifetime?.[1] && withoutLifetime[2]) {
    return {
      labels: {
        agenthaul: withoutLifetime[1],
        [CREATE_SUFFIX_LABEL]: withoutLifetime[2],
      },
    };
  }
  return { labels: {} };
}

/** Parse the OpenSSH config stanza emitted by `gh codespace ssh --config -c <id>`. */
export function parseSshConfig(configText: string, codespaceId: string): { host: string; config: string } {
  const blocks: { host: string; text: string }[] = [];
  let currentHost: string | undefined;
  let currentLines: string[] = [];
  const flush = () => {
    if (currentHost) blocks.push({ host: currentHost, text: currentLines.join("\n").trimEnd() + "\n" });
    currentHost = undefined;
    currentLines = [];
  };
  for (const line of configText.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^\s*Host\s+(\S+)/i.exec(line);
    if (match?.[1]) {
      flush();
      currentHost = match[1];
      currentLines.push(line);
    } else if (currentHost) {
      currentLines.push(line);
    }
  }
  flush();

  const hit =
    blocks.find(
      (b) =>
        b.host === `cs.${codespaceId}` ||
        b.host.startsWith(`cs.${codespaceId}.`) ||
        b.text.includes(`-c ${codespaceId}`) ||
        b.text.includes(`--codespace ${codespaceId}`),
    ) ?? blocks[0];
  if (!hit) throw fail(`gh codespace ssh --config returned no Host entry for ${codespaceId}`, "unavailable");
  return { host: hit.host, config: hit.text };
}

/** Map a failed `gh` command's output to a typed `ProviderError`. */
export function classifyGhError(action: string, stderr: string, stdout = "", code: number | null = 1): ProviderError {
  const combined = `${stderr}\n${stdout}`.trim();
  const detail = (stderr.trim() || stdout.trim()).slice(0, 400);
  const lower = combined.toLowerCase();
  const kind: ProviderError["code"] =
    /\b(404|not found|no codespace|could not find codespace|does not exist)\b/.test(lower)
      ? "not_found"
      : /\b(429|rate limit|quota|spending limit|limit exceeded|too many requests|maximum number of codespaces|billing)\b/.test(lower)
        ? "quota"
        : /\b(timed out|timeout|deadline exceeded)\b/.test(lower)
          ? "timeout"
          : /\b(400|401|403|422|invalid|bad request|validation failed|not authenticated|gh auth login|unauthorized|forbidden|permission|could not resolve to a repository|unknown flag)\b/.test(
                lower,
              )
            ? "invalid"
            : /\b(500|502|503|504|service unavailable|bad gateway|connection refused|connection reset|no such host|dial tcp|network|enotfound|econnreset|etimedout|temporary failure|could not connect|enoent)\b/.test(
                  lower,
                )
              ? "unavailable"
              : "provider";
  return fail(`gh ${action} failed${code !== null ? ` (exit ${code})` : ""}${detail ? `: ${detail}` : ""}`, kind);
}

/** Default command runner using `node:child_process` `spawn` (no shell). */
function defaultRun(cmd: string, args: readonly string[], options: CommandOptions = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const timeout = options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
    const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout);
    const child = spawn(cmd, [...args], { stdio: ["pipe", "pipe", "pipe"], signal });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => {
      if (e.name === "AbortError" && options.signal?.aborted) {
        return done(() => resolve({ code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
      }
      if (e.name === "AbortError" && timeout?.aborted) {
        return done(() => reject(fail(`${cmd} timed out after ${options.timeoutMs}ms`, "timeout", e)));
      }
      return done(() => reject(fail(`${cmd} failed: ${e.message}`, "unavailable", e)));
    });
    child.on("close", (code) => {
      done(() => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
  });
}

const controlHash = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);

function formatRetentionDuration(hours: number): string {
  if (Number.isInteger(hours)) return `${hours}h`;
  return `${Math.round(hours * 60)}m`;
}

export function codespaces(options: CodespacesOptions = {}): Provider {
  if (options.repo !== undefined && !isValidRepo(options.repo)) {
    throw fail(`Invalid repo "${options.repo}": expected "owner/repo".`, "invalid");
  }
  if (
    options.idleTimeoutMinutes !== undefined &&
    (!Number.isFinite(options.idleTimeoutMinutes) || options.idleTimeoutMinutes <= 0)
  ) {
    throw fail(`Invalid idleTimeoutMinutes "${options.idleTimeoutMinutes}": must be a positive number.`, "invalid");
  }
  if (
    options.retentionPeriodHours !== undefined &&
    (!Number.isFinite(options.retentionPeriodHours) ||
      options.retentionPeriodHours < 0 ||
      options.retentionPeriodHours > MAX_RETENTION_PERIOD_HOURS)
  ) {
    throw fail(
      `Invalid retentionPeriodHours "${options.retentionPeriodHours}": must be between 0 and ${MAX_RETENTION_PERIOD_HOURS}.`,
      "invalid",
    );
  }

  const ghBin = options.ghBin ?? "gh";
  const sshBin = options.sshBin ?? "ssh";
  const runCmd = options.run ?? defaultRun;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const controlDir = options.controlDir ?? join(tmpdir(), `agenthaul-cs-${process.getuid?.() ?? "u"}`);
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });

  const targets = new Map<string, SshTarget>();
  const controlPathOf = (id: string) => join(controlDir, `cs-${controlHash(id)}`);
  const configPathOf = (id: string) => join(controlDir, `cfg-${controlHash(id)}`);

  async function gh(args: readonly string[], action: string, cmdOptions?: CommandOptions): Promise<string> {
    let r: CommandResult;
    try {
      r = await runCmd(ghBin, args, cmdOptions);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw fail(`gh ${action} failed: ${(error as Error).message}`, "unavailable", error);
    }
    if (r.code !== 0) throw classifyGhError(action, r.stderr.toString(), r.stdout.toString(), r.code);
    return r.stdout.toString();
  }

  async function resolveRepo(): Promise<string> {
    if (options.repo) return options.repo;
    let r: CommandResult;
    try {
      r = await runCmd("git", ["remote", "get-url", "origin"], { timeoutMs: 10_000 });
    } catch {
      throw fail("No repository configured: pass `repo` (owner/repo) or run inside a git checkout with an `origin` remote.", "invalid");
    }
    if (r.code !== 0) {
      throw fail("No repository configured: pass `repo` (owner/repo) or run inside a git checkout with an `origin` remote.", "invalid");
    }
    const repo = parseGitHubRepo(r.stdout.toString());
    if (!repo) {
      throw fail(
        `Could not parse owner/repo from git origin URL "${r.stdout.toString().trim()}": pass \`repo\` explicitly.`,
        "invalid",
      );
    }
    return repo;
  }

  async function listRecords(): Promise<GhCodespaceRecord[]> {
    const args = ["codespace", "list", "--json", LIST_JSON_FIELDS, "-L", "200"];
    if (options.repo) args.push("-R", options.repo);
    const out = await gh(args, "codespace list", { timeoutMs: 60_000 });
    let parsed: unknown;
    try {
      parsed = out.trim() ? JSON.parse(out) : [];
    } catch (error) {
      throw fail(`Could not parse gh codespace list output: ${(error as Error).message}`, "provider", error);
    }
    if (!Array.isArray(parsed)) throw fail("gh codespace list returned non-array JSON", "provider");
    return (parsed as GhCodespaceRecord[]).filter((r) => r && typeof r.name === "string" && !isDeletedState(r.state ?? ""));
  }

  async function findRecord(ref: { id?: string; name?: string }): Promise<GhCodespaceRecord> {
    const records = await listRecords();
    const hit = ref.id
      ? records.find((r) => r.name === ref.id)
      : ref.name
        ? records.find((r) => r.name === ref.name || r.displayName === ref.name)
        : undefined;
    if (!hit) throw fail(`No codespace ${ref.id ?? ref.name ?? "(unspecified)"} found`, "not_found");
    return hit;
  }

  async function ensureSshTarget(id: string): Promise<SshTarget> {
    const existing = targets.get(id);
    if (existing) return existing;
    const raw = await gh(["codespace", "ssh", "--config", "-c", id], "codespace ssh --config", { timeoutMs: 60_000 });
    const { host, config } = parseSshConfig(raw, id);
    const configPath = configPathOf(id);
    writeFileSync(configPath, config, { mode: 0o600 });
    const target: SshTarget = { host, configPath };
    targets.set(id, target);
    return target;
  }

  async function closeSsh(id: string): Promise<void> {
    const controlPath = controlPathOf(id);
    const configPath = configPathOf(id);
    const hadTarget = targets.delete(id);
    if (hadTarget || existsSync(controlPath)) {
      await runCmd(sshBin, ["-o", `ControlPath=${controlPath}`, "-O", "exit", "_"], { timeoutMs: 10_000 }).catch(() => undefined);
    }
    try {
      rmSync(configPath, { force: true });
    } catch {
      // Best effort cleanup.
    }
  }

  /** One SSH round trip over the codespace's multiplexed connection. Never throws for a non-zero remote exit. */
  async function runSsh(id: string, command: string, io: CommandOptions = {}): Promise<CommandResult> {
    const target = await ensureSshTarget(id);
    const controlPath = controlPathOf(id);
    const args = [
      "-F",
      target.configPath,
      ...(options.sshArgs ?? []),
      "-o",
      "BatchMode=yes",
      "-o",
      "LogLevel=ERROR",
      "-o",
      "ControlMaster=auto",
      "-o",
      `ControlPath=${controlPath}`,
      "-o",
      "ControlPersist=120",
      "-o",
      "ServerAliveInterval=30",
      target.host,
      "--",
      command,
    ];
    let r: CommandResult;
    try {
      r = await runCmd(sshBin, args, io);
    } catch (error) {
      if (io.signal?.aborted) return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      if (error instanceof ProviderError) throw error;
      throw fail(`ssh to codespace ${id} failed: ${(error as Error).message}`, "unavailable", error);
    }
    if (io.signal?.aborted) return r;
    // 255 is ssh's own transport/auth/relay failure, not the remote command's exit code.
    if (r.code === 255) {
      const stderr = r.stderr.toString().trim();
      const lower = stderr.toLowerCase();
      const code: ProviderError["code"] = /\b(404|not found|no codespace)\b/.test(lower) ? "not_found" : "unavailable";
      throw fail(`ssh to codespace ${id} failed${stderr ? `: ${stderr}` : ""}`, code);
    }
    return r;
  }

  /** Wait until the codespace reports `Available`. */
  async function waitAvailable(id: string, deadline: number): Promise<void> {
    for (;;) {
      const record = await findRecord({ id });
      if (isFailedState(record.state)) {
        throw fail(`Codespace ${id} entered Failed state`, "provider");
      }
      if (stateOf(record.state) === "running") return;
      if (Date.now() >= deadline) {
        throw fail(`Codespace ${id} did not become Available in time (state: ${record.state})`, "timeout");
      }
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** Wait until the codespace accepts an SSH command. */
  async function waitSshReady(id: string, deadline: number): Promise<void> {
    let lastError: unknown;
    for (;;) {
      try {
        const probe = await runSsh(id, "true", { timeoutMs: Math.min(30_000, Math.max(5_000, deadline - Date.now())) });
        if (probe.code === 0) return;
        lastError = fail(`SSH readiness check exited ${probe.code}: ${probe.stderr.toString().trim()}`, "unavailable");
      } catch (error) {
        if (error instanceof ProviderError && error.code === "not_found") throw error;
        lastError = error;
        // Clear cached config in case it was generated before sshd was ready.
        targets.delete(id);
      }
      if (Date.now() >= deadline) {
        const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
        throw fail(`Codespace ${id} did not become SSH-ready in time${detail}`, "timeout", lastError);
      }
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** Wait until the codespace reports `Available` and accepts an SSH command. */
  async function waitReady(id: string, deadline: number): Promise<void> {
    await waitAvailable(id, deadline);
    await waitSshReady(id, deadline);
  }

  async function destroy(id: string): Promise<void> {
    await closeSsh(id);
    try {
      await gh(["codespace", "delete", "-c", id, "--force"], "codespace delete", { timeoutMs: 60_000 });
    } catch (error) {
      if (error instanceof ProviderError && error.code === "not_found") return;
      throw error;
    }
  }

  return {
    name: NAME,
    capabilities: getProviderCapabilities({ name: NAME }),
    // Keep individual exec calls under the default 15-minute idle timeout; longer work automatically
    // uses Machine.job (detached polling), which keeps the codespace active and survives relay blips.
    maxExecMs: 10 * 60_000,

    async create(input: CreateInput): Promise<string> {
      const repo = await resolveRepo();
      const lifetimeMinutes =
        input.lifetimeMinutes !== undefined && Number.isFinite(input.lifetimeMinutes) && input.lifetimeMinutes > 0
          ? input.lifetimeMinutes
          : DEFAULT_EPHEMERAL_LIFETIME_MINUTES;
      const createKey = (input.idempotencyKey ?? input.labels[CREATE_ID_LABEL])?.trim();
      const suffix = createKey ? createIdSuffix(createKey) : undefined;
      const displayName = buildDisplayName(input.labels, lifetimeMinutes, suffix);
      const rawIdle = options.idleTimeoutMinutes ?? DEFAULT_IDLE_TIMEOUT_MINUTES;
      const effectiveIdle = Math.min(rawIdle, Math.round(lifetimeMinutes));
      const idleMinutes = Math.min(MAX_IDLE_TIMEOUT_MINUTES, Math.max(MIN_IDLE_TIMEOUT_MINUTES, Math.round(effectiveIdle)));
      const retentionHours = options.retentionPeriodHours ?? DEFAULT_RETENTION_PERIOD_HOURS;
      const devcontainerPath = input.from ?? options.devcontainerPath;

      const args = [
        "codespace",
        "create",
        "--repo",
        repo,
        "--display-name",
        displayName,
        "--idle-timeout",
        `${idleMinutes}m`,
        "--retention-period",
        formatRetentionDuration(retentionHours),
        "--default-permissions",
      ];
      if (options.branch) args.push("--branch", options.branch);
      if (options.machine) args.push("--machine", options.machine);
      if (devcontainerPath) args.push("--devcontainer-path", devcontainerPath);
      if (options.location) args.push("--location", options.location);

      const deadline = Date.now() + readyTimeoutMs;
      let readyDeadline = deadline;
      log(`Creating codespace ${displayName} for ${repo}...`);
      let id: string;
      try {
        const out = await gh(args, "codespace create", { timeoutMs: readyTimeoutMs });
        const lines = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const parsedId = lines.at(-1);
        if (!parsedId) throw fail("gh codespace create did not return a codespace name", "provider");
        id = parsedId;
      } catch (error) {
        if (error instanceof ProviderError && (error.code === "timeout" || error.code === "unavailable" || error.code === "provider")) {
          let existing: GhCodespaceRecord | undefined;
          try {
            const records = await listRecords();
            existing = records.find((r) => r.displayName === displayName);
          } catch (listError) {
            log(
              `WARNING: gh codespace create failed (${errorMessage(error)}) and lookup for ${displayName} also failed: ${errorMessage(listError)}.`,
            );
          }
          if (existing) {
            log(`Adopted existing codespace ${existing.name} (${displayName}) after ambiguous create failure.`);
            id = existing.name;
            readyDeadline = Math.max(deadline, Date.now() + Math.min(readyTimeoutMs, 60_000));
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }

      try {
        await waitReady(id, readyDeadline);
      } catch (error) {
        try {
          await destroy(id);
        } catch (destroyError) {
          log(
            `WARNING: failed to destroy codespace ${id} (${displayName}) after readiness failure: ${errorMessage(destroyError)}. ` +
              `Run \`agenthaul reap\` to clean it up.`,
          );
        }
        throw error;
      }
      return id;
    },

    async lookup(ref: { id?: string; name?: string }): Promise<MachineInfo> {
      const record = await findRecord(ref);
      return { id: record.name, state: stateOf(record.state) };
    },

    async wake(id: string): Promise<void> {
      const deadline = Date.now() + readyTimeoutMs;
      let record = await findRecord({ id });
      let current = stateOf(record.state);

      if (current === "running") {
        await waitSshReady(id, deadline);
        return;
      }

      // If it is in the middle of shutting down, wait for Shutdown before requesting a start.
      while (record.state.toLowerCase() === "shuttingdown") {
        if (Date.now() >= deadline) {
          throw fail(`Codespace ${id} stayed ShuttingDown past wake timeout`, "timeout");
        }
        await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
        record = await findRecord({ id });
        current = stateOf(record.state);
      }

      if (current === "stopped") {
        try {
          await gh(["api", "--method", "POST", `/user/codespaces/${encodeURIComponent(id)}/start`], "codespace start", {
            timeoutMs: 60_000,
          });
        } catch (error) {
          // If it raced into starting/available, keep waiting; otherwise surface the error.
          if (error instanceof ProviderError && error.code === "not_found") throw error;
          const after = await findRecord({ id }).catch(() => undefined);
          if (!after || stateOf(after.state) === "stopped") throw error;
        }
      }

      await waitReady(id, deadline);
    },

    async exec(id: string, script: string, { timeoutMs }: { timeoutMs: number }): Promise<ExecResult> {
      const pidfile = `/tmp/.agenthaul-exec-${randomUUID()}.pid`;
      const command =
        `setsid -w bash -c 'echo $$ > "$1"; eval "$2"' _ ${q(pidfile)} ${q(script)} </dev/null; ` +
        `rc=$?; rm -f ${q(pidfile)}; exit $rc`;
      const local = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void runSsh(id, `p=$(cat ${q(pidfile)} 2>/dev/null) && kill -9 -- -$p 2>/dev/null; rm -f ${q(pidfile)}; true`, {
          timeoutMs: 5_000,
        })
          .catch(() => undefined)
          .finally(() => local.abort());
      }, timeoutMs);
      try {
        const r = await runSsh(id, command, { signal: local.signal });
        return {
          code: timedOut ? null : r.code,
          stdout: r.stdout.toString(),
          stderr: r.stderr.toString(),
          timedOut,
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async write(id: string, path: string, data: Uint8Array): Promise<void> {
      const r = await runSsh(id, `mkdir -p -- ${q(posix.dirname(path))} && cat > ${q(path)}`, { stdin: data });
      if (r.code !== 0) throw fail(`Could not write ${path}: ${r.stderr.toString().trim()}`, "provider");
    },

    async read(id: string, path: string): Promise<Uint8Array> {
      const r = await runSsh(id, `[ -f ${q(path)} ] || exit 3; cat -- ${q(path)}`);
      if (r.code === 3) throw fail(`No such file: ${path}`, "not_found");
      if (r.code !== 0) throw fail(`Could not read ${path}: ${r.stderr.toString().trim()}`, "provider");
      return new Uint8Array(r.stdout);
    },

    destroy,

    async list(): Promise<ListedMachine[]> {
      const records = await listRecords();
      return records.map((r) => {
        const parsed = parseDisplayName(r.displayName);
        const createdMs = r.createdAt ? Date.parse(r.createdAt) : Number.NaN;
        const expiresAt =
          parsed.lifetimeMinutes !== undefined && Number.isFinite(createdMs)
            ? new Date(createdMs + parsed.lifetimeMinutes * 60_000).toISOString()
            : undefined;
        return {
          id: r.name,
          ...(r.displayName ? { name: r.displayName } : {}),
          state: stateOf(r.state),
          labels: parsed.labels,
          ...(r.createdAt ? { createdAt: r.createdAt } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        };
      });
    },
  };
}
