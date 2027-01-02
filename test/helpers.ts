import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export function tempDir(prefix = "agenthaul-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Isolate unit tests from the developer's real ~/.agenthaul/usage.jsonl unless explicitly configured.
process.env.AGENTHAUL_USAGE_LEDGER ??= join(tempDir("agenthaul-test-usage-"), "usage.jsonl");

/** A git repository with the given files committed (or left untracked with `untracked`). */
export function gitRepo(files: Record<string, string>, untracked: Record<string, string> = {}): string {
  const dir = tempDir();
  const sh = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir });
    if (r.status !== 0) throw new Error(r.stderr.toString());
  };
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "t@example.com");
  sh("config", "user.name", "t");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  sh("add", "-A");
  sh("commit", "-q", "-m", "init", "--allow-empty");
  for (const [path, text] of Object.entries(untracked)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** Run a bash script locally with HOME set, as a stand-in for a remote machine. */
export function bashAt(home: string, script: string): { code: number; stdout: string; stderr: string } {
  const r = spawnSync("bash", ["-c", script], { env: { ...process.env, HOME: home } });
  return { code: r.status ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

/**
 * A provider whose "machine" is this computer: scripts run under bash with HOME set to `home`,
 * each in its own process group so a timeout can kill everything it started. For unit tests of
 * the layers above providers (jobs, Machine.sh, queues).
 */
export function localProvider(home: string, maxExecMs = 60_000): import("../src/core/provider.js").Provider {
  const { spawn } = require("node:child_process") as typeof import("node:child_process");
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const { ProviderError } = require("../src/core/provider.js") as typeof import("../src/core/provider.js");
  return {
    name: "local",
    maxExecMs,
    async create() {
      return "local";
    },
    async lookup({ id, name }) {
      if ((id ?? name) !== "local") throw new ProviderError(`No machine ${id ?? name}`, "not_found", "local");
      return { id: "local", state: "running" };
    },
    async wake() {},
    exec(_id, script, { timeoutMs }) {
      return new Promise((resolve) => {
        const child = spawn("bash", ["-c", script], { env: { ...process.env, HOME: home }, cwd: home, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
        child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // Already gone.
          }
        }, timeoutMs);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: timedOut ? null : code, stdout, stderr, timedOut });
        });
      });
    },
    async write(_id, file, data) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    },
    async read(_id, file) {
      if (!fs.existsSync(file)) throw new ProviderError(`No such file: ${file}`, "not_found", "local");
      return new Uint8Array(fs.readFileSync(file));
    },
    async destroy() {},
  };
}

/** Valid minimal 1x1 transparent PNG bytes for screenshot tests. */
export const FAKE_PNG = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
);

export interface FakePhoneOptions {
  /** UI XML returned by `uiautomator dump`. */
  uiXml?: string | (() => string);
  /** Text returned by `adb logcat -d -s ReactNativeJS:V`. */
  logcat?: string | (() => string);
  /** Exit code returned by Maestro job. Default 0. */
  maestroExitCode?: number;
  /** Optional PNG filenames produced inside Maestro's artifact tarball (e.g. `["01-home.png"]`). */
  maestroShots?: string[];
  /** Installed Expo Go SDK major reported by `dumpsys package host.exp.exponent`. Default `"58"`. */
  expoGoSdk?: string;
  /** Optional handler to override any `exec` call (return `undefined` to fall through to default). */
  onExec?: (
    id: string,
    script: string,
  ) => import("../src/core/provider.js").ExecResult | undefined;
}

export interface FakePhoneHandle {
  provider: import("../src/core/provider.js").Provider;
  created: string[];
  destroyed: string[];
  scripts: string[];
  events: string[];
}

/**
 * In-memory KVM phone provider that exercises the real `phoneUp`, `Phone.boot`, `ensureExpoGo`,
 * `prepare`, `act`, `maestro`, `logcat`, and `machine.destroy` code paths in milliseconds.
 */
export function fakePhoneProvider(options: FakePhoneOptions = {}): FakePhoneHandle {
  const { ProviderError } = require("../src/core/provider.js") as typeof import("../src/core/provider.js");
  let seq = 0;
  const created: string[] = [];
  const destroyed: string[] = [];
  const scripts: string[] = [];
  const events: string[] = [];
  const files = new Map<string, Uint8Array>();
  const labelsById = new Map<string, Record<string, string>>();

  const makeMaestroTarball = (names: readonly string[]): Uint8Array => {
    const dir = tempDir("agenthaul-fake-maestro-");
    for (const name of names) {
      const full = join(dir, name);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, FAKE_PNG);
    }
    const r = spawnSync("tar", ["-czf", "-", "-C", dir, "."]);
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr.toString()}`);
    return new Uint8Array(r.stdout);
  };

  const provider: import("../src/core/provider.js").Provider = {
    name: "fake-phone",
    maxExecMs: 10 * 60_000,
    async create(input) {
      seq += 1;
      const id = `phone-vm-${seq}`;
      created.push(id);
      labelsById.set(id, { ...input.labels });
      events.push(`create:${id}`);
      return id;
    },
    async lookup({ id, name }) {
      const target = id ?? name ?? "";
      if (!created.includes(target) || destroyed.includes(target)) {
        throw new ProviderError(`No machine ${target}`, "not_found", "fake-phone");
      }
      return { id: target, state: "running" };
    },
    async wake() {},
    async exec(id, script) {
      scripts.push(script);
      const custom = options.onExec?.(id, script);
      if (custom) return custom;

      if (script.includes("test -e /dev/kvm")) {
        events.push("boot:kvm");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("snapshot.pb")) {
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("AGENTHAUL-HEALTH")) {
        events.push("phone:health");
        return { code: 0, stdout: "AGENTHAUL-HEALTH ok\n", stderr: "", timedOut: false };
      }
      if (script.includes("AGENTHAUL-CACHE") && !script.includes("AGENTHAUL-EXPO-INSTALL")) {
        events.push("expo:cache-check");
        return { code: 0, stdout: "AGENTHAUL-CACHE valid 0000000000000000000000000000000000000000000000000000000000000000 1024\n", stderr: "", timedOut: false };
      }
      if (script.includes("pm clear")) {
        events.push("phone:reset");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("=== adb devices ===")) {
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("sys.boot_completed")) {
        events.push("boot:ready");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("agenthaul-emulator")) {
        events.push("boot:emulator");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("dumpsys") && script.includes("host.exp.exponent")) {
        events.push("ensureExpoGo");
        const sdk = options.expoGoSdk ?? "58";
        return {
          code: 0,
          stdout: `===AGENTHAUL-PM-PATH===\npackage:/data/app/host.exp.exponent/base.apk\n===AGENTHAUL-DUMPSYS===\nversionName=${sdk}.0.0\n`,
          stderr: "",
          timedOut: false,
        };
      }
      if (script.includes("screencap -p")) {
        events.push("adb:shot");
        files.set("/tmp/agenthaul-shot.png", FAKE_PNG);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("uiautomator") && script.includes("dump")) {
        events.push("adb:ui");
        const xml =
          typeof options.uiXml === "function"
            ? options.uiXml()
            : (options.uiXml ?? '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>');
        return { code: 0, stdout: xml, stderr: "", timedOut: false };
      }
      if (script.includes("tar -czf /tmp/agenthaul-maestro-out.tgz")) {
        const shots = options.maestroShots ?? [];
        files.set("/tmp/agenthaul-maestro-out.tgz", makeMaestroTarball(shots));
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("logcat")) {
        events.push("adb:logcat");
        const text = typeof options.logcat === "function" ? options.logcat() : (options.logcat ?? "ReactNativeJS: Ready\n");
        return { code: 0, stdout: text, stderr: "", timedOut: false };
      }
      if (script.includes("am") && script.includes("start")) {
        events.push("adb:open");
        return { code: 0, stdout: "Starting: Intent\n", stderr: "", timedOut: false };
      }
      if (script.includes("input") && script.includes("tap")) {
        events.push("adb:tap");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("input") && (script.includes("text") || script.includes("keyevent"))) {
        events.push("adb:type");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes('mkdir -p "$HOME/.agenthaul/jobs"')) {
        events.push("job:start");
        return { code: 0, stdout: "4242\n", stderr: "", timedOut: false };
      }
      if (script.includes('echo "AGENTHAUL-JOB')) {
        events.push("job:poll");
        const exitCode = options.maestroExitCode ?? 0;
        const out = Buffer.from(exitCode === 0 ? "Maestro passed\n" : "Maestro failed\n");
        return {
          code: 0,
          stdout: `AGENTHAUL-JOB ${exitCode} ${out.length} 0 0\n${out.toString("base64")}\n\n`,
          stderr: "",
          timedOut: false,
        };
      }
      if (script.includes("rm -rf") && script.includes(".agenthaul/jobs")) {
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async write(_id, file, data) {
      files.set(file, typeof data === "string" ? new Uint8Array(Buffer.from(data)) : new Uint8Array(data));
    },
    async read(_id, file) {
      const data = files.get(file);
      if (!data) throw new ProviderError(`No such file: ${file}`, "not_found", "fake-phone");
      return data;
    },
    async destroy(id) {
      destroyed.push(id);
      events.push(`destroy:${id}`);
    },
    async list() {
      return created
        .filter((id) => !destroyed.includes(id))
        .map((id) => ({
          id,
          state: "running" as const,
          labels: { "agenthaul.purpose": "phone", ...labelsById.get(id) },
        }));
    },
  };

  return { provider, created, destroyed, scripts, events };
}

export async function connectMcp(server: McpServer) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

export async function listTools(server: McpServer) {
  const client = await connectMcp(server);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}
