import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export function tempDir(prefix = "agenthaul-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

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
