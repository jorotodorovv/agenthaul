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
