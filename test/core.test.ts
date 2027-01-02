import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { Machine } from "../src/core/machine.js";
import { bash, exportsFor, join as joinArgv, quote } from "../src/core/shell.js";
import { localEnv, parseEnvFile, resolveJobEnv } from "../src/core/env.js";
import { findGitRootFast, gitCommonDir, repoRoot } from "../src/core/proc.js";
import { globToRegExp, listFiles, matches, tarball } from "../src/core/sync.js";
import { uploadTree } from "../src/core/workspace.js";
import { PROBE_SCRIPT, parseProbe } from "../src/core/probe.js";
import { bashAt, gitRepo, localProvider, tempDir } from "./helpers.js";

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
  test("resolveJobEnv preserves own __proto__ keys while expanding ~/ on non-forwarded env entries", () => {
    const ctx = { root: "/repo", env: (name: string) => (name === "__proto__" ? "from-fwd" : undefined) };
    const fromEnvLayer = resolveJobEnv(ctx, [{ env: Object.fromEntries([["__proto__", "~/bin/x"], ["A", "~/a"]]) }], {
      home: "/home/u",
    });
    expect(Object.prototype.hasOwnProperty.call(fromEnvLayer, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(fromEnvLayer, "__proto__")?.value).toBe("/home/u/bin/x");
    expect(fromEnvLayer.A).toBe("/home/u/a");

    const fromForwardLayer = resolveJobEnv(ctx, [{ forwardEnv: ["__proto__"] }]);
    expect(Object.prototype.hasOwnProperty.call(fromForwardLayer, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(fromForwardLayer, "__proto__")?.value).toBe("from-fwd");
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

describe("incremental workspace sync", () => {
  test("preserves node_modules, uploads only changed files, and deletes removed files", async () => {
    const root = gitRepo({ "a.txt": "v1", "b.txt": "keep", "gone.txt": "bye" });
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local", false);

    const first = await uploadTree(machine, root);
    expect(first.files).toBe(3);
    expect(first.bytes).toBeGreaterThan(0);

    // Simulate installed dependencies / build cache in the remote workspace.
    const nmFile = join(first.dir, "node_modules/pkg/index.js");
    mkdirSync(join(first.dir, "node_modules/pkg"), { recursive: true });
    writeFileSync(nmFile, "cached-dep");

    // Third sync with no changes uploads 0 bytes.
    const noop = await uploadTree(machine, root);
    expect(noop.bytes).toBe(0);

    // Modify a.txt, add c.txt, remove gone.txt.
    writeFileSync(join(root, "a.txt"), "v2");
    writeFileSync(join(root, "c.txt"), "added");
    rmSync(join(root, "gone.txt"));

    const second = await uploadTree(machine, root);
    expect(second.files).toBe(3);
    expect(second.bytes).toBeGreaterThan(0);
    expect(second.bytes).toBeLessThan(first.bytes + 200);
    expect(readFileSync(join(first.dir, "a.txt"), "utf8")).toBe("v2");
    expect(readFileSync(join(first.dir, "b.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(first.dir, "c.txt"), "utf8")).toBe("added");
    expect(existsSync(join(first.dir, "gone.txt"))).toBe(false);
    expect(readFileSync(nmFile, "utf8")).toBe("cached-dep");
  });

  test("canary secret in .env.local never enters tarball or uploaded workspace", async () => {
    const canary = "AGENTHAUL_CANARY_SECRET_987";
    const root = gitRepo({ "src/index.ts": "export const ok = 1;\n" }, { ".env.local": `API_KEY=${canary}\n` });
    const files = listFiles(root);
    const tgz = tarball(root, files);
    expect(tgz.toString("utf8")).not.toContain(canary);

    const home = tempDir();
    const machine = new Machine(localProvider(home), "local", false);
    const ws = await uploadTree(machine, root);
    expect(existsSync(join(ws.dir, ".env.local"))).toBe(false);
  });
});

describe("git discovery fast path", () => {
  test("respects GIT_CEILING_DIRECTORIES, symlinks across repos, stray .git dirs, and relative roots", () => {
    const repoA = realpathSync(gitRepo({ "a.txt": "a" }));
    const repoB = realpathSync(gitRepo({ "b.txt": "b" }));
    const childA = join(repoA, "sub");
    const childB = join(repoB, "nested");
    mkdirSync(childA, { recursive: true });
    mkdirSync(childB, { recursive: true });

    // Symlink inside repoA pointing to repoB's subdirectory resolves to repoB.
    const linkInA = join(repoA, "link-to-b");
    symlinkSync(childB, linkInA);
    expect(repoRoot(linkInA)).toBe(repoB);

    // Stray empty .git directory below repoA falls back to git and still finds repoA.
    const strayParent = join(childA, "stray");
    mkdirSync(join(strayParent, ".git"), { recursive: true });
    expect(findGitRootFast(strayParent)).toBeUndefined();
    expect(repoRoot(strayParent)).toBe(repoA);

    // Relative root returns an absolute git common dir (never double-resolved).
    const relA = relative(process.cwd(), repoA);
    const common = gitCommonDir(relA);
    expect(isAbsolute(common)).toBe(true);
    expect(common).toBe(join(repoA, ".git"));

    // GIT_CEILING_DIRECTORIES disables the fast path and matches git's rejection.
    const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = repoA;
    try {
      expect(findGitRootFast(childA)).toBeUndefined();
      expect(() => repoRoot(childA)).toThrow(/not inside a git repository/);
    } finally {
      if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
    }
  });
});
