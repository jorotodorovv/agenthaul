// Plain SSH hosts as machines: Oracle Cloud, Google Cloud VMs, a home server, exe.dev,
// Codespaces (through your SSH config) - anything you can `ssh` into without a password.
//
// Hosts are always on. A persistent spec names one host (`persistent: { name: "user@host" }`) and
// agenthaul's on-machine queue shares it. An ephemeral spec claims any free host in the pool
// with an atomic mkdir on the host itself, so laptops and CI share the pool safely; "deleting"
// it kills the processes the claim started and frees the host, keeping its disk (and caches).
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { z } from "zod";
import { getProviderCapabilities } from "../capabilities.js";
import { DEFAULT_EPHEMERAL_LIFETIME_MINUTES } from "../core/machine.js";
import {
  ProviderError,
  type ExecResult,
  type ListedMachine,
  type MachineInfo,
  type Provider,
  type ProviderReachability,
} from "../core/provider.js";
import { errorMessage, tryParseJson } from "../core/json.js";
import { log } from "../core/log.js";
import { quote as q } from "../core/shell.js";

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

const LegacyClaimMetaSchema = z.object({
  legacy: z.literal(true),
  mtime: z.number().optional(),
});

const StructuredClaimMetaSchema = z.object({
  token: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  createdAt: z.string().optional(),
  expiresAt: z.string().optional(),
  lifetimeMinutes: z.number().optional(),
});

const SshClaimMetaSchema = z.union([LegacyClaimMetaSchema, StructuredClaimMetaSchema]);

/** Parse a host's claim metadata JSON (or legacy mtime marker) into ListedMachine fields. */
export function parseClaimMeta(raw: string): { labels: Record<string, string>; createdAt?: string; expiresAt?: string } {
  const parsed = tryParseJson(raw.trim(), SshClaimMetaSchema);
  if (parsed) {
    if ("legacy" in parsed) {
      const createdAt = parsed.mtime !== undefined && parsed.mtime > 0 ? new Date(parsed.mtime * 1000).toISOString() : undefined;
      return { labels: { agenthaul: "ssh-claim" }, ...(createdAt ? { createdAt } : {}) };
    }
    const labels = parsed.labels ? { ...parsed.labels } : {};
    return {
      labels,
      ...(parsed.createdAt ? { createdAt: parsed.createdAt } : {}),
      ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}),
    };
  }
  return { labels: { agenthaul: "ssh-claim" } };
}

const NAME = "ssh";
const fail = (message: string, code: ProviderError["code"], cause?: unknown) => new ProviderError(message, code, NAME, { cause });

export const hostId = (h: SshHost) => `${h.user ? `${h.user}@` : ""}${h.host}:${h.port ?? 22}`;

/** Whether `name` refers to host `h`: its id, `user@host`, or `host`. */
export const hostMatches = (h: SshHost, name: string) =>
  name === hostId(h) || name === h.host || (h.user !== undefined && name === `${h.user}@${h.host}`);

export function ssh(options: SshOptions): Provider {
  if (!options.hosts.length) throw fail("ssh() needs at least one host", "invalid");
  const state = options.stateDir ? q(options.stateDir) : '"$HOME/.agenthaul/ssh"';
  const claim = `${state}/claim`;
  const control = join(tmpdir(), `agenthaul-ssh-${process.getuid?.() ?? "u"}`);
  mkdirSync(control, { recursive: true, mode: 0o700 });
  const hosts = new Map(options.hosts.map((h) => [hostId(h), h]));
  const checking = options.hostKeyChecking ?? "accept-new";

  function hostOf(id: string) {
    const h = hosts.get(id);
    if (!h) throw fail(`No host ${id} in this pool`, "not_found");
    return h;
  }

  /** One ssh round trip over a shared (multiplexed) connection. Never throws for a non-zero exit. */
  function run(
    h: SshHost,
    command: string,
    io: { stdin?: Uint8Array; signal?: AbortSignal } = {},
  ): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
    const args = [
      "-p", String(h.port ?? 22),
      ...(h.identityFile ? ["-i", h.identityFile] : []),
      "-o", "BatchMode=yes",
      "-o", `StrictHostKeyChecking=${checking}`,
      ...(checking === "no" ? ["-o", "UserKnownHostsFile=/dev/null"] : []),
      "-o", "LogLevel=ERROR",
      "-o", "ControlMaster=auto",
      "-o", `ControlPath=${control}/%C`,
      "-o", "ControlPersist=120",
      "-o", "ServerAliveInterval=30",
      ...(options.sshArgs ?? []),
      h.user ? `${h.user}@${h.host}` : h.host,
      "--",
      command,
    ];
    return new Promise((resolve, reject) => {
      const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], signal: io.signal });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (b: Buffer) => out.push(b));
      child.stderr.on("data", (b: Buffer) => err.push(b));
      child.on("error", (e) =>
        e.name === "AbortError"
          ? resolve({ code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(err) })
          : reject(fail(`ssh failed: ${e.message}`, "unavailable", e)),
      );
      child.on("close", (code) => {
        // 255 is ssh's own failure (connection, auth, host key), not the remote command's.
        if (code === 255) return reject(fail(`ssh to ${hostId(h)} failed: ${Buffer.concat(err).toString().trim()}`, "unavailable"));
        resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(io.stdin ?? "");
    });
  }

  return {
    name: NAME,
    capabilities: getProviderCapabilities({ name: NAME }),
    maxExecMs: 24 * 3600_000,

    async create(input) {
      const token = randomUUID();
      const nowMs = Date.now();
      const lifetimeMinutes =
        input.lifetimeMinutes !== undefined && Number.isFinite(input.lifetimeMinutes) && input.lifetimeMinutes > 0
          ? input.lifetimeMinutes
          : DEFAULT_EPHEMERAL_LIFETIME_MINUTES;
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + Math.round(lifetimeMinutes * 60_000)).toISOString();
      const meta = JSON.stringify({
        token,
        labels: input.labels,
        createdAt,
        expiresAt,
        lifetimeMinutes,
      });
      for (const [id, h] of hosts) {
        let r;
        try {
          r = await run(
            h,
            `mkdir -p ${state} && mkdir ${claim} 2>/dev/null || exit 9; ` +
              `{ printf '%s\\n' ${q(token)} > ${claim}/token && printf '%s\\n' ${q(meta)} > ${claim}/meta.json; } || { rm -rf ${claim}; exit 1; }`,
          );
        } catch (error) {
          // An unreachable host is skipped; the next one may be up.
          if (error instanceof ProviderError && error.code === "unavailable") continue;
          throw error;
        }
        if (r.code === 9) continue; // Someone else holds this host.
        if (r.code !== 0) throw fail(`Could not claim ${id}: ${r.stderr.toString().trim()}`, "provider");
        return id;
      }
      throw fail("Every host in the pool is in use or unreachable", "quota");
    },

    async lookup({ id, name }): Promise<MachineInfo> {
      const h = id ? hosts.get(id) : options.hosts.find((x) => hostMatches(x, name ?? ""));
      if (!h) throw fail(`No host ${id ?? name} in this pool`, "not_found");
      await run(h, "true");
      return { id: hostId(h), state: "running" };
    },

    async wake() {},

    async exec(id, script, { timeoutMs }): Promise<ExecResult> {
      const h = hostOf(id);
      const pidfile = `/tmp/.agenthaul-exec-${randomUUID()}.pid`;
      // Processes started under a claim carry its token, so releasing the claim can kill them.
      // A new session per command, so a timeout kills its whole process group.
      const command =
        `t=$(cat ${claim}/token 2>/dev/null) && export AGENTHAUL_SANDBOX="$t"; ` +
        `setsid -w bash -c 'echo $$ > "$1"; eval "$2"' _ ${q(pidfile)} ${q(script)} </dev/null; ` +
        `rc=$?; rm -f ${q(pidfile)}; exit $rc`;
      const local = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void run(h, `p=$(cat ${q(pidfile)} 2>/dev/null) && kill -9 -- -$p 2>/dev/null; rm -f ${q(pidfile)}; true`)
          .catch(() => undefined)
          .finally(() => local.abort());
      }, timeoutMs);
      try {
        const r = await run(h, command, { signal: local.signal });
        return { code: timedOut ? null : r.code, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut };
      } finally {
        clearTimeout(timer);
      }
    },

    async write(id, path, data) {
      const r = await run(hostOf(id), `mkdir -p -- ${q(posix.dirname(path))} && cat > ${q(path)}`, { stdin: data });
      if (r.code !== 0) throw fail(`Could not write ${path}: ${r.stderr.toString().trim()}`, "provider");
    },

    async read(id, path) {
      const r = await run(hostOf(id), `[ -f ${q(path)} ] || exit 3; cat -- ${q(path)}`);
      if (r.code === 3) throw fail(`No such file: ${path}`, "not_found");
      if (r.code !== 0) throw fail(`Could not read ${path}: ${r.stderr.toString().trim()}`, "provider");
      return new Uint8Array(r.stdout);
    },

    async destroy(id) {
      const h = hosts.get(id);
      if (!h) return;
      // Kill only the processes this claim started (tagged by its token), then free the host.
      await run(
        h,
        `[ -d ${claim} ] || exit 0; ` +
          `if t=$(cat ${claim}/token 2>/dev/null) && [ -n "$t" ]; then ` +
          `for p in /proc/[0-9]*; do grep -qz "AGENTHAUL_SANDBOX=$t" $p/environ 2>/dev/null && kill -9 \${p#/proc/} 2>/dev/null; done; ` +
          `fi; rm -rf ${claim}; true`,
      );
    },

    async list(): Promise<ListedMachine[]> {
      const entries = await Promise.all(
        [...hosts.entries()].map(async ([id, h]): Promise<ListedMachine | undefined> => {
          let r;
          try {
            r = await run(
              h,
              `[ -d ${claim} ] || exit 3; ` +
                `if [ -f ${claim}/meta.json ]; then cat -- ${claim}/meta.json; ` +
                `else printf '{"legacy":true,"mtime":%s}\\n' "$(stat -c %Y ${claim} 2>/dev/null || echo 0)"; fi`,
            );
          } catch (error) {
            if (error instanceof ProviderError && error.code === "unavailable") {
              log(`Skipping unreachable SSH host ${id}: ${error.message}`);
              return undefined;
            }
            throw error;
          }
          if (r.code === 3) return undefined;
          if (r.code !== 0) throw fail(`Could not inspect claim on ${id}: ${r.stderr.toString().trim()}`, "provider");
          const parsed = parseClaimMeta(r.stdout.toString());
          return {
            id,
            name: h.user ? `${h.user}@${h.host}` : h.host,
            state: "running",
            ...parsed,
          };
        }),
      );
      return entries.filter((m): m is ListedMachine => m !== undefined);
    },

    async checkReachability(
      ref?: { id?: string; name?: string },
      probeOptions?: { signal?: AbortSignal },
    ): Promise<ProviderReachability> {
      const signal = probeOptions?.signal;
      const probeHost = async (id: string, h: SshHost): Promise<{ id: string; ok: boolean; error?: string }> => {
        try {
          const r = await run(h, "true", ...(signal ? [{ signal }] : []));
          if (signal?.aborted) return { id, ok: false, error: `ssh to ${id} timed out` };
          if (r.code !== 0) {
            const detail = r.stderr.toString().trim() || `exit ${r.code ?? "null"}`;
            return { id, ok: false, error: `ssh to ${id} failed: ${detail}` };
          }
          return { id, ok: true };
        } catch (error) {
          return { id, ok: false, error: errorMessage(error) };
        }
      };

      if (ref) {
        const h = ref.id ? hosts.get(ref.id) : options.hosts.find((x) => hostMatches(x, ref.name ?? ""));
        if (!h) {
          return { ok: false, error: `No host ${ref.id ?? ref.name ?? "(unknown)"} in this SSH pool` };
        }
        const res = await probeHost(hostId(h), h);
        return res.ok
          ? { ok: true, message: `reachable (${res.id})` }
          : { ok: false, error: res.error ?? `ssh to ${res.id} unreachable` };
      }

      const results = await Promise.all([...hosts.entries()].map(([id, h]) => probeHost(id, h)));
      const reachable = results.filter((r) => r.ok);
      const unreachable = results.filter((r) => !r.ok);
      if (reachable.length === 0) {
        const details = unreachable.map((r) => r.error ?? `${r.id}: unreachable`).join("; ");
        return { ok: false, error: `No SSH host reachable (${details})` };
      }
      const total = results.length;
      const suffix = unreachable.length
        ? `; ${unreachable.length} unreachable (${unreachable.map((r) => r.id).join(", ")})`
        : "";
      return {
        ok: true,
        message: `reachable (${reachable.length}/${total} host${total === 1 ? "" : "s"}${suffix})`,
      };
    },
  };
}
