import { describe, expect, test } from "bun:test";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { bash, exportsFor, join as joinArgv, quote } from "../src/core/shell.js";
import { localEnv, parseEnvFile } from "../src/core/env.js";
import { globToRegExp, listFiles, matches, tarball } from "../src/core/sync.js";
import { PROBE_SCRIPT, parseProbe } from "../src/core/probe.js";
import { bashAt, gitRepo, tempDir } from "./helpers.js";

const sh = (cmd: string) => spawnSync("sh", ["-c", cmd]).stdout.toString();

describe("shell quoting", () => {
  test("round-trips awkward arguments through a real shell", () => {
    for (const value of ["plain", "", "it's", 'a "b" $c `d` \\e', "new\nline", "-n", "*", "x y"]) {
      expect(sh(`printf %s ${quote(value)}`)).toBe(value);
    }
  });
  test("join keeps argument boundaries", () => {
    expect(sh(`for a in ${joinArgv(["a b", "c'd", ""])}; do printf '[%s]' "$a"; done`)).toBe("[a b][c'd][]");
  });
  test("bash() runs bash even from sh", () => {
    expect(sh(bash('echo "${BASH_VERSION:+bash}"')).trim()).toBe("bash");
  });
  test("exportsFor rejects names a shell would not accept", () => {
    expect(exportsFor({ A_1: "x y" })).toBe("export A_1='x y';");
    expect(() => exportsFor({ "BAD-NAME": "x" })).toThrow(/Invalid environment/);
  });
});

describe("env files", () => {
  test("parses quotes, comments and export prefixes without evaluating", () => {
    const env = parseEnvFile(
      ['# c', 'A=1', 'export B="two words"', "C='$HOME'", 'D=plain # trailing', 'E="esc \\" q"', "A=override", "bad line"].join("\n"),
    );
    expect(env).toEqual({ A: "override", B: "two words", C: "$HOME", D: "plain", E: 'esc " q' });
  });
  test("prefers the environment, then .env.local", () => {
    const root = gitRepo({ "a.txt": "a" });
    writeFileSync(join(root, ".env.local"), "TOKEN_X=from-file\nEMPTY=\n");
    expect(localEnv("TOKEN_X", root, {})).toBe("from-file");
    expect(localEnv("TOKEN_X", root, { TOKEN_X: "from-env" })).toBe("from-env");
    expect(localEnv("EMPTY", root, {})).toBeUndefined();
    expect(localEnv("not a name", root, {})).toBeUndefined();
  });
  test("falls back to the main checkout's .env.local from a linked worktree", () => {
    const root = gitRepo({ "a.txt": "a" });
    writeFileSync(join(root, ".env.local"), "MAIN_ONLY=yes\n");
    const wt = join(tempDir(), "wt");
    spawnSync("git", ["worktree", "add", "-q", wt], { cwd: root });
    expect(localEnv("MAIN_ONLY", wt, {})).toBe("yes");
  });
});

describe("sync", () => {
  test("globs", () => {
    expect(globToRegExp("*.env").test("prod.env")).toBe(true);
    expect(globToRegExp("*.env").test("dir/prod.env")).toBe(false);
    expect(globToRegExp("a/**/b.txt").test("a/x/y/b.txt")).toBe(true);
    expect(matches("deep/dir/.env.local", [".env*"])).toBe(true);
    expect(matches(".claude/settings.local.json", [".claude/settings.local.json"])).toBe(true);
  });
  test("uploads tracked and untracked files, never secrets or ignored files", () => {
    const root = gitRepo(
      { "src/a.ts": "a", ".gitignore": "node_modules/\n", ".env.example": "X=", "gone.txt": "g" },
      { "new.ts": "n", ".env.local": "SECRET=1", "apps/x/.env": "S", "key.pem": "k", "node_modules/m/index.js": "m", ".claude/settings.local.json": "{}" },
    );
    spawnSync("rm", [join(root, "gone.txt")]);
    expect(listFiles(root)).toEqual([".env.example", ".gitignore", "new.ts", "src/a.ts"]);
    expect(listFiles(root, { exclude: ["*.ts"] })).toEqual([".env.example", ".gitignore"]);
  });
  test("tarball contains exactly the listed files", () => {
    const root = gitRepo({ "a.txt": "A", "b/c.txt": "C" });
    const tgz = tarball(root, ["a.txt", "b/c.txt"]);
    const out = tempDir();
    spawnSync("tar", ["-xzf", "-", "-C", out], { input: tgz });
    expect(spawnSync("find", [".", "-type", "f"], { cwd: out }).stdout.toString().trim().split("\n").sort()).toEqual(["./a.txt", "./b/c.txt"]);
  });
});

describe("probe", () => {
  test("the probe script runs and parses on this machine", () => {
    const home = tempDir();
    mkdirSync(home, { recursive: true });
    const r = bashAt(home, PROBE_SCRIPT);
    expect(r.code).toBe(0);
    const caps = parseProbe(r.stdout);
    expect(caps.cpus).toBeGreaterThan(0);
    expect(caps.memMiB).toBeGreaterThan(0);
    expect(caps.home).toBe(home);
    expect(caps.tools.bash).toBe(true);
    expect(["rw", "present", "absent"]).toContain(caps.kvm);
  });
  test("parses a remote's output", () => {
    const caps = parseProbe("user=u\nhome=/h\narch=x86_64\ncpus=4\nmem=7964\ndisk=15\nkvm=rw\nsudo=true\nsystemd=false\ntool:git=1\ntool:bun=0\n");
    expect(caps).toMatchObject({ user: "u", cpus: 4, memMiB: 7964, diskFreeGiB: 15, kvm: "rw", sudo: true, systemd: false });
    expect(caps.tools.git).toBe(true);
    expect(caps.tools.bun).toBe(false);
  });
});
