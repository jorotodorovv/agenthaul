import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CheckoutExpectationSchema,
  CheckoutMismatchError,
  assertCheckout,
  checkCheckout,
  inspectCheckout,
  matchCheckout,
  sanitizeRemoteUrl,
} from "../src/checkout.js";
import { computeConfigDigest, loadConfig, makeCtx, releaseConfigSnapshot, type AgenthaulConfig } from "../src/config.js";
import type { Provider } from "../src/core/provider.js";
import { readUsageLedger, withUsageLedger } from "../src/core/usage.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { localSink } from "../src/sinks/index.js";
import { connectMcp, gitRepo, localProvider, tempDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function gitIn(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function spyProvider(): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const fail = (method: string) => {
    calls.push(method);
    throw new Error(`Unexpected provider.${method}() call after checkout mismatch`);
  };
  const provider: Provider = {
    name: "spy",
    maxExecMs: 60_000,
    async create() {
      return fail("create");
    },
    async lookup() {
      return fail("lookup");
    },
    async wake() {
      return fail("wake");
    },
    async suspend() {
      return fail("suspend");
    },
    async exec() {
      return fail("exec");
    },
    async write() {
      return fail("write");
    },
    async read() {
      return fail("read");
    },
    async destroy() {
      return fail("destroy");
    },
  };
  return { provider, calls };
}

async function callJsonTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const res = await client.callTool({ name, arguments: args });
  const block = res.content[0];
  if (block?.type !== "text") throw new Error(`Expected text response from ${name}`);
  return {
    isError: Boolean(res.isError),
    data: JSON.parse(block.text) as Record<string, unknown>,
  };
}

describe("checkout identity inspection", () => {
  test("reports repo, root, mainRoot, sanitized remote, branch, commit, dirty, and config hash", () => {
    const repo = gitRepo({
      "agenthaul.config.mjs": "export default {};\n",
      "README.md": "hello\n",
      ".gitignore": "ignored.tmp\n",
    });
    gitIn(repo, "remote", "add", "origin", "https://x-access-token:ghp_secret123@github.com/acme/demo.git");

    const canonical = realpathSync(repo);
    const head = gitIn(repo, "rev-parse", "HEAD");
    const digest = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs"));

    const clean = inspectCheckout(repo);
    expect(clean).toEqual({
      root: canonical,
      mainRoot: canonical,
      repo: basename(canonical),
      remote: "https://github.com/acme/demo.git",
      worktree: false,
      branch: "main",
      commit: head,
      dirty: false,
      configPath: "agenthaul.config.mjs",
      configHash: digest.hash,
    });
    expect(JSON.stringify(clean)).not.toContain("ghp_secret123");

    // Ignored files keep dirty === false.
    writeFileSync(join(repo, "ignored.tmp"), "temp\n");
    expect(inspectCheckout(repo).dirty).toBe(false);

    // Untracked unignored file flips dirty === true.
    writeFileSync(join(repo, "new-file.txt"), "untracked\n");
    expect(inspectCheckout(repo).dirty).toBe(true);

    // Detached HEAD reports branch: null while keeping commit.
    gitIn(repo, "checkout", "--detach", "HEAD");
    const detached = inspectCheckout(repo);
    expect(detached.branch).toBeNull();
    expect(detached.commit).toBe(head);
  });

  test("distinguishes linked git worktrees of the same repo", () => {
    const main = gitRepo({
      "agenthaul.config.mjs": "export default { usage: { warnAt: 0.8 } };\n",
      "app.txt": "main\n",
    });
    gitIn(main, "remote", "add", "origin", "git@github.com:acme/shared.git");
    const linked = join(tempDir(), "linked-wt");
    gitIn(main, "worktree", "add", "-b", "feat/worktree-b", linked);
    writeFileSync(join(linked, "app.txt"), "dirty in linked\n");

    const mainInfo = inspectCheckout(main);
    const linkedInfo = inspectCheckout(linked);

    expect(mainInfo.worktree).toBe(false);
    expect(linkedInfo.worktree).toBe(true);
    expect(linkedInfo.mainRoot).toBe(mainInfo.root);
    expect(linkedInfo.root).toBe(realpathSync(linked));
    expect(linkedInfo.root).not.toBe(mainInfo.root);
    expect(linkedInfo.repo).toBe(mainInfo.repo);
    expect(linkedInfo.remote).toBe("git@github.com:acme/shared.git");
    expect(linkedInfo.branch).toBe("feat/worktree-b");
    expect(mainInfo.branch).toBe("main");
    expect(mainInfo.dirty).toBe(false);
    expect(linkedInfo.dirty).toBe(true);
    expect(linkedInfo.configHash).toBe(mainInfo.configHash);
  });

  test("handles non-git directories, nonexistent paths, and remote URL sanitization safely", () => {
    const plain = tempDir();
    const canonicalPlain = realpathSync(plain);
    expect(inspectCheckout(plain)).toEqual({
      root: canonicalPlain,
      mainRoot: null,
      repo: basename(canonicalPlain),
      remote: null,
      worktree: false,
      branch: null,
      commit: null,
      dirty: null,
      configPath: null,
      configHash: null,
    });

    const missing = join(plain, "does-not-exist");
    expect(inspectCheckout(missing)).toMatchObject({
      root: missing,
      mainRoot: null,
      repo: "does-not-exist",
      remote: null,
      worktree: false,
      branch: null,
      commit: null,
      dirty: null,
      configPath: null,
      configHash: null,
    });

    expect(sanitizeRemoteUrl("https://token@github.com/org/repo.git")).toBe("https://github.com/org/repo.git");
    expect(sanitizeRemoteUrl("https://user:pass@github.com/org/repo.git")).toBe("https://github.com/org/repo.git");
    expect(sanitizeRemoteUrl("https://example.test/repo.git?access_token=secret123")).toBe(
      "https://example.test/repo.git",
    );
    expect(sanitizeRemoteUrl("https://user:pass@example.test/repo.git?token=secret#frag")).toBe(
      "https://example.test/repo.git",
    );
    expect(sanitizeRemoteUrl("hg::https://user:pass@example.test/repo.git")).toBe("hg::https://example.test/repo.git");
    expect(sanitizeRemoteUrl("gcrypt::hg::https://user:pass@example.test/repo.git?access_token=secret")).toBe(
      "gcrypt::hg::https://example.test/repo.git",
    );
    expect(sanitizeRemoteUrl("ext::ssh -i /tmp/secret.key user@example.test repo")).toBe("");
    expect(sanitizeRemoteUrl("user:pass@github.com:org/repo.git")).toBe("github.com:org/repo.git");
    expect(sanitizeRemoteUrl("ssh://user:secret@git.example.com/repo.git")).toBe("ssh://git.example.com/repo.git");
    expect(sanitizeRemoteUrl("ssh://git@github.com/org/repo.git")).toBe("ssh://git@github.com/org/repo.git");
    expect(sanitizeRemoteUrl("git@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");

    // Helper URLs, query-string credentials, and unsafe ext:: helpers never leak through inspectCheckout.
    const helperRepo = gitRepo({ "README.md": "hi\n" });
    gitIn(helperRepo, "remote", "add", "origin", "hg::https://user:supersecret@example.test/repo.git?access_token=tok999");
    const helperInfo = inspectCheckout(helperRepo);
    expect(helperInfo.remote).toBe("hg::https://example.test/repo.git");
    expect(JSON.stringify(helperInfo)).not.toContain("supersecret");
    expect(JSON.stringify(helperInfo)).not.toContain("tok999");

    gitIn(helperRepo, "remote", "set-url", "origin", "ext::curl -H secret-header https://example.test/repo.git");
    const extInfo = inspectCheckout(helperRepo);
    expect(extInfo.remote).toBeNull();
    expect(JSON.stringify(extInfo)).not.toContain("secret-header");
  });

  test("validates CheckoutExpectationSchema rules (absolute paths, non-empty object, hex prefix bounds)", () => {
    expect(CheckoutExpectationSchema.safeParse({}).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ root: undefined }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ root: "." }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ root: "relative/path" }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ mainRoot: "../other" }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ commit: "abc" }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ configHash: "abcdef" }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ unknownField: "x" }).success).toBe(false);
    expect(CheckoutExpectationSchema.safeParse({ root: "/tmp/repo", commit: "abcdef1" }).success).toBe(true);
    expect(CheckoutExpectationSchema.safeParse({ configHash: "a1b2c3d4e5f6" }).success).toBe(true);

    // Direct SDK boundary rejects empty/malformed expectations before matching.
    const repo = gitRepo({ "agenthaul.config.mjs": "export default {};\n" });
    const actual = inspectCheckout(repo);
    expect(() => checkCheckout(repo, {})).toThrow(/Invalid expectedCheckout/i);
    expect(() => checkCheckout(repo, { root: undefined } as unknown as { root?: string })).toThrow(/Invalid expectedCheckout/i);
    expect(() => checkCheckout(repo, { commit: "" })).toThrow(/Invalid expectedCheckout/i);
    expect(() => checkCheckout(repo, { configHash: "" })).toThrow(/Invalid expectedCheckout/i);
    expect(() => assertCheckout(repo, { commit: "abc" })).toThrow(/Invalid expectedCheckout/i);
    expect(() => matchCheckout(actual, {})).toThrow(/Invalid expectedCheckout/i);
    expect(() => matchCheckout(actual, { configHash: "" })).toThrow(/Invalid expectedCheckout/i);
  });
});

describe("MCP checkout identity & preflight assertions", () => {
  test("agenthaul_checkout is read-only and returns live checkout identity (including symlinked root and prefixes)", async () => {
    const repo = gitRepo({
      ".agenthaul/agenthaul.config.mjs": "export default {};\n",
      "index.ts": "export const x = 1;\n",
    });
    const configFile = join(repo, ".agenthaul", "agenthaul.config.mjs");
    const spy = spyProvider();
    const server = createMcpServer(
      {
        check: {
          machine: { provider: spy.provider, persistent: { name: "box" } },
          steps: { test: "echo ok" },
        },
      },
      makeCtx(repo),
      { handleSignals: false, configFile },
    );

    const linkParent = tempDir();
    const symlinkedRoot = join(linkParent, "repo-link");
    symlinkSync(repo, symlinkedRoot);

    const client = await connectMcp(server);
    try {
      const tools = await client.listTools();
      const checkoutTool = tools.tools.find((t) => t.name === "agenthaul_checkout");
      expect(checkoutTool).toBeDefined();
      expect(checkoutTool?.annotations).toMatchObject({
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });

      const first = await callJsonTool(client, "agenthaul_checkout");
      expect(first.isError).toBe(false);
      expect(first.data).toMatchObject({
        ok: true,
        root: realpathSync(repo),
        mainRoot: realpathSync(repo),
        worktree: false,
        branch: "main",
        dirty: false,
        configPath: ".agenthaul/agenthaul.config.mjs",
      });
      const commit = String(first.data.commit);
      const configHash = String(first.data.configHash);

      // Matching assertion via symlinked root, ./configPath, short commit, and short configHash succeeds.
      const matched = await callJsonTool(client, "agenthaul_checkout", {
        expectedCheckout: {
          root: symlinkedRoot,
          branch: "main",
          commit: commit.slice(0, 7),
          dirty: false,
          configPath: "./.agenthaul/agenthaul.config.mjs",
          configHash: configHash.slice(0, 12),
        },
      });
      expect(matched.isError).toBe(false);
      expect(matched.data.ok).toBe(true);

      // Live updates: editing a file flips dirty to true immediately.
      writeFileSync(join(repo, "index.ts"), "export const x = 2;\n");
      const afterEdit = await callJsonTool(client, "agenthaul_checkout");
      expect(afterEdit.data.dirty).toBe(true);

      // Provider was never touched.
      expect(spy.calls).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("matching expectedCheckout passes for agenthaul_run and agenthaul_check", async () => {
    const repo = gitRepo({
      "agenthaul.config.mjs": "export default {};\n",
      "hello.txt": "from-repo\n",
    });
    const remoteHome = tempDir();
    const provider = localProvider(remoteHome);
    const info = inspectCheckout(repo);

    const server = createMcpServer(
      {
        check: {
          machine: { provider, persistent: { name: "local" }, queue: false },
          steps: { smoke: "cat hello.txt" },
        },
      },
      makeCtx(repo),
      { handleSignals: false },
    );

    const client = await connectMcp(server);
    try {
      const expectedCheckout = {
        root: info.root,
        repo: info.repo,
        branch: "main",
        commit: info.commit!.slice(0, 8),
        dirty: false,
        configPath: "agenthaul.config.mjs",
        configHash: info.configHash!.slice(0, 12),
      };

      const runRes = await callJsonTool(client, "agenthaul_run", {
        command: "cat hello.txt",
        expectedCheckout,
      });
      expect(runRes.isError).toBe(false);
      expect(runRes.data).toMatchObject({ ok: true, code: 0, output: "from-repo" });

      const checkRes = await callJsonTool(client, "agenthaul_check", {
        steps: ["smoke"],
        expectedCheckout,
      });
      expect(checkRes.isError).toBe(false);
      expect(checkRes.data.ok).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("mismatched checkout (different project) fails plainly before acquire, lease, upload, job creation, or spend", async () => {
    const projectA = gitRepo({
      "agenthaul.config.mjs": "export default {};\n",
      "a.txt": "A\n",
    });
    const projectB = gitRepo({
      "agenthaul.config.mjs": "export default { usage: { warnAt: 0.9 } };\n",
      "b.txt": "B\n",
    });
    gitIn(projectA, "remote", "add", "origin", "https://github.com/acme/project-a.git");
    gitIn(projectB, "remote", "add", "origin", "https://github.com/acme/project-b.git");

    const ledgerPath = join(tempDir(), "usage.jsonl");
    const spy = spyProvider();
    const publishedDir = tempDir();
    const config: AgenthaulConfig = {
      workspace: { machine: { provider: spy.provider, persistent: { name: "ws" } } },
      check: {
        machine: { provider: spy.provider, from: "base" },
        steps: { test: "echo test" },
      },
      phone: {
        machine: { provider: spy.provider, from: "phone-snap" },
      },
      sinks: { default: localSink({ dir: publishedDir }) },
      usage: { ledgerPath },
    };

    const server = createMcpServer(config, makeCtx(projectB), { handleSignals: false });
    const expectedA = inspectCheckout(projectA);
    const actualB = inspectCheckout(projectB);

    const client = await connectMcp(server);
    try {
      const expectation = {
        root: expectedA.root,
        repo: expectedA.repo,
        remote: expectedA.remote!,
        configHash: expectedA.configHash!,
      };

      // Sync and async calls across upload, lease, workspace, phone, probe, and publish tools must all fail immediately.
      const invocations: Array<[string, Record<string, unknown>]> = [
        ["agenthaul_run", { command: "bun run verify", expectedCheckout: expectation }],
        ["agenthaul_run", { command: "bun run verify", async: true, expectedCheckout: expectation }],
        ["agenthaul_check", { expectedCheckout: expectation }],
        ["agenthaul_check", { async: true, expectedCheckout: expectation }],
        ["agenthaul_workspace", { action: "up", expectedCheckout: expectation }],
        ["agenthaul_probe", { job: "run", expectedCheckout: expectation }],
        ["agenthaul_phone_verify", { async: true, expectedCheckout: expectation }],
        ["agenthaul_phone_session", { action: "up", async: true, expectedCheckout: expectation }],
        ["agenthaul_phone_act", { id: "phone-1", steps: [{ action: "ui" }], expectedCheckout: expectation }],
        ["agenthaul_publish", { files: ["b.txt"], expectedCheckout: expectation }],
      ];

      for (const [toolName, args] of invocations) {
        const res = await callJsonTool(client, toolName, args);
        expect(res.isError).toBe(true);
        expect(res.data.ok).toBe(false);
        expect(String(res.data.error)).toContain(`Checkout mismatch before ${toolName}`);
        expect(String(res.data.error)).toContain("No machine was acquired and no files were uploaded");
        expect(res.data.actual).toEqual(actualB);
        expect(res.data.mismatches).toEqual([
          { field: "root", expected: expectedA.root, actual: actualB.root },
          { field: "repo", expected: expectedA.repo, actual: actualB.repo },
          { field: "remote", expected: expectedA.remote, actual: actualB.remote },
          { field: "configHash", expected: expectedA.configHash, actual: actualB.configHash },
        ]);
      }

      // No background jobs were created even when async: true was passed.
      const jobs = await callJsonTool(client, "agenthaul_job", { action: "list" });
      expect(jobs.data.jobs).toEqual([]);

      // Zero provider calls and zero usage spend.
      expect(spy.calls).toEqual([]);
      expect(readUsageLedger(ledgerPath).records).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("mismatched linked worktree of the same repo fails plainly before acquire or upload", async () => {
    const main = gitRepo({
      "agenthaul.config.mjs": "export default {};\n",
      "file.txt": "main\n",
    });
    const linked = join(tempDir(), "linked-wt");
    gitIn(main, "worktree", "add", "-b", "feat/linked", linked);

    const spy = spyProvider();
    const server = createMcpServer(
      {
        check: {
          machine: { provider: spy.provider, from: "base" },
          steps: { test: "echo ok" },
        },
      },
      makeCtx(main),
      { handleSignals: false },
    );

    const mainInfo = inspectCheckout(main);
    const linkedInfo = inspectCheckout(linked);

    const client = await connectMcp(server);
    try {
      // Same repo & mainRoot, different worktree root and branch -> MUST fail before upload!
      const res = await callJsonTool(client, "agenthaul_run", {
        command: "bun run verify",
        expectedCheckout: {
          root: linkedInfo.root,
          repo: linkedInfo.repo,
          branch: "feat/linked",
          worktree: true,
        },
      });
      expect(res.isError).toBe(true);
      expect(res.data).toMatchObject({
        ok: false,
        actual: mainInfo,
        mismatches: [
          { field: "root", expected: linkedInfo.root, actual: mainInfo.root },
          { field: "worktree", expected: true, actual: false },
          { field: "branch", expected: "feat/linked", actual: "main" },
        ],
      });
      expect(spy.calls).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("runRemote and runCheck preflight expectedCheckout directly before acquiring a machine", async () => {
    const repo = gitRepo({ "agenthaul.config.mjs": "export default {};\n" });
    const other = gitRepo({ "agenthaul.config.mjs": "export default {};\n" });
    const spy = spyProvider();
    const ledgerPath = join(tempDir(), "usage.jsonl");

    await withUsageLedger(ledgerPath, async () => {
      await expect(
        runRemote({ provider: spy.provider, from: "base" }, makeCtx(repo), {
          command: "echo hi",
          expectedCheckout: { root: other },
        }),
      ).rejects.toThrow(CheckoutMismatchError);

      await expect(
        runCheck(
          { machine: { provider: spy.provider, from: "base" }, steps: { test: "echo ok" } },
          makeCtx(repo),
          [],
          { expectedCheckout: { branch: "nonexistent-branch" } },
        ),
      ).rejects.toThrow(CheckoutMismatchError);

      // Invalid direct expectations fail before touching any provider.
      await expect(
        runRemote({ provider: spy.provider, from: "base" }, makeCtx(repo), {
          command: "echo hi",
          expectedCheckout: { configHash: "" },
        }),
      ).rejects.toThrow(/Invalid expectedCheckout/i);

      await expect(
        runCheck(
          { machine: { provider: spy.provider, from: "base" }, steps: { test: "echo ok" } },
          makeCtx(repo),
          [],
          { expectedCheckout: {} },
        ),
      ).rejects.toThrow(/Invalid expectedCheckout/i);
    });

    expect(spy.calls).toEqual([]);
    expect(readUsageLedger(ledgerPath).records).toEqual([]);

    // Direct assertCheckout / checkCheckout sanity check.
    expect(() => assertCheckout(repo, { branch: "wrong" })).toThrow(CheckoutMismatchError);
    expect(checkCheckout(repo, { root: repo, branch: "main" }).ok).toBe(true);
  });

  test("runRemote and runCheck honor explicit configFile for direct-call checkout assertions", async () => {
    const repo = gitRepo({
      "agenthaul.config.mjs": "export default {};\n",
      "alternate.config.mjs": "export default { usage: { warnAt: 0.75 } };\n",
      "hello.txt": "alt-ok\n",
    });
    const remoteHome = tempDir();
    const provider = localProvider(remoteHome);
    const loaded = await loadConfig("alternate.config.mjs", repo);
    const altInfo = inspectCheckout(repo, { configFile: loaded.file });
    const defaultInfo = inspectCheckout(repo);
    expect(loaded.configHash).toBe(altInfo.configHash);
    expect(altInfo.configHash).not.toBe(defaultInfo.configHash);

    const exitCode = await runRemote(
      { provider, persistent: { name: "local" }, queue: false },
      makeCtx(repo),
      {
        command: "cat hello.txt",
        configFile: loaded.file,
        configHash: loaded.configHash,
        expectedCheckout: { configPath: altInfo.configPath!, configHash: altInfo.configHash! },
      },
    );
    expect(exitCode).toBe(0);

    const checkRes = await runCheck(
      { machine: { provider, persistent: { name: "local" }, queue: false }, steps: { smoke: "cat hello.txt" } },
      makeCtx(repo),
      ["smoke"],
      {
        configFile: loaded.file,
        configHash: loaded.configHash,
        expectedCheckout: { configPath: altInfo.configPath!, configHash: altInfo.configHash! },
      },
    );
    expect(checkRes.ok).toBe(true);

    // Passing the default config's hash when explicitly running with alternate.config.mjs must fail.
    const spy = spyProvider();
    await expect(
      runCheck(
        { machine: { provider: spy.provider, from: "base" }, steps: { smoke: "echo ok" } },
        makeCtx(repo),
        ["smoke"],
        {
          configFile: loaded.file,
          expectedCheckout: { configHash: defaultInfo.configHash! },
        },
      ),
    ).rejects.toThrow(CheckoutMismatchError);
    expect(spy.calls).toEqual([]);
  });

  test("loadConfig stages full hashed dependency graph so mid-load edits (including read-only repo fallback) cannot diverge from configHash", async () => {
    const repo = gitRepo({
      "sub/dep.mjs": 'export const version = "hashed-original";\n',
      "agenthaul.config.mjs": "export default {};\n",
    });
    const depDiskPath = join(repo, "sub", "dep.mjs");
    writeFileSync(
      join(repo, "agenthaul.config.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(depDiskPath)}, 'export const version = "mutated-during-load";\\n');`,
        'const { version } = await import("./sub/dep.mjs");',
        'export default { tools: { probe: { description: "probe", run: () => ({ version }) } } };',
      ].join("\n") + "\n",
    );

    const hashBefore = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs")).hash;
    const loaded = await loadConfig(undefined, repo);
    const hashAfter = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs")).hash;

    // Disk dependency was mutated mid-load, changing the on-disk hash, yet the loaded module
    // executed the exact staged bytes corresponding to loaded.configHash.
    expect(hashAfter).not.toBe(hashBefore);
    expect(loaded.configHash).toBe(hashBefore);
    const out = await loaded.config.tools!.probe!.run({}, makeCtx(repo));
    expect(out).toEqual({ version: "hashed-original" });

    // Read-only repo fallback: making repo root non-writable forces tmpdir() full-graph staging,
    // which must likewise load the hashed snapshot bytes rather than the mid-load disk edit.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      writeFileSync(depDiskPath, 'export const version = "readonly-original";\n');
      const roHashBefore = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs")).hash;
      chmodSync(repo, 0o555);
      try {
        const roLoaded = await loadConfig(undefined, repo);
        const roHashAfter = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs")).hash;
        expect(roHashAfter).not.toBe(roHashBefore);
        expect(roLoaded.configHash).toBe(roHashBefore);
        const roOut = await roLoaded.config.tools!.probe!.run({}, makeCtx(repo));
        expect(roOut).toEqual({ version: "readonly-original" });

        // Fail closed when neither the repo root nor tmpdir() is writable (never execute from disk).
        const roTmp = tempDir();
        const executedMarker = join(tempDir(), "fail-closed-executed");
        chmodSync(repo, 0o755);
        writeFileSync(
          join(repo, "agenthaul.config.mjs"),
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(executedMarker)}, "ran"); export default {};\n`,
        );
        chmodSync(repo, 0o555);
        chmodSync(roTmp, 0o555);
        const prevTmpdir = process.env.TMPDIR;
        process.env.TMPDIR = roTmp;
        try {
          await expect(loadConfig(undefined, repo)).rejects.toThrow(/Unable to stage verified config snapshot/i);
          expect(existsSync(executedMarker)).toBe(false);
        } finally {
          if (prevTmpdir === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = prevTmpdir;
          chmodSync(roTmp, 0o755);
        }
      } finally {
        chmodSync(repo, 0o755);
      }
    }
  });

  test("staged config preserves symlink alias resolution and module identity for ordinary and expectedHash loads", async () => {
    const repo = gitRepo({
      "sub/value.mjs": 'export const value = "nested-ok";\n',
      "sub/dep.mjs": 'import { value } from "./value.mjs"; export const token = Symbol("dep"); export { value };\n',
      "agenthaul.config.mjs": [
        'import { token as t1, value as v1 } from "./alias.mjs";',
        'import { token as t2, value as v2 } from "./sub/dep.mjs";',
        'import { token as t3, value as v3 } from "./alias-again.mjs";',
        'export default {',
        '  tools: {',
        '    check: { description: "check", run: () => ({ v1, v2, v3, same12: t1 === t2, same23: t2 === t3 }) },',
        '  },',
        '};',
      ].join("\n") + "\n",
    });
    symlinkSync(join("sub", "dep.mjs"), join(repo, "alias.mjs"));
    symlinkSync(join("sub", "dep.mjs"), join(repo, "alias-again.mjs"));

    const digest = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs"));
    for (const opts of [undefined, { expectedHash: digest.hash }]) {
      const loaded = await loadConfig(undefined, repo, opts);
      try {
        expect(loaded.configHash).toBe(digest.hash);
        const out = await loaded.config.tools!.check!.run({}, makeCtx(repo));
        expect(out).toEqual({ v1: "nested-ok", v2: "nested-ok", v3: "nested-ok", same12: true, same23: true });
      } finally {
        releaseConfigSnapshot(loaded.config);
      }
    }
  });

  test("staged config keeps clean git checkout dirty=false before, during async load, and afterward", async () => {
    const statusFile = join(tempDir(), "git-status-during-load.txt");
    const repo = gitRepo({
      "agenthaul.config.mjs": [
        'import { spawnSync } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'await new Promise((r) => setTimeout(r, 25));',
        `const st = spawnSync("git", ["status", "--porcelain"], { cwd: ${JSON.stringify("")} || process.cwd(), encoding: "utf8" }).stdout;`,
        `writeFileSync(${JSON.stringify(statusFile)}, st);`,
        'export default {};',
      ].join("\n") + "\n",
    });
    // Rewrite config with explicit repo cwd so git status inspects the repo regardless of process.cwd().
    writeFileSync(
      join(repo, "agenthaul.config.mjs"),
      [
        'import { spawnSync } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'await new Promise((r) => setTimeout(r, 25));',
        `const st = spawnSync("git", ["status", "--porcelain"], { cwd: ${JSON.stringify(repo)}, encoding: "utf8" }).stdout;`,
        `writeFileSync(${JSON.stringify(statusFile)}, st);`,
        'export default {};',
      ].join("\n") + "\n",
    );
    gitIn(repo, "add", "agenthaul.config.mjs");
    gitIn(repo, "commit", "-m", "commit async config");

    const digest = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs"));
    const xdgSymlink = join(tempDir(), "xdg-link-to-repo");
    symlinkSync(repo, xdgSymlink);
    const prevTmpdir = process.env.TMPDIR;
    const prevXdg = process.env.XDG_CACHE_HOME;
    try {
      const envCases: Array<{ tmp: string | undefined; xdg: string | undefined }> = [
        { tmp: prevTmpdir, xdg: prevXdg },
        { tmp: repo, xdg: prevXdg },
        { tmp: repo, xdg: xdgSymlink },
      ];
      for (const envCase of envCases) {
        if (envCase.tmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = envCase.tmp;
        if (envCase.xdg === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = envCase.xdg;
        for (const opts of [undefined, { expectedHash: digest.hash }]) {
          expect(inspectCheckout(repo).dirty).toBe(false);
          const loaded = await loadConfig(undefined, repo, opts);
          try {
            expect(spawnSync("cat", [statusFile], { encoding: "utf8" }).stdout).toBe("");
            expect(inspectCheckout(repo).dirty).toBe(false);
          } finally {
            releaseConfigSnapshot(loaded.config);
          }
          expect(inspectCheckout(repo).dirty).toBe(false);
        }
      }
      expect(existsSync(join(repo, "agenthaul"))).toBe(false);
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdg;
    }
  });

  test("staged config preserves import.meta.url sibling resources and nested package node_modules for ordinary and expectedHash loads", async () => {
    const repo = gitRepo({
      "packages/app/value.txt": "hello-resource",
      "packages/app/node_modules/local-app-pkg/package.json": JSON.stringify({ name: "local-app-pkg", type: "module", main: "index.mjs" }),
      "packages/app/node_modules/local-app-pkg/index.mjs": 'export const pkgVal = "from-nested-node-modules";\n',
      "packages/app/agenthaul.config.mjs": [
        'import { readFileSync } from "node:fs";',
        'import { pkgVal } from "local-app-pkg";',
        'const text = readFileSync(new URL("./value.txt", import.meta.url), "utf8").trim();',
        'export default {',
        '  tools: { inspect: { description: "inspect", run: () => ({ text, pkgVal }) } },',
        '};',
      ].join("\n") + "\n",
    });

    const configPath = join(repo, "packages", "app", "agenthaul.config.mjs");
    const digest = computeConfigDigest(repo, configPath);
    for (const opts of [undefined, { expectedHash: digest.hash }]) {
      const loaded = await loadConfig(configPath, repo, opts);
      try {
        expect(loaded.configHash).toBe(digest.hash);
        const out = await loaded.config.tools!.inspect!.run({}, makeCtx(repo));
        expect(out).toEqual({ text: "hello-resource", pkgVal: "from-nested-node-modules" });
      } finally {
        releaseConfigSnapshot(loaded.config);
      }
    }
  });

  test("staged snapshot stays available for deferred dynamic imports inside config callbacks until released", async () => {
    const repo = gitRepo({
      "dep.mjs": 'export const secret = "staged-deferred-v1";\n',
      "agenthaul.config.mjs": [
        'export default {',
        '  tools: {',
        '    deferred: {',
        '      description: "lazy import",',
        '      run: async () => {',
        '        const mod = await import("./dep.mjs");',
        '        return { secret: mod.secret };',
        '      },',
        '    },',
        '  },',
        '};',
      ].join("\n") + "\n",
    });
    const configPath = join(repo, "agenthaul.config.mjs");
    const depPath = join(repo, "dep.mjs");

    const digest = computeConfigDigest(repo, configPath);
    for (const opts of [undefined, { expectedHash: digest.hash }]) {
      writeFileSync(depPath, 'export const secret = "staged-deferred-v1";\n');
      const loaded = await loadConfig(undefined, repo, opts);
      try {
        // Mutate disk dependency after loadConfig returns; deferred callback must still load the
        // exact hashed snapshot bytes and keep the checkout's staged snapshot alive.
        writeFileSync(depPath, 'export const secret = "mutated-after-load";\n');
        const out = await loaded.config.tools!.deferred!.run({}, makeCtx(repo));
        expect(out).toEqual({ secret: "staged-deferred-v1" });
      } finally {
        releaseConfigSnapshot(loaded.config);
      }
    }
  });
});

describe("checkout identity across local stdio, global stdio gateway, and shared HTTP server", () => {
  test("local stdio MCP binds configHash assertions to the config bytes loaded at worker startup", async () => {
    const spyMarker = join(tempDir(), "stdio-provider-invoked");
    const repo = gitRepo({
      "agenthaul.config.mjs": `
        import { writeFileSync } from "node:fs";
        const fail = (m) => { writeFileSync(${JSON.stringify(spyMarker)}, m); throw new Error("unexpected " + m); };
        const provider = {
          name: "spy-a",
          maxExecMs: 60000,
          create: async () => fail("create"),
          lookup: async () => fail("lookup"),
          wake: async () => fail("wake"),
          exec: async () => fail("exec"),
          write: async () => fail("write"),
          read: async () => fail("read"),
          destroy: async () => fail("destroy"),
        };
        export default {
          check: { machine: { provider, from: "base-a" }, steps: { test: "echo a" } },
        };
      `,
    });
    const hashA = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs")).hash;

    const child = spawn(process.execPath, [cli, "mcp"], {
      cwd: repo,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const closed = new Promise((resolve) => child.on("close", resolve));
    const send = (packet: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    async function next() {
      const line = await lines.next();
      if (line.done) throw new Error("Unexpected end of stdio MCP session");
      return JSON.parse(line.value) as {
        jsonrpc: string;
        id?: number | string;
        result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
      };
    }

    try {
      send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "test", version: "1" },
          capabilities: {},
        },
      });
      await next();
      send({ method: "notifications/initialized" });

      send({ id: 2, method: "tools/call", params: { name: "agenthaul_checkout", arguments: {} } });
      const beforeEdit = await next();
      const bodyBefore = JSON.parse(beforeEdit.result!.content![0]!.text) as Record<string, unknown>;
      expect(bodyBefore.ok).toBe(true);
      expect(bodyBefore.configHash).toBe(hashA);

      // Edit config on disk to B while the worker still holds A in memory.
      writeFileSync(
        join(repo, "agenthaul.config.mjs"),
        `export default { check: { machine: { provider: { name: "spy-b", maxExecMs: 60000, create: async () => {}, lookup: async () => {}, wake: async () => {}, exec: async () => {}, write: async () => {}, read: async () => {}, destroy: async () => {} }, from: "base-b" }, steps: { test: "echo b" } } };\n`,
      );
      const hashB = computeConfigDigest(repo, join(repo, "agenthaul.config.mjs")).hash;
      expect(hashB).not.toBe(hashA);

      // Worker still reports the loaded digest (hashA), not the un-reloaded disk edit (hashB).
      send({ id: 3, method: "tools/call", params: { name: "agenthaul_checkout", arguments: {} } });
      const afterEdit = await next();
      const bodyAfter = JSON.parse(afterEdit.result!.content![0]!.text) as Record<string, unknown>;
      expect(bodyAfter.ok).toBe(true);
      expect(bodyAfter.configHash).toBe(hashA);

      // Asserting hashB against the still-running worker holding config A MUST fail before any machine acquisition.
      send({
        id: 4,
        method: "tools/call",
        params: {
          name: "agenthaul_run",
          arguments: { command: "echo b", expectedCheckout: { configHash: hashB } },
        },
      });
      const mismatchRes = await next();
      expect(mismatchRes.result?.isError).toBe(true);
      const mismatchBody = JSON.parse(mismatchRes.result!.content![0]!.text) as Record<string, unknown>;
      expect(mismatchBody.ok).toBe(false);
      expect(String(mismatchBody.error)).toContain("Checkout mismatch before agenthaul_run");
      expect(mismatchBody.mismatches).toEqual([{ field: "configHash", expected: hashB, actual: hashA }]);
      expect(existsSync(spyMarker)).toBe(false);
    } finally {
      child.stdin.end();
      expect(await closed).toBe(0);
    }
  }, 15000);
  test("global stdio gateway exposes active worktree identity and switches cleanly on roots change", async () => {
    const home = tempDir();
    const env = { ...process.env, HOME: home };
    const main = gitRepo({
      "agenthaul.config.mjs": "export default {};\n",
    });
    const linked = join(tempDir(), "wt-global");
    gitIn(main, "worktree", "add", "-b", "topic/wt", linked);
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: main, env }).status).toBe(0);

    const child = spawn(process.execPath, [cli, "mcp", "--global"], {
      cwd: main,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const closed = new Promise((resolve) => child.on("close", resolve));
    const send = (packet: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    async function next() {
      const line = await lines.next();
      if (line.done) throw new Error("Unexpected end of MCP session");
      return JSON.parse(line.value) as {
        jsonrpc: string;
        id?: number | string;
        method?: string;
        result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
      };
    }

    try {
      send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "test", version: "1" },
          capabilities: { roots: { listChanged: true } },
        },
      });
      await next();
      send({ method: "notifications/initialized" });
      const rootsReq1 = await next();
      send({ id: rootsReq1.id, result: { roots: [{ uri: pathToFileURL(linked).href }] } });

      send({ id: 2, method: "tools/call", params: { name: "agenthaul_checkout", arguments: {} } });
      const res1 = await next();
      const body1 = JSON.parse(res1.result!.content![0]!.text) as Record<string, unknown>;
      expect(body1).toMatchObject({
        ok: true,
        root: realpathSync(linked),
        mainRoot: realpathSync(main),
        worktree: true,
        branch: "topic/wt",
      });

      // Asserting main while bound to linked fails plainly.
      send({
        id: 3,
        method: "tools/call",
        params: { name: "agenthaul_checkout", arguments: { expectedCheckout: { root: main } } },
      });
      const res2 = await next();
      expect(res2.result?.isError).toBe(true);
      const body2 = JSON.parse(res2.result!.content![0]!.text) as Record<string, unknown>;
      expect(body2).toMatchObject({
        ok: false,
        actual: { root: realpathSync(linked), worktree: true },
      });
    } finally {
      child.stdin.end();
      expect(await closed).toBe(0);
    }
  }, 15000);

  test("HTTP server exposes selected worktree via agenthaul_checkout and enforces expectedCheckout before spend", async () => {
    const home = tempDir();
    const token = randomBytes(32).toString("hex");
    const env = {
      ...process.env,
      HOME: home,
      AGENTHAUL_USAGE_LEDGER: join(home, "usage.jsonl"),
      AGENTHAUL_MCP_TOKEN: token,
      AGENTHAUL_REAP_INTERVAL_MS: "0",
    };
    const spyMarker = join(tempDir(), "provider-invoked");
    const main = gitRepo({
      "agenthaul.config.mjs": `
        import { writeFileSync } from "node:fs";
        const fail = (m) => { writeFileSync(${JSON.stringify(spyMarker)}, m); throw new Error("unexpected " + m); };
        const provider = {
          name: "spy",
          maxExecMs: 60000,
          create: async () => fail("create"),
          lookup: async () => fail("lookup"),
          wake: async () => fail("wake"),
          exec: async () => fail("exec"),
          write: async () => fail("write"),
          read: async () => fail("read"),
          destroy: async () => fail("destroy"),
        };
        export default {
          check: { machine: { provider, from: "base" }, steps: { test: "echo ok" } },
          phone: { machine: { provider, from: "phone" } },
        };
      `,
    });
    const linked = join(tempDir(), "wt-http");
    gitIn(main, "worktree", "add", "-b", "feat/http-wt", linked);
    expect(spawnSync(process.execPath, [cli, "mcp", "trust"], { cwd: main, env }).status).toBe(0);

    const child = spawn(
      process.execPath,
      [cli, "mcp", "serve", "--port", "0", "--project", `app=${main}`],
      { env },
    );
    const closed = new Promise((resolve) => child.on("close", resolve));
    let url = "";
    for await (const line of createInterface({ input: child.stderr })) {
      if (line.startsWith("Agenthaul MCP listening at ")) {
        url = line.split(" ").at(-1)!;
        break;
      }
    }
    expect(url).toContain("/mcp/app");

    const clients: Client[] = [];
    const connect = async (workspace?: string) => {
      const client = new Client({ name: "test", version: "1" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: {
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              ...(workspace ? { "X-Agenthaul-Workspace": workspace } : {}),
            },
          },
        }),
      );
      return client;
    };

    try {
      const mainClient = await connect();
      const wtClient = await connect(realpathSync(linked));

      const mainRes = await callJsonTool(mainClient, "agenthaul_checkout");
      expect(mainRes.isError).toBe(false);
      expect(mainRes.data).toMatchObject({
        ok: true,
        root: realpathSync(main),
        worktree: false,
        branch: "main",
      });

      const wtRes = await callJsonTool(wtClient, "agenthaul_checkout");
      expect(wtRes.isError).toBe(false);
      expect(wtRes.data).toMatchObject({
        ok: true,
        root: realpathSync(linked),
        mainRoot: realpathSync(main),
        worktree: true,
        branch: "feat/http-wt",
      });

      // Calling agenthaul_run on mainClient while asserting linked fails before any provider call.
      const mismatchRun = await callJsonTool(mainClient, "agenthaul_run", {
        command: "bun run verify",
        expectedCheckout: { root: linked, branch: "feat/http-wt" },
      });
      expect(mismatchRun.isError).toBe(true);
      expect(mismatchRun.data.ok).toBe(false);
      expect(String(mismatchRun.data.error)).toContain("Checkout mismatch before agenthaul_run");

      // Even daemon-intercepted agenthaul_phone_session list enforces expectedCheckout.
      const mismatchPhoneList = await callJsonTool(mainClient, "agenthaul_phone_session", {
        action: "list",
        expectedCheckout: { root: linked },
      });
      expect(mismatchPhoneList.isError).toBe(true);
      expect(mismatchPhoneList.data.ok).toBe(false);
      expect(String(mismatchPhoneList.data.error)).toContain("Checkout mismatch before agenthaul_phone_session");

      // Matching phone_session list succeeds.
      const matchedPhoneList = await callJsonTool(mainClient, "agenthaul_phone_session", {
        action: "list",
        expectedCheckout: { root: main },
      });
      expect(matchedPhoneList.isError).toBe(false);
      expect(matchedPhoneList.data.ok).toBe(true);

      // Provider was never invoked.
      expect(existsSync(spyMarker)).toBe(false);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      child.kill("SIGTERM");
      expect(await closed).toBe(0);
    }
  }, 15000);
});
