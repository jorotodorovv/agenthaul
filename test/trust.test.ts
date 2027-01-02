import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { computeConfigDigest, loadConfig, loadConfigFile } from "../src/config.js";
import { gitRepo, tempDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const workspaceUrl = new URL("../src/mcp/workspace.ts", import.meta.url).href;

function trustFilePath(home: string, key: string): string {
  return join(home, ".agenthaul", "trusted", createHash("sha256").update(key).digest("hex"));
}

/** Run `trustedConfig` in a child process so `os.homedir()` observes the isolated `HOME`. */
function queryTrusted(cwd: string, home: string): { root: string; file: string; key: string; hash: string } | undefined {
  const script = `import { trustedConfig } from ${JSON.stringify(workspaceUrl)}; process.stdout.write(JSON.stringify(trustedConfig(process.argv[1]) ?? null));`;
  const result = spawnSync(process.execPath, ["-e", script, cwd], {
    env: { ...process.env, HOME: home },
  });
  if (result.status !== 0) {
    throw new Error(`queryTrusted failed: ${result.stderr.toString()}`);
  }
  return (JSON.parse(result.stdout.toString()) as { root: string; file: string; key: string; hash: string } | null) ?? undefined;
}

function runTrust(cwd: string, home: string, action: "trust" | "untrust" = "trust") {
  return spawnSync(process.execPath, [cli, "mcp", action], {
    cwd,
    env: { ...process.env, HOME: home },
  });
}

function globalClient(cwd: string, home: string) {
  const child = spawn(process.execPath, [cli, "mcp", "--global"], {
    cwd,
    env: { ...process.env, HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise((resolve) => child.on("close", resolve));
  const send = (packet: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
  async function next() {
    const line = await lines.next();
    if (line.done) throw new Error("Unexpected end of MCP session");
    return JSON.parse(line.value) as { jsonrpc: string; id?: number | string; method?: string; result?: unknown; error?: unknown };
  }
  return {
    send,
    next,
    async initialize() {
      send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: {} },
      });
      await next();
      send({ method: "notifications/initialized" });
    },
    async close() {
      child.stdin.end();
      expect(await closed).toBe(0);
    },
  };
}

test("config edit invalidates trust until mcp trust is re-run", async () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.mjs": `export default { tools: { ping: { description: "p", run: () => ({ v: 1 }) } } };`,
  });
  const canonical = realpathSync(repo);

  const firstTrust = runTrust(repo, home);
  expect(firstTrust.status).toBe(0);
  const digest1 = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs"));
  expect(firstTrust.stderr.toString()).toContain(digest1.hash.slice(0, 12));

  const recordPath = trustFilePath(home, canonical);
  expect(statSync(recordPath).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(recordPath, "utf8"))).toEqual({
    version: 1,
    key: canonical,
    configPath: "agenthaul.config.mjs",
    hash: digest1.hash,
  });

  expect(queryTrusted(repo, home)).toMatchObject({ root: canonical, key: canonical, hash: digest1.hash });

  // Edit config without re-trusting: trust is invalidated and global MCP serves no tools.
  const marker = join(tempDir(), "modified-ran");
  writeFileSync(
    join(repo, "agenthaul.config.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "boom"); export default { tools: { pong: { description: "p", run: () => ({ v: 2 }) } } };`,
  );
  expect(queryTrusted(repo, home)).toBeUndefined();

  const untrustedSession = globalClient(repo, home);
  try {
    await untrustedSession.initialize();
    untrustedSession.send({ id: 2, method: "tools/list" });
    expect(await untrustedSession.next()).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: [] } });
  } finally {
    await untrustedSession.close();
  }
  expect(existsSync(marker)).toBe(false);

  // Re-trusting binds to the new digest and restores access.
  const secondTrust = runTrust(repo, home);
  expect(secondTrust.status).toBe(0);
  const digest2 = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs"));
  expect(digest2.hash).not.toBe(digest1.hash);
  expect(queryTrusted(repo, home)).toMatchObject({ root: canonical, key: canonical, hash: digest2.hash });

  const reTrustedSession = globalClient(repo, home);
  try {
    await reTrustedSession.initialize();
    reTrustedSession.send({ id: 2, method: "tools/list" });
    expect(await reTrustedSession.next()).toMatchObject({
      id: 2,
      result: { tools: [{ name: "agenthaul_tool_pong" }, { name: "agenthaul_progress_state" }] },
    });
  } finally {
    await reTrustedSession.close();
  }
  expect(existsSync(marker)).toBe(true);
});

test("editing a locally imported relative module (including .js -> .ts, re-exports, dynamic import, require, and cycles) invalidates trust", () => {
  const home = tempDir();
  const repo = gitRepo({
    "agenthaul.config.ts": [
      `import { helper } from "./lib/helper.js";`,
      `import { reexported } from "./lib/barrel.js";`,
      `const pattern = /^https?:\\/\\//;`,
      `// import { ignored } from "./does-not-exist.js";`,
      `const fake = 'import { alsoIgnored } from "./also-missing.js"';`,
      `export const loadExtra = () => import("./lib/dynamic.js");`,
      `export const loadCjs = () => require("./lib/cjs-mod.cjs");`,
      `export default { tools: { t: { description: "t", run: () => ({ helper, reexported, fake, ok: pattern.test("https://x") }) } } };`,
    ].join("\n"),
    "lib/helper.ts": `import { back } from "./cycle.js"; export const helper = back;`,
    "lib/cycle.ts": `import { helper } from "./helper.js"; export const back = () => helper;`,
    "lib/barrel.ts": `export { reexported } from "./leaf.js";`,
    "lib/leaf.ts": `export const reexported = 1;`,
    "lib/dynamic.ts": `export const dynamic = "v1";`,
    "lib/cjs-mod.cjs": `module.exports = { cjs: 1 };`,
  });

  const digest = computeConfigDigest(repo, join(repo, "agenthaul.config.ts"));
  expect(digest.files).toEqual([
    "agenthaul.config.ts",
    "lib/barrel.ts",
    "lib/cjs-mod.cjs",
    "lib/cycle.ts",
    "lib/dynamic.ts",
    "lib/helper.ts",
    "lib/leaf.ts",
  ]);

  expect(runTrust(repo, home).status).toBe(0);
  expect(queryTrusted(repo, home)?.hash).toBe(digest.hash);

  // Modifying a .ts module imported via a .js ESM specifier invalidates trust.
  writeFileSync(join(repo, "lib/helper.ts"), `import { back } from "./cycle.js"; export const helper = () => [back];`);
  expect(queryTrusted(repo, home)).toBeUndefined();

  // Re-trust, then modify a transitive re-exported leaf module.
  expect(runTrust(repo, home).status).toBe(0);
  writeFileSync(join(repo, "lib/leaf.ts"), `export const reexported = 2;`);
  expect(queryTrusted(repo, home)).toBeUndefined();

  // Re-trust, then modify a dynamically imported module.
  expect(runTrust(repo, home).status).toBe(0);
  writeFileSync(join(repo, "lib/dynamic.ts"), `export const dynamic = "v2";`);
  expect(queryTrusted(repo, home)).toBeUndefined();

  // Re-trust, then modify a required CJS module.
  expect(runTrust(repo, home).status).toBe(0);
  writeFileSync(join(repo, "lib/cjs-mod.cjs"), `module.exports = { cjs: 2 };`);
  expect(queryTrusted(repo, home)).toBeUndefined();
});

test("relative imports escaping repo root and symlinks outside root are rejected", () => {
  const home = tempDir();
  const outer = tempDir();
  writeFileSync(join(outer, "outside.mjs"), `export const secret = 1;`);

  // Direct ../ traversal.
  const escapeRepo = gitRepo({
    "agenthaul.config.mjs": `import { secret } from "../outside.mjs"; export default {};`,
  });
  expect(() => computeConfigDigest(escapeRepo, join(escapeRepo, "agenthaul.config.mjs"))).toThrow(/outside repository root/);
  expect(runTrust(escapeRepo, home).status).not.toBe(0);
  expect(queryTrusted(escapeRepo, home)).toBeUndefined();

  // Symlink inside repo pointing to a file outside repo.
  const symlinkRepo = gitRepo({
    "agenthaul.config.mjs": `import { secret } from "./linked.mjs"; export default {};`,
  });
  symlinkSync(join(outer, "outside.mjs"), join(symlinkRepo, "linked.mjs"));
  expect(() => computeConfigDigest(symlinkRepo, join(symlinkRepo, "agenthaul.config.mjs"))).toThrow(/outside repository root/);
  expect(runTrust(symlinkRepo, home).status).not.toBe(0);

  // Missing config fails mcp trust.
  const emptyRepo = gitRepo({});
  expect(runTrust(emptyRepo, home).status).not.toBe(0);

  // Replacing a previously trusted config with an external symlink revokes trust.
  const targetRepo = gitRepo({ "agenthaul.config.mjs": `export default {};` });
  const swapRepo = gitRepo({ "agenthaul.config.mjs": `export default {};` });
  expect(runTrust(swapRepo, home).status).toBe(0);
  expect(queryTrusted(swapRepo, home)).toBeDefined();
  spawnSync("rm", [join(swapRepo, "agenthaul.config.mjs")]);
  symlinkSync(join(targetRepo, "agenthaul.config.mjs"), join(swapRepo, "agenthaul.config.mjs"));
  expect(queryTrusted(swapRepo, home)).toBeUndefined();

  // Unicode-escaped traversal specifier cannot bypass detection.
  const escapedSpecRepo = gitRepo({
    "agenthaul.config.mjs": `import { secret } from "\\u002e\\u002e/outside.mjs"; export default {};`,
  });
  expect(() => computeConfigDigest(escapedSpecRepo, join(escapedSpecRepo, "agenthaul.config.mjs"))).toThrow(/outside repository root/);
});

test("legacy hashless and malformed trust files fail closed", () => {
  const home = tempDir();
  const repo = gitRepo({ "agenthaul.config.mjs": `export default {};` });
  const canonical = realpathSync(repo);
  const file = trustFilePath(home, canonical);
  mkdirSync(join(home, ".agenthaul", "trusted"), { recursive: true });

  // Legacy raw-path trust file.
  writeFileSync(file, canonical, { mode: 0o600 });
  expect(queryTrusted(repo, home)).toBeUndefined();

  // Malformed JSON and missing/extra fields.
  for (const invalid of [
    "{not json",
    JSON.stringify({ key: canonical }),
    JSON.stringify({ version: 2, key: canonical, configPath: "agenthaul.config.mjs", hash: "a".repeat(64) }),
    JSON.stringify({ version: 1, key: canonical, configPath: "agenthaul.config.mjs", hash: "a".repeat(64), extra: true }),
    JSON.stringify({ version: 1, key: canonical, configPath: "agenthaul.config.mjs", hash: "not-a-hash" }),
  ]) {
    writeFileSync(file, invalid, { mode: 0o600 });
    expect(queryTrusted(repo, home)).toBeUndefined();
  }
});

test("linked git worktree with identical config stays trusted; modifying config revokes trust for that worktree only", () => {
  const home = tempDir();
  const main = gitRepo({
    "agenthaul.config.mjs": `import { val } from "./helper.mjs"; export default { tools: { t: { description: "t", run: () => ({ val }) } } };`,
    "helper.mjs": `export const val = 1;`,
  });
  const linked = join(tempDir(), "linked-wt");
  expect(spawnSync("git", ["worktree", "add", "-b", "topic", linked], { cwd: main }).status).toBe(0);

  expect(runTrust(main, home).status).toBe(0);
  const mainDigest = computeConfigDigest(main, join(main, "agenthaul.config.mjs"));

  expect(queryTrusted(main, home)).toMatchObject({ root: realpathSync(main), hash: mainDigest.hash });
  expect(queryTrusted(linked, home)).toMatchObject({ root: realpathSync(linked), hash: mainDigest.hash });

  // Modify imported helper in the linked worktree only.
  writeFileSync(join(linked, "helper.mjs"), `export const val = 2;`);
  expect(queryTrusted(linked, home)).toBeUndefined();
  expect(queryTrusted(main, home)).toMatchObject({ root: realpathSync(main), hash: mainDigest.hash });

  // Restore helper and modify entry config in the linked worktree only.
  writeFileSync(join(linked, "helper.mjs"), `export const val = 1;`);
  writeFileSync(join(linked, "agenthaul.config.mjs"), `export default {};`);
  expect(queryTrusted(linked, home)).toBeUndefined();
  expect(queryTrusted(main, home)).toMatchObject({ root: realpathSync(main), hash: mainDigest.hash });
});

test("loadConfigFile and loadConfig reject mismatched expectedHash before executing config code", async () => {
  const canary = join(tempDir(), "canary");
  const repo = gitRepo({
    "agenthaul.config.mjs": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(canary)}, "executed"); export default {};`,
  });
  const file = join(repo, "agenthaul.config.mjs");
  const digest = computeConfigDigest(repo, file);
  const wrongHash = "0".repeat(64);

  await expect(loadConfigFile(file, repo, { expectedHash: wrongHash })).rejects.toThrow(/digest mismatch/i);
  expect(existsSync(canary)).toBe(false);

  await expect(loadConfig(undefined, repo, { expectedHash: wrongHash })).rejects.toThrow(/digest mismatch/i);
  expect(existsSync(canary)).toBe(false);

  // CLI mcp worker also enforces AGENTHAUL_TRUSTED_CONFIG_HASH before importing.
  const cliResult = spawnSync(process.execPath, [cli, "--config", file, "mcp"], {
    cwd: repo,
    env: { ...process.env, AGENTHAUL_TRUSTED_CONFIG_HASH: wrongHash },
    input: "",
  });
  expect(cliResult.status).not.toBe(0);
  expect(cliResult.stderr.toString()).toContain("digest mismatch");
  expect(existsSync(canary)).toBe(false);

  // Matching expectedHash loads and executes normally.
  const loaded = await loadConfigFile(file, repo, { expectedHash: digest.hash });
  expect(loaded).toEqual({});
  expect(existsSync(canary)).toBe(true);
});

test("trusting a linked worktree preserves main and sibling trust, isolates entries, invalidates on edits, and prunes deleted worktrees", () => {
  const home = tempDir();
  const main = gitRepo({
    "agenthaul.config.mjs": `export default { tools: { t: { description: "t", run: () => ({ v: 1 }) } } };`,
  });
  const wt1 = join(tempDir(), "wt-1");
  const wt2 = join(tempDir(), "wt-2");
  expect(spawnSync("git", ["worktree", "add", "-b", "branch-1", wt1], { cwd: main }).status).toBe(0);
  expect(spawnSync("git", ["worktree", "add", "-b", "branch-2", wt2], { cwd: main }).status).toBe(0);
  const canonicalMain = realpathSync(main);
  const canonicalWt1 = realpathSync(wt1);
  const canonicalWt2 = realpathSync(wt2);
  const recordPath = trustFilePath(home, canonicalMain);

  // Trusting main writes no `worktrees` field.
  expect(runTrust(main, home).status).toBe(0);
  const mainDigest = computeConfigDigest(main, join(main, "agenthaul.config.mjs"));
  expect(JSON.parse(readFileSync(recordPath, "utf8"))).toEqual({
    version: 1,
    key: canonicalMain,
    configPath: "agenthaul.config.mjs",
    hash: mainDigest.hash,
  });

  // Edit wt1 and trust it: main and wt2 stay trusted at mainDigest.
  const wt1V2 = `export default { tools: { t: { description: "t", run: () => ({ v: 2 }) } } };`;
  writeFileSync(join(wt1, "agenthaul.config.mjs"), wt1V2);
  const wt1Digest = computeConfigDigest(wt1, join(wt1, "agenthaul.config.mjs"));
  expect(queryTrusted(wt1, home)).toBeUndefined();
  expect(runTrust(wt1, home).status).toBe(0);
  expect(queryTrusted(main, home)).toMatchObject({ root: canonicalMain, hash: mainDigest.hash });
  expect(queryTrusted(wt2, home)).toMatchObject({ root: canonicalWt2, hash: mainDigest.hash });
  expect(queryTrusted(wt1, home)).toMatchObject({ root: canonicalWt1, hash: wt1Digest.hash });

  // Sibling wt2 does not inherit wt1's worktree-specific trust entry.
  writeFileSync(join(wt2, "agenthaul.config.mjs"), wt1V2);
  expect(queryTrusted(wt2, home)).toBeUndefined();

  // Further edits to wt1 immediately invalidate wt1 while main remains trusted.
  writeFileSync(join(wt1, "agenthaul.config.mjs"), `export default { tools: { t: { description: "t", run: () => ({ v: 3 }) } } };`);
  expect(queryTrusted(wt1, home)).toBeUndefined();
  expect(queryTrusted(main, home)).toMatchObject({ root: canonicalMain, hash: mainDigest.hash });

  // Trust wt2 on a distinct digest, remove wt2, then re-trust main: deleted wt2 is pruned.
  writeFileSync(join(wt2, "agenthaul.config.mjs"), `export default { tools: { t: { description: "t", run: () => ({ v: 4 }) } } };`);
  expect(runTrust(wt2, home).status).toBe(0);
  expect(Object.keys(JSON.parse(readFileSync(recordPath, "utf8")).worktrees)).toContain(canonicalWt2);
  expect(spawnSync("git", ["worktree", "remove", "--force", wt2], { cwd: main }).status).toBe(0);
  expect(runTrust(main, home).status).toBe(0);
  const afterPrune = JSON.parse(readFileSync(recordPath, "utf8")) as { worktrees?: Record<string, unknown> };
  expect(afterPrune.worktrees?.[canonicalWt2]).toBeUndefined();

  // Restoring wt1 to main's digest and re-trusting omits empty `worktrees`.
  writeFileSync(join(wt1, "agenthaul.config.mjs"), readFileSync(join(main, "agenthaul.config.mjs")));
  expect(runTrust(wt1, home).status).toBe(0);
  const cleanRecord = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
  expect(cleanRecord).toEqual({
    version: 1,
    key: canonicalMain,
    configPath: "agenthaul.config.mjs",
    hash: mainDigest.hash,
  });
  expect("worktrees" in cleanRecord).toBe(false);

  // Re-trusting main with a new digest replaces top-level hash and revokes the old main hash.
  writeFileSync(join(main, "agenthaul.config.mjs"), `export default { tools: { t: { description: "t", run: () => ({ v: 5 }) } } };`);
  expect(queryTrusted(main, home)).toBeUndefined();
  const mainDigest2 = computeConfigDigest(main, join(main, "agenthaul.config.mjs"));
  expect(runTrust(main, home).status).toBe(0);
  expect(queryTrusted(main, home)).toMatchObject({ root: canonicalMain, hash: mainDigest2.hash });
  expect(queryTrusted(wt1, home)).toBeUndefined();
});
