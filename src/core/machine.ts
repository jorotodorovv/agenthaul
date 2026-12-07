import { connectSandbox, createSandbox, SandboxError } from "agenthaul-providers";
import type { Provider } from "agenthaul-providers/provider";
import { bash } from "./shell.js";
import { log } from "./log.js";
import { fromEnv } from "./env.js";

type Box = Awaited<ReturnType<typeof createSandbox>>;

/** Where a job's machine comes from. */
export type MachineSpec = EphemeralSpec | PersistentSpec;

/** A fresh machine per run, deleted when the run ends (or when its lifetime runs out). */
export interface EphemeralSpec {
  provider: Provider;
  /** Snapshot, template or image to boot from (provider-specific id or slug). */
  from?: string;
  /** Hard lifetime, enforced by the provider where it can (Freestyle, Instabox, E2B...). */
  lifetimeMinutes?: number;
  labels?: Record<string, string>;
}

/** One long-lived machine whose disk keeps caches warm; parallel runs queue for it. */
export interface PersistentSpec {
  provider: Provider;
  persistent: {
    /** The provider's machine id. */
    id?: string;
    /** A machine name, for providers that have names (Instabox). */
    name?: string;
    /** A provider-layer key: find the machine with this key, or create it on first use. */
    key?: string;
  };
  /** Queue parallel runs so only one uses the machine at a time. Default true. */
  queue?: boolean;
}

export const isPersistent = (spec: MachineSpec): spec is PersistentSpec => "persistent" in spec;

export interface ShOptions {
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
}

export interface ShResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  output: string;
  timedOut: boolean;
}

/** A thin, bash-first wrapper over a provider-layer handle. */
export class Machine {
  #home: string | undefined;

  constructor(
    readonly box: Box,
    readonly provider: Provider,
    readonly owned: boolean,
  ) {}

  get id(): string {
    return this.box.id;
  }

  /** Run a short bash script (at most ~10 minutes on some providers; use `job` for longer). */
  async sh(script: string, options: ShOptions = {}): Promise<ShResult> {
    const r = await this.box.run(bash(script), {
      cwd: options.cwd ?? "/",
      env: options.env,
      timeoutMs: options.timeoutMs ?? 120_000,
      stdin: options.stdin,
      maxOutputBytes: 32 * 1024 * 1024,
    });
    return { ok: r.ok, code: r.exitCode, stdout: r.stdout, stderr: r.stderr, output: r.output, timedOut: r.timedOut };
  }

  /** Like sh, but throws with the output when the script fails. */
  async must(script: string, options: ShOptions = {}): Promise<string> {
    const r = await this.sh(script, options);
    if (!r.ok) {
      const why = r.timedOut ? "timed out" : `exited ${r.code}`;
      throw new Error(`Remote command ${why}: ${script.slice(0, 120)}\n${r.output.trim().slice(-2000)}`);
    }
    return r.stdout;
  }

  /**
   * A long job as a background process: survives per-request exec caps (Instabox's 10 minutes),
   * streams its lines to onLine, and resolves with its exit code.
   */
  async job(
    script: string,
    options: ShOptions & { onLine?: (line: string) => void; name?: string } = {},
  ): Promise<{ code: number | null; timedOut: boolean }> {
    const proc = await this.box.start(bash(script), { cwd: options.cwd ?? "/", env: options.env, name: options.name });
    const timeoutMs = options.timeoutMs ?? 30 * 60_000;
    const lines = (async () => {
      for await (const line of proc.lines()) options.onLine?.(line.text);
    })();
    try {
      const exit = await proc.wait({ timeoutMs });
      await lines.catch(() => undefined);
      return { code: exit.exitCode, timedOut: false };
    } catch (error) {
      if (error instanceof SandboxError && error.code === "timeout") {
        await proc.stop({ graceMs: 2_000 }).catch(() => undefined);
        return { code: null, timedOut: true };
      }
      throw error;
    }
  }

  async write(path: string, data: Uint8Array | string): Promise<void> {
    await this.box.files.write(path, data);
  }

  async read(path: string): Promise<Uint8Array> {
    return this.box.files.read(path, { as: "bytes" });
  }

  /** The remote user's home directory. */
  async home(): Promise<string> {
    this.#home ??= (await this.must('printf %s "$HOME"')).trim();
    return this.#home;
  }

  /** Drop this client's handle; the machine keeps running. */
  async close(): Promise<void> {
    await this.box.close().catch(() => undefined);
  }

  /** Delete the machine. */
  async destroy(): Promise<void> {
    await this.box.destroy();
  }
}

/** Instabox names machines; provider-layer addresses them by id. */
async function instaboxIdByName(name: string): Promise<string> {
  const key = fromEnv("INSTABOX_API_KEY");
  if (!key) throw new Error("Missing INSTABOX_API_KEY to look up the Instabox machine by name.");
  const base = process.env.INSTABOX_API_URL ?? "https://api.instabox.sh";
  let cursor: string | null = null;
  do {
    const url = new URL("/v1/machines", base);
    url.searchParams.set("limit", "200");
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url, { headers: { "X-API-Key": key } });
    if (!res.ok) throw new Error(`Instabox machine list failed (${res.status}).`);
    const page = (await res.json()) as { machines?: { id: string; name: string }[]; nextCursor?: string | null };
    const hit = page.machines?.find((m) => m.name === name);
    if (hit) return hit.id;
    cursor = page.nextCursor ?? null;
  } while (cursor);
  throw new Error(`No Instabox machine named ${name}.`);
}

/**
 * Machines that provider-layer did not create lack its /workspace directory, which its process
 * records need. Create it the way the SDK would (a one-time, harmless step).
 */
async function adopt(machine: Machine): Promise<void> {
  await machine.must(
    'if [ ! -e /workspace ]; then mkdir -p "$HOME/workspace"; ' +
      'if [ -w / ]; then ln -s "$HOME/workspace" /workspace; else sudo -n ln -s "$HOME/workspace" /workspace; fi; fi; ' +
      "test -w /workspace/ && mkdir -p /tmp/.agenthaul-box",
  );
}

/** Get the machine a spec describes: boot a fresh one, or attach to the persistent one. */
export async function acquire(spec: MachineSpec, purpose: string): Promise<Machine> {
  if (!isPersistent(spec)) {
    const box = await createSandbox(spec.provider, {
      from: spec.from,
      timeoutMs: spec.lifetimeMinutes ? spec.lifetimeMinutes * 60_000 : undefined,
      labels: { "agenthaul": purpose, ...spec.labels },
    });
    return new Machine(box, spec.provider, true);
  }
  const { id, name, key } = spec.persistent;
  let box: Box;
  if (key) {
    box = await createSandbox(spec.provider, { key, labels: { "agenthaul": purpose } });
  } else {
    const target = id ?? (name && spec.provider.name === "instabox" ? await instaboxIdByName(name) : undefined);
    if (!target) throw new Error(`Persistent machine for ${purpose} needs an id, a key, or (on Instabox) a name.`);
    box = await connectSandbox(spec.provider, target);
  }
  const machine = new Machine(box, spec.provider, false);
  const info = await spec.provider.connect(box.id);
  if (info.state !== "running" && "resume" in box && typeof box.resume === "function") {
    log(`Waking ${spec.provider.name} machine ${box.id}...`);
    await (box.resume as () => Promise<void>)();
  }
  await adopt(machine);
  return machine;
}

/** Attach to a machine by id (e.g. a phone booted by an earlier `phone up`). */
export async function attach(provider: Provider, id: string): Promise<Machine> {
  return new Machine(await connectSandbox(provider, id), provider, false);
}
