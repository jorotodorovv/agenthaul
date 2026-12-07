// A provider-layer Provider for plain SSH hosts: Oracle Cloud, Google Cloud VMs, a home server,
// exe.dev, Codespaces (via its SSH config) - anything you can `ssh` into. Static pool: the hosts
// are always on, and each holds one sandbox at a time, claimed with an atomic mkdir on the host
// itself so laptops and CI share the pool safely. Passes provider-layer's conformance suite.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { SandboxError, type ErrorCode, type Provider } from "agenthaul-providers/provider";

type Info = Awaited<ReturnType<Provider["connect"]>>;
type FileInfo = Awaited<ReturnType<Provider["files"]["stat"]>>;
type ExecInput = Parameters<Provider["exec"]>[1];
type Labels = Record<string, string>;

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
  /** Absolute directory for sandbox state on each host. Default `$HOME/.agenthaul/ssh`. */
  stateDir?: string;
  /** Extra `ssh` options, e.g. ["-o", "ProxyJump=bastion"]. */
  sshArgs?: string[];
}

export interface SshNative {
  target: SshHost;
}

interface Meta {
  token: string;
  key?: string;
  labels: Labels;
  env: Record<string, string>;
  createdAt: number;
}

const name = "ssh";
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fail = (message: string, code: ErrorCode, sandboxId?: string, cause?: unknown) =>
  new SandboxError(message, { code, provider: name, sandboxId, cause });

export const hostId = (h: SshHost) => `${h.user ? `${h.user}@` : ""}${h.host}:${h.port ?? 22}`;

/** `find -printf '%y\0%s\0%T@\0%m\0%p\0'` output → file infos. */
export function parseEntries(buf: Buffer | string): FileInfo[] {
  const parts = buf.toString().split("\0");
  const types = { f: "file", d: "directory", l: "symlink" } as const;
  const items: FileInfo[] = [];
  for (let i = 0; i + 4 < parts.length; i += 5) {
    items.push({
      type: types[parts[i] as keyof typeof types] ?? "file",
      size: Number(parts[i + 1]),
      modifiedAt: Math.round(Number(parts[i + 2]) * 1000),
      mode: parseInt(parts[i + 3]!, 8),
      path: parts[i + 4]!,
    });
  }
  return items;
}

export function ssh(options: SshOptions): Provider<SshNative> {
  if (!options.hosts.length) throw fail("ssh() needs at least one host", "invalid_argument");
  const state = options.stateDir ? q(options.stateDir) : '"$HOME/.agenthaul/ssh"';
  const metaPath = `${state}/sandbox.json`;
  const claimPath = `${state}/claim`;
  const control = join(tmpdir(), `agenthaul-ssh-${process.getuid?.() ?? "u"}`);
  mkdirSync(control, { recursive: true, mode: 0o700 });
  const hosts = new Map(options.hosts.map((h) => [hostId(h), h]));
  const metas = new Map<string, Meta>();
  const checking = options.hostKeyChecking ?? "accept-new";

  function hostOf(id: string) {
    const h = hosts.get(id);
    if (!h) throw fail(`No host ${id} in this pool`, "not_found", id);
    return h;
  }

  /** One ssh round trip over a shared (multiplexed) connection. Never throws for a non-zero exit. */
  function run(
    h: SshHost,
    command: string,
    io: { stdin?: Uint8Array | string; onStdout?: (b: Buffer) => void; onStderr?: (b: Buffer) => void; signal?: AbortSignal } = {},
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
      child.stdout.on("data", (b: Buffer) => (io.onStdout ? io.onStdout(b) : out.push(b)));
      child.stderr.on("data", (b: Buffer) => (io.onStderr ? io.onStderr(b) : err.push(b)));
      child.on("error", (e) =>
        e.name === "AbortError"
          ? resolve({ code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(err) })
          : reject(fail(`ssh failed: ${e.message}`, "unavailable", hostId(h), e)),
      );
      child.on("close", (code) => {
        // 255 is ssh's own failure (connection, auth, host key), not the remote command's.
        if (code === 255) {
          return reject(fail(`ssh to ${hostId(h)} failed: ${Buffer.concat(err).toString().trim()}`, "unavailable", hostId(h)));
        }
        resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(io.stdin ?? "");
    });
  }

  async function readMeta(id: string): Promise<Meta | undefined> {
    const r = await run(hostOf(id), `cat ${metaPath} 2>/dev/null`);
    if (r.code !== 0) return undefined;
    const meta = JSON.parse(r.stdout.toString()) as Meta;
    metas.set(id, meta);
    return meta;
  }

  const info = (id: string, m: Meta): Info => ({ id, key: m.key, labels: m.labels, state: "running", createdAt: m.createdAt });

  async function all(): Promise<Info[]> {
    const found = await Promise.all([...hosts.keys()].map(async (id) => [id, await readMeta(id).catch(() => undefined)] as const));
    return found.flatMap(([id, m]) => (m ? [info(id, m)] : []));
  }

  const entry = `-printf '%y\\0%s\\0%T@\\0%m\\0%p\\0'`;

  /** Run a file command; exit 3 means "no such path". */
  async function fileOp(id: string, command: string, stdin?: Uint8Array) {
    const r = await run(hostOf(id), command, { stdin });
    if (r.code === 3) throw fail("File does not exist", "file_not_found", id);
    if (r.code !== 0) throw fail(`File operation failed: ${r.stderr.toString().trim()}`, "provider", id);
    return r.stdout;
  }
  const mustExist = (p: string) => `{ [ -e ${q(p)} ] || [ -L ${q(p)} ]; } || exit 3;`;

  // provider-layer's core works in /workspace; create it (with sudo when needed) and make it ours.
  const prepareWorkspace =
    'if [ ! -d /workspace ]; then mkdir -p /workspace 2>/dev/null || sudo -n install -d -o "$(id -u)" -g "$(id -g)" /workspace; fi; ' +
    '[ -w /workspace ] || sudo -n chown "$(id -u):$(id -g)" /workspace; ' +
    "[ -w /workspace ] || { echo 'cannot write /workspace (needs root or passwordless sudo)' >&2; exit 1; }; " +
    "mkdir -p /tmp/.agenthaul-box";

  return {
    name,
    keyMode: "exact",
    capabilities: new Set(),

    async create(input) {
      if (input.ports?.length) throw fail("SSH hosts expose no preview ports", "unsupported");
      const meta: Meta = { token: randomUUID(), key: input.key, labels: input.labels, env: input.env ?? {}, createdAt: Date.now() };
      const payload = Buffer.from(JSON.stringify(meta)).toString("base64");
      for (const [id, h] of hosts) {
        if (input.signal?.aborted) throw fail("Create aborted", "aborted");
        let r;
        try {
          r = await run(
            h,
            `mkdir -p ${state} && mkdir ${claimPath} 2>/dev/null || exit 9; ` +
              `{ ${prepareWorkspace}; } || { rmdir ${claimPath}; exit 1; }; ` +
              `echo ${payload} | base64 -d > ${metaPath} && echo claimed`,
          );
        } catch (error) {
          // An unreachable host is skipped; the next one may be up.
          if ((error as SandboxError).code === "unavailable") continue;
          throw error;
        }
        if (r.code === 9) continue; // Someone else holds this host.
        if (r.code !== 0) throw fail(`Could not prepare ${id}: ${r.stderr.toString().trim()}`, "provider", id);
        metas.set(id, meta);
        return info(id, meta);
      }
      throw fail("Every host in the pool is in use or unreachable", "quota");
    },

    async find(key) {
      return (await all()).find((s) => s.key === key);
    },

    async connect(id) {
      const m = await readMeta(id);
      if (!m) throw fail(`No sandbox on ${id}`, "not_found", id);
      return info(id, m);
    },

    async list(labels) {
      return (await all()).filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v));
    },

    async destroy(id) {
      const m = metas.get(id) ?? (await readMeta(id));
      if (!m) return;
      // Kill only the processes this sandbox started (tagged by its token), then wipe and release the host.
      await run(
        hostOf(id),
        `for p in /proc/[0-9]*; do grep -qz ${q(`AGENTHAUL_SANDBOX=${m.token}`)} $p/environ 2>/dev/null && kill -9 \${p#/proc/} 2>/dev/null; done; ` +
          `find /workspace -mindepth 1 -delete 2>/dev/null; rm -rf /tmp/.agenthaul-box ${metaPath}; rmdir ${claimPath} 2>/dev/null; true`,
      );
      metas.delete(id);
    },

    async exec(id, input: ExecInput) {
      const h = hostOf(id);
      const m = metas.get(id) ?? (await readMeta(id));
      if (!m) throw fail(`No sandbox on ${id}`, "not_found", id);
      const pidfile = `/tmp/.agenthaul-exec-${randomUUID()}.pid`;
      const env = { ...m.env, ...input.env, AGENTHAUL_SANDBOX: m.token };
      const exports = Object.entries(env).map(([k, v]) => `export ${k}=${q(v)};`).join(" ");
      // A new session per command, so a timeout kills its whole process group. stdin is closed unless given.
      const script =
        `cd ${q(input.cwd)} 2>/dev/null || { echo "cwd ${input.cwd} is not a directory" >&2; exit 1; }; ${exports} ` +
        `setsid -w sh -c 'echo $$ > "$1"; exec sh -c "$2"' _ ${q(pidfile)} ${q(input.command)} ${input.stdin === undefined ? "</dev/null" : ""}; ` +
        `rc=$?; rm -f ${q(pidfile)}; exit $rc`;
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      const emit = (stream: "stdout" | "stderr") => (b: Buffer) => {
        const text = decoders[stream].decode(b, { stream: true });
        if (text) input.onChunk({ stream, text });
      };
      const local = new AbortController();
      let timedOut = false;
      const killRemote = () =>
        run(h, `p=$(cat ${q(pidfile)} 2>/dev/null) && kill -9 -- -$p 2>/dev/null; rm -f ${q(pidfile)}; true`).catch(() => undefined);
      const timer = setTimeout(() => {
        timedOut = true;
        void killRemote().finally(() => local.abort());
      }, input.timeoutMs);
      const onAbort = () => void killRemote().finally(() => local.abort());
      input.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const r = await run(h, script, { stdin: input.stdin, onStdout: emit("stdout"), onStderr: emit("stderr"), signal: local.signal });
        if (timedOut || input.signal?.aborted) return { exitCode: null, timedOut };
        return { exitCode: r.code, timedOut: false };
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
      }
    },

    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      async read(id, path) {
        return new Uint8Array(await fileOp(id, `${mustExist(path)} [ -d ${q(path)} ] && { echo "is a directory" >&2; exit 1; }; cat -- ${q(path)}`));
      },
      async write(id, path, data, writeOptions) {
        const chmod = writeOptions?.mode === undefined ? "" : `&& chmod ${writeOptions.mode.toString(8)} -- ${q(path)}`;
        await fileOp(id, `mkdir -p -- ${q(posix.dirname(path))} && cat > ${q(path)} ${chmod}`, data);
      },
      async list(id, path) {
        return parseEntries(await fileOp(id, `${mustExist(path)} find ${q(path)} -mindepth 1 -maxdepth 1 ${entry}`)).sort((a, b) =>
          a.path < b.path ? -1 : 1,
        );
      },
      async stat(id, path) {
        const [first] = parseEntries(await fileOp(id, `${mustExist(path)} find ${q(path)} -maxdepth 0 ${entry}`));
        if (!first) throw fail("File does not exist", "file_not_found", id);
        return first;
      },
      async remove(id, path, { recursive }) {
        await fileOp(id, `${mustExist(path)} rm ${recursive ? "-rf" : "-f"} -- ${q(path)}`);
      },
      async mkdir(id, path) {
        await fileOp(id, `mkdir -p -- ${q(path)}`);
      },
      async chmod(id, path, mode) {
        await fileOp(id, `${mustExist(path)} chmod ${mode.toString(8)} -- ${q(path)}`);
      },
    },

    async previewUrl(id) {
      throw fail("SSH hosts expose no preview URLs", "unsupported", id);
    },

    native(id) {
      return { target: hostOf(id) };
    },
  };
}
