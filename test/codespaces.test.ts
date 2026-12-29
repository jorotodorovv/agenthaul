import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDisplayName,
  classifyGhError,
  codespaces,
  parseDisplayName,
  parseGitHubRepo,
  parseSshConfig,
  stateOf,
  type CodespacesOptions,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
} from "../src/providers/codespaces.js";
import { CREATE_ID_LABEL, CREATE_SUFFIX_LABEL, createIdSuffix, matchesCreateId } from "../src/core/machine.js";
import { isNotFound, ProviderError } from "../src/core/provider.js";

interface RecordedCall {
  cmd: string;
  args: string[];
  stdin?: Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const ok = (stdout: string | Uint8Array = "", stderr = ""): CommandResult => ({
  code: 0,
  stdout: typeof stdout === "string" ? Buffer.from(stdout) : Buffer.from(stdout),
  stderr: Buffer.from(stderr),
});

const errRes = (code: number, stderr = "", stdout = ""): CommandResult => ({
  code,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(stderr),
});

const sshConfigFor = (id: string, branch = "main") => `Host cs.${id}.${branch}
\tUser codespace
\tProxyCommand /usr/bin/gh cs ssh -c ${id} --stdio -- -i /home/u/.ssh/codespaces.auto
\tUserKnownHostsFile=/dev/null
\tStrictHostKeyChecking no
\tLogLevel quiet
\tControlMaster auto
\tIdentityFile /home/u/.ssh/codespaces.auto
`;

const tempDirs: string[] = [];

function makeControlDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agenthaul-cs-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function harness(
  handler: (call: RecordedCall, index: number) => CommandResult | Promise<CommandResult>,
  options: Omit<CodespacesOptions, "run" | "controlDir"> = {},
) {
  const calls: RecordedCall[] = [];
  const controlDir = makeControlDir();
  const run: CommandRunner = async (cmd, args, cmdOptions?: CommandOptions) => {
    const call: RecordedCall = {
      cmd,
      args: [...args],
      ...(cmdOptions?.stdin !== undefined ? { stdin: cmdOptions.stdin } : {}),
      ...(cmdOptions?.signal !== undefined ? { signal: cmdOptions.signal } : {}),
      ...(cmdOptions?.timeoutMs !== undefined ? { timeoutMs: cmdOptions.timeoutMs } : {}),
    };
    const index = calls.push(call) - 1;
    return handler(call, index);
  };
  const provider = codespaces({
    pollIntervalMs: 5,
    readyTimeoutMs: 5_000,
    ...options,
    controlDir,
    run,
  });
  return { calls, controlDir, provider };
}

describe("codespaces helpers", () => {
  test("stateOf maps all GitHub Codespaces API states", () => {
    expect(stateOf("Available")).toBe("running");
    for (const s of ["Starting", "Queued", "Provisioning", "Rebuilding", "Updating", "Created", "Awaiting", "Exporting"]) {
      expect(stateOf(s)).toBe("starting");
    }
    for (const s of ["Shutdown", "ShuttingDown", "Archived", "Unavailable", "Failed", "Moved", "Unknown", "Deleted"]) {
      expect(stateOf(s)).toBe("stopped");
    }
  });

  test("parseGitHubRepo handles HTTPS, SCP-style SSH, and ssh:// URLs", () => {
    expect(parseGitHubRepo("https://github.com/octocat/hello-world.git\n")).toBe("octocat/hello-world");
    expect(parseGitHubRepo("https://github.com/octocat/hello-world")).toBe("octocat/hello-world");
    expect(parseGitHubRepo("https://token@github.com/octocat/hello-world.git")).toBe("octocat/hello-world");
    expect(parseGitHubRepo("git@github.com:octocat/hello-world.git")).toBe("octocat/hello-world");
    expect(parseGitHubRepo("git@github.com:octocat/hello-world")).toBe("octocat/hello-world");
    expect(parseGitHubRepo("ssh://git@github.com:22/octocat/hello-world.git")).toBe("octocat/hello-world");
    expect(parseGitHubRepo("not a url")).toBeUndefined();
    expect(parseGitHubRepo("")).toBeUndefined();
  });

  test("buildDisplayName and parseDisplayName round-trip labels and lifetime within 48 chars", () => {
    const withLife = buildDisplayName({ agenthaul: "conformance" }, 20, "a1b2");
    expect(withLife).toBe("agenthaul-conformance-20m-a1b2");
    expect(withLife.length).toBeLessThanOrEqual(48);
    expect(parseDisplayName(withLife)).toEqual({
      labels: { agenthaul: "conformance", agenthaul_lifetime_minutes: "20", [CREATE_SUFFIX_LABEL]: "a1b2" },
      lifetimeMinutes: 20,
    });

    const noLife = buildDisplayName({ agenthaul: "check" }, undefined, "cafe");
    expect(noLife).toBe("agenthaul-check-cafe");
    expect(parseDisplayName(noLife)).toEqual({ labels: { agenthaul: "check", [CREATE_SUFFIX_LABEL]: "cafe" } });

    const veryLong = buildDisplayName({ agenthaul: "x".repeat(80) }, 120, "dead");
    expect(veryLong.length).toBeLessThanOrEqual(48);
    expect(parseDisplayName(veryLong).lifetimeMinutes).toBe(120);

    // Non-agenthaul display names yield empty labels so reap never touches them.
    expect(parseDisplayName("my-dev-box")).toEqual({ labels: {} });
    expect(parseDisplayName(undefined)).toEqual({ labels: {} });
  });

  test("parseSshConfig selects the matching Host stanza", () => {
    const multi = sshConfigFor("other-cs-1", "dev") + "\n" + sshConfigFor("target-cs-2", "feat");
    const parsed = parseSshConfig(multi, "target-cs-2");
    expect(parsed.host).toBe("cs.target-cs-2.feat");
    expect(parsed.config).toContain("-c target-cs-2 --stdio");
    expect(parsed.config).not.toContain("other-cs-1");

    expect(() => parseSshConfig("no host entries here", "x")).toThrow(ProviderError);
  });

  test("classifyGhError maps CLI errors to ProviderErrorCode", () => {
    expect(classifyGhError("view", "HTTP 404: Not Found").code).toBe("not_found");
    expect(classifyGhError("delete", "no codespace found with name foo").code).toBe("not_found");
    expect(classifyGhError("create", "HTTP 429: API rate limit exceeded").code).toBe("quota");
    expect(classifyGhError("create", "spending limit reached for Codespaces").code).toBe("quota");
    expect(classifyGhError("create", "maximum number of codespaces reached").code).toBe("quota");
    expect(classifyGhError("list", "HTTP 503: Service Unavailable").code).toBe("unavailable");
    expect(classifyGhError("list", "dial tcp: lookup api.github.com: no such host").code).toBe("unavailable");
    expect(classifyGhError("create", "context deadline exceeded: timed out").code).toBe("timeout");
    expect(classifyGhError("create", "HTTP 422: Validation Failed").code).toBe("invalid");
    expect(classifyGhError("list", "To get started with GitHub CLI, please run: gh auth login").code).toBe("invalid");
    expect(classifyGhError("create", "something unexpected happened").code).toBe("provider");
  });

  test("constructor validates invalid options", () => {
    expect(() => codespaces({ repo: "not-a-repo" })).toThrow(ProviderError);
    try {
      codespaces({ repo: "bad" });
    } catch (e) {
      expect((e as ProviderError).code).toBe("invalid");
    }
    expect(() => codespaces({ idleTimeoutMinutes: 0 })).toThrow(ProviderError);
    expect(() => codespaces({ retentionPeriodHours: -1 })).toThrow(ProviderError);
    expect(() => codespaces({ retentionPeriodHours: 721 })).toThrow(ProviderError);
  });
});

describe("codespaces provider", () => {
  test("create passes flags, clamps idle timeout, waits until Available and SSH-ready", async () => {
    let listCalls = 0;
    let sshProbes = 0;
    const { provider, calls } = harness(
      (call) => {
        if (call.cmd === "gh" && call.args[1] === "create") {
          return ok("urban-space-waffle-123\n");
        }
        if (call.cmd === "gh" && call.args[1] === "list") {
          listCalls++;
          const state = listCalls === 1 ? "Provisioning" : "Available";
          return ok(JSON.stringify([{ name: "urban-space-waffle-123", displayName: "agenthaul-check-10m-abcd", state }]));
        }
        if (call.cmd === "gh" && call.args[1] === "ssh" && call.args.includes("--config")) {
          return ok(sshConfigFor("urban-space-waffle-123", "feat/x"));
        }
        if (call.cmd === "ssh") {
          sshProbes++;
          if (sshProbes === 1) return errRes(255, "connection refused");
          return ok("");
        }
        throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
      },
      {
        repo: "acme/app",
        branch: "feat/x",
        machine: "standardLinux32gb",
        devcontainerPath: ".devcontainer/default.json",
        location: "WestEurope",
        idleTimeoutMinutes: 20,
        retentionPeriodHours: 0,
      },
    );

    const id = await provider.create({
      from: ".devcontainer/ci/devcontainer.json",
      lifetimeMinutes: 10,
      labels: { agenthaul: "check" },
    });

    expect(id).toBe("urban-space-waffle-123");
    const createCall = calls.find((c) => c.cmd === "gh" && c.args[1] === "create")!;
    expect(createCall.args).toContain("--repo");
    expect(createCall.args[createCall.args.indexOf("--repo") + 1]).toBe("acme/app");
    expect(createCall.args[createCall.args.indexOf("--branch") + 1]).toBe("feat/x");
    expect(createCall.args[createCall.args.indexOf("--machine") + 1]).toBe("standardLinux32gb");
    expect(createCall.args[createCall.args.indexOf("--devcontainer-path") + 1]).toBe(".devcontainer/ci/devcontainer.json");
    expect(createCall.args[createCall.args.indexOf("--location") + 1]).toBe("WestEurope");
    // idleTimeoutMinutes (20) capped by lifetimeMinutes (10) -> 10m
    expect(createCall.args[createCall.args.indexOf("--idle-timeout") + 1]).toBe("10m");
    expect(createCall.args[createCall.args.indexOf("--retention-period") + 1]).toBe("0h");
    expect(createCall.args).toContain("--default-permissions");
    const displayName = createCall.args[createCall.args.indexOf("--display-name") + 1]!;
    expect(displayName).toMatch(/^agenthaul-check-10m-[0-9a-f]{4}$/);
    expect(listCalls).toBe(2);
    expect(sshProbes).toBe(2);
  });

  test("create detects repo from git remote get-url origin when omitted, or throws invalid", async () => {
    const { provider, calls } = harness((call) => {
      if (call.cmd === "git" && call.args[0] === "remote") return ok("git@github.com:org/repo.git\n");
      if (call.cmd === "gh" && call.args[1] === "create") return ok("cs-auto-1\n");
      if (call.cmd === "gh" && call.args[1] === "list") {
        return ok(JSON.stringify([{ name: "cs-auto-1", displayName: "agenthaul-run-1234", state: "Available" }]));
      }
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-auto-1"));
      if (call.cmd === "ssh") return ok("");
      throw new Error(`Unexpected call: ${call.cmd}`);
    });

    expect(await provider.create({ labels: { agenthaul: "run" } })).toBe("cs-auto-1");
    const createCall = calls.find((c) => c.cmd === "gh" && c.args[1] === "create")!;
    expect(createCall.args[createCall.args.indexOf("--repo") + 1]).toBe("org/repo");
    // Default lifetime (60m) is encoded in the display name; default idle timeout is 15m and retention is 0h.
    expect(createCall.args[createCall.args.indexOf("--display-name") + 1]).toMatch(/^agenthaul-run-60m-[0-9a-f]{4}$/);
    expect(createCall.args[createCall.args.indexOf("--idle-timeout") + 1]).toBe("15m");
    expect(createCall.args[createCall.args.indexOf("--retention-period") + 1]).toBe("0h");

    // When git remote fails, create throws an invalid ProviderError
    const noGit = harness(() => errRes(128, "fatal: not a git repository"));
    const error = await noGit.provider.create({ labels: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe("invalid");
  });

  test("create destroys the codespace if readiness fails", async () => {
    const { provider, calls } = harness(
      (call) => {
        if (call.cmd === "gh" && call.args[1] === "create") return ok("cs-broken-1\n");
        if (call.cmd === "gh" && call.args[1] === "list") {
          return ok(JSON.stringify([{ name: "cs-broken-1", state: "Failed" }]));
        }
        if (call.cmd === "gh" && call.args[1] === "delete") return ok("");
        throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
      },
      { repo: "acme/app" },
    );

    await expect(provider.create({ labels: { agenthaul: "check" } })).rejects.toThrow(/Failed state/);
    const del = calls.find((c) => c.cmd === "gh" && c.args[1] === "delete");
    expect(del).toBeDefined();
    expect(del!.args).toEqual(["codespace", "delete", "-c", "cs-broken-1", "--force"]);
  });

  test("lookup finds by id or displayName, maps states, ignores Deleted, and throws not_found", async () => {
    const records = [
      { name: "cs-1", displayName: "ci-box", state: "Available", createdAt: "2026-12-07T10:00:00Z", repository: "acme/app" },
      { name: "cs-2", displayName: "sleeping-box", state: "Shutdown", createdAt: "2026-12-07T09:00:00Z", repository: "acme/app" },
      { name: "cs-3", displayName: "booting-box", state: "Rebuilding", createdAt: "2026-12-07T09:30:00Z", repository: "acme/app" },
      { name: "cs-4", displayName: "gone-box", state: "Deleted", createdAt: "2026-12-07T08:00:00Z", repository: "acme/app" },
    ];
    const { provider } = harness(
      (call) => {
        if (call.cmd === "gh" && call.args[1] === "list") return ok(JSON.stringify(records));
        throw new Error(`Unexpected call: ${call.cmd}`);
      },
      { repo: "acme/app" },
    );

    expect(await provider.lookup({ id: "cs-1" })).toEqual({ id: "cs-1", state: "running" });
    expect(await provider.lookup({ name: "ci-box" })).toEqual({ id: "cs-1", state: "running" });
    expect(await provider.lookup({ name: "sleeping-box" })).toEqual({ id: "cs-2", state: "stopped" });
    expect(await provider.lookup({ name: "booting-box" })).toEqual({ id: "cs-3", state: "starting" });
    expect(await provider.lookup({ name: "cs-2" })).toEqual({ id: "cs-2", state: "stopped" });

    expect(isNotFound(await provider.lookup({ id: "cs-4" }).catch((e: unknown) => e))).toBe(true);
    expect(isNotFound(await provider.lookup({ name: "missing" }).catch((e: unknown) => e))).toBe(true);
  });

  test("list returns machines with parsed labels and expiresAt for ephemeral codespaces only", async () => {
    const records = [
      {
        name: "cs-eph",
        displayName: "agenthaul-check-30m-1a2b",
        state: "Available",
        createdAt: "2026-12-07T10:00:00.000Z",
        repository: "acme/app",
      },
      {
        name: "cs-user",
        displayName: "my-personal-cs",
        state: "Shutdown",
        createdAt: "2026-12-01T00:00:00.000Z",
        repository: "acme/app",
      },
      {
        name: "cs-del",
        displayName: "agenthaul-run-10m-ffff",
        state: "Deleted",
        createdAt: "2026-12-07T08:00:00.000Z",
        repository: "acme/app",
      },
    ];
    const { provider } = harness(() => ok(JSON.stringify(records)));

    const listed = await provider.list!();
    expect(listed).toEqual([
      {
        id: "cs-eph",
        name: "agenthaul-check-30m-1a2b",
        state: "running",
        labels: { agenthaul: "check", agenthaul_lifetime_minutes: "30", [CREATE_SUFFIX_LABEL]: "1a2b" },
        createdAt: "2026-12-07T10:00:00.000Z",
        expiresAt: "2026-12-07T10:30:00.000Z",
      },
      {
        id: "cs-user",
        name: "my-personal-cs",
        state: "stopped",
        labels: {},
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
  });

  test("wake skips start when already Available and starts + waits when Shutdown", async () => {
    // Already running: should not POST /start, just verify SSH ready
    const running = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "list") {
        return ok(JSON.stringify([{ name: "cs-up", state: "Available" }]));
      }
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-up"));
      if (call.cmd === "ssh") return ok("");
      throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
    });
    await running.provider.wake("cs-up");
    expect(running.calls.some((c) => c.cmd === "gh" && c.args[0] === "api")).toBe(false);
    expect(running.calls.some((c) => c.cmd === "ssh" && c.args.at(-1) === "true")).toBe(true);

    // Stopped: transitions Shutdown -> Starting -> Available, then verifies SSH
    const states = ["Shutdown", "Starting", "Available"];
    let stateIdx = 0;
    const stopped = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "list") {
        const s = states[Math.min(stateIdx++, states.length - 1)]!;
        return ok(JSON.stringify([{ name: "cs-down", state: s }]));
      }
      if (call.cmd === "gh" && call.args[0] === "api") {
        return ok(JSON.stringify({ name: "cs-down", state: "Starting" }));
      }
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-down"));
      if (call.cmd === "ssh") return ok("");
      throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
    });
    await stopped.provider.wake("cs-down");
    const apiCall = stopped.calls.find((c) => c.cmd === "gh" && c.args[0] === "api")!;
    expect(apiCall.args).toEqual(["api", "--method", "POST", "/user/codespaces/cs-down/start"]);
    expect(stopped.calls.some((c) => c.cmd === "ssh" && c.args.at(-1) === "true")).toBe(true);
  });

  test("exec runs bash over multiplexed SSH, quotes scripts, caches config, and separates streams/exit", async () => {
    let configCalls = 0;
    const { provider, calls, controlDir } = harness(
      (call) => {
        if (call.cmd === "gh" && call.args[1] === "ssh") {
          configCalls++;
          return ok(sshConfigFor("cs-exec"));
        }
        if (call.cmd === "ssh") {
          return errRes(3, "warn\n", "hello 42\n");
        }
        throw new Error(`Unexpected call: ${call.cmd}`);
      },
      { sshArgs: ["-o", "ConnectTimeout=15"] },
    );

    const script = `echo "it's $HOME"; echo warn >&2; exit 3`;
    const r1 = await provider.exec("cs-exec", script, { timeoutMs: 30_000 });
    expect(r1).toEqual({ code: 3, stdout: "hello 42\n", stderr: "warn\n", timedOut: false });

    const r2 = await provider.exec("cs-exec", "echo second", { timeoutMs: 30_000 });
    expect(r2.code).toBe(3);
    // Config fetched only once and reused via in-memory cache
    expect(configCalls).toBe(1);

    const sshCall = calls.find((c) => c.cmd === "ssh")!;
    const configPath = sshCall.args[sshCall.args.indexOf("-F") + 1]!;
    expect(configPath.startsWith(controlDir)).toBe(true);
    expect(readFileSync(configPath, "utf8")).toContain("Host cs.cs-exec.main");
    expect(sshCall.args).toContain("ControlMaster=auto");
    expect(sshCall.args).toContain("ControlPersist=120");
    expect(sshCall.args).toContain("ConnectTimeout=15");
    expect(sshCall.args[sshCall.args.indexOf("--") - 1]).toBe("cs.cs-exec.main");

    const remoteCmd = sshCall.args.at(-1)!;
    expect(remoteCmd).toContain("setsid -w bash -c");
    // Single quote inside script must be safely shell-quoted
    expect(remoteCmd).toContain(`'\\''`);
  });

  test("exec timeout kills the remote process group and returns timedOut: true", async () => {
    let killCmd = "";
    const { provider } = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-slow"));
      if (call.cmd === "ssh") {
        const remote = call.args.at(-1)!;
        if (remote.includes("kill -9 -- -$p")) {
          killCmd = remote;
          return ok("");
        }
        // Simulate a long-running SSH command that exits when aborted
        return new Promise<CommandResult>((resolve) => {
          call.signal?.addEventListener("abort", () => {
            resolve({ code: null, stdout: Buffer.from("partial\n"), stderr: Buffer.alloc(0) });
          });
        });
      }
      throw new Error(`Unexpected call: ${call.cmd}`);
    });

    const r = await provider.exec("cs-slow", "sleep 60", { timeoutMs: 40 });
    expect(r).toEqual({ code: null, stdout: "partial\n", stderr: "", timedOut: true });
    expect(killCmd).toContain("kill -9 -- -$p");
    expect(killCmd).toContain("rm -f /tmp/.agenthaul-exec-");
  });

  test("write and read preserve binary data, create parent dirs, and map missing files to not_found", async () => {
    const files = new Map<string, Uint8Array>();
    let lastWriteCmd = "";
    const { provider } = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-fs"));
      if (call.cmd === "ssh") {
        const remote = call.args.at(-1)!;
        if (remote.startsWith("mkdir -p --")) {
          lastWriteCmd = remote;
          files.set("/tmp/my dir/blob.bin", call.stdin ?? new Uint8Array());
          return ok("");
        }
        if (remote.startsWith("[ -f ")) {
          if (remote.includes("missing.bin")) return errRes(3);
          return ok(files.get("/tmp/my dir/blob.bin") ?? new Uint8Array());
        }
      }
      throw new Error(`Unexpected call: ${call.cmd}`);
    });

    const payload = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    await provider.write("cs-fs", "/tmp/my dir/blob.bin", payload);
    expect(lastWriteCmd).toBe("mkdir -p -- '/tmp/my dir' && cat > '/tmp/my dir/blob.bin'");

    const roundTrip = await provider.read("cs-fs", "/tmp/my dir/blob.bin");
    expect([...roundTrip]).toEqual([...payload]);

    const missingErr = await provider.read("cs-fs", "/tmp/missing.bin").catch((e: unknown) => e);
    expect(isNotFound(missingErr)).toBe(true);
  });

  test("destroy closes ControlMaster socket, removes cached config, deletes codespace, and is idempotent", async () => {
    let deleted = false;
    const { provider, calls } = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-del"));
      if (call.cmd === "ssh" && call.args.includes("-O") && call.args.includes("exit")) return ok("");
      if (call.cmd === "ssh") return ok("ok\n");
      if (call.cmd === "gh" && call.args[1] === "delete") {
        if (deleted) return errRes(1, "HTTP 404: Not Found");
        deleted = true;
        return ok("");
      }
      throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
    });

    await provider.exec("cs-del", "echo hi", { timeoutMs: 5_000 });
    const sshCall = calls.find((c) => c.cmd === "ssh")!;
    const configPath = sshCall.args[sshCall.args.indexOf("-F") + 1]!;
    expect(existsSync(configPath)).toBe(true);

    await provider.destroy("cs-del");
    expect(existsSync(configPath)).toBe(false);
    expect(calls.some((c) => c.cmd === "ssh" && c.args.includes("-O") && c.args.includes("exit"))).toBe(true);
    expect(calls.some((c) => c.cmd === "gh" && c.args.join(" ") === "codespace delete -c cs-del --force")).toBe(true);

    // Second destroy sees 404 and succeeds idempotently
    await provider.destroy("cs-del");
  });

  test("maps SSH 255 and gh failures to typed ProviderError codes", async () => {
    const quotaHarness = harness(() => errRes(1, "HTTP 429: You have reached your spending limit"), { repo: "acme/app" });
    const quotaErr = await quotaHarness.provider.create({ labels: {} }).catch((e: unknown) => e);
    expect(quotaErr).toBeInstanceOf(ProviderError);
    expect((quotaErr as ProviderError).code).toBe("quota");

    const unavailHarness = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-net"));
      return errRes(255, "ssh_exchange_identification: Connection closed by remote host");
    });
    const sshErr = await unavailHarness.provider.exec("cs-net", "true", { timeoutMs: 5_000 }).catch((e: unknown) => e);
    expect(sshErr).toBeInstanceOf(ProviderError);
    expect((sshErr as ProviderError).code).toBe("unavailable");

    const missingSshHarness = harness((call) => {
      if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-gone"));
      return errRes(255, "no codespace found with name cs-gone");
    });
    const notFoundErr = await missingSshHarness.provider.exec("cs-gone", "true", { timeoutMs: 5_000 }).catch((e: unknown) => e);
    expect(isNotFound(notFoundErr)).toBe(true);
  });

  test("create derives deterministic 8-hex suffix, exposes agenthaul_create_suffix, and adopts on ambiguous errors", async () => {
    const createId = "cs-idempotency-key-42";
    const expectedSuffix = createIdSuffix(createId);
    const expectedDisplayName = `agenthaul-check-15m-${expectedSuffix}`;
    expect(matchesCreateId(parseDisplayName(expectedDisplayName).labels, createId)).toBe(true);

    const adopt = harness(
      (call) => {
        if (call.cmd === "gh" && call.args[1] === "create") {
          return errRes(1, "context deadline exceeded: timed out");
        }
        if (call.cmd === "gh" && call.args[1] === "list") {
          return ok(
            JSON.stringify([
              { name: "cs-other", displayName: "agenthaul-check-15m-00000000", state: "Available" },
              { name: "cs-adopted", displayName: expectedDisplayName, state: "Available" },
            ]),
          );
        }
        if (call.cmd === "gh" && call.args[1] === "ssh") return ok(sshConfigFor("cs-adopted"));
        if (call.cmd === "ssh") return ok("");
        throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
      },
      { repo: "acme/app" },
    );

    const id = await adopt.provider.create({
      lifetimeMinutes: 15,
      labels: { agenthaul: "check", [CREATE_ID_LABEL]: createId },
      idempotencyKey: createId,
    });
    expect(id).toBe("cs-adopted");
    const createCall = adopt.calls.find((c) => c.cmd === "gh" && c.args[1] === "create")!;
    expect(createCall.args[createCall.args.indexOf("--display-name") + 1]).toBe(expectedDisplayName);
    const listed = await adopt.provider.list!();
    const matched = listed.find((m) => m.id === "cs-adopted")!;
    expect(matched.labels[CREATE_SUFFIX_LABEL]).toBe(expectedSuffix);
    expect(matchesCreateId(matched.labels, createId)).toBe(true);

    // Ambiguous failure with no matching displayName rethrows original error.
    const noMatch = harness(
      (call) => {
        if (call.cmd === "gh" && call.args[1] === "create") return errRes(1, "HTTP 503: Service Unavailable");
        if (call.cmd === "gh" && call.args[1] === "list") return ok(JSON.stringify([]));
        throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
      },
      { repo: "acme/app" },
    );
    const err = await noMatch.provider
      .create({ lifetimeMinutes: 15, labels: { agenthaul: "check" }, idempotencyKey: createId })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe("unavailable");
  });

  test("adopted codespace logs loudly when cleanup destroy fails after waitReady error", async () => {
    const createId = "cs-ready-fail-99";
    const expectedDisplayName = `agenthaul-check-15m-${createIdSuffix(createId)}`;
    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const h = harness(
        (call) => {
          if (call.cmd === "gh" && call.args[1] === "create") return errRes(1, "unexpected create disconnect");
          if (call.cmd === "gh" && call.args[1] === "list") {
            return ok(JSON.stringify([{ name: "cs-broken", displayName: expectedDisplayName, state: "Failed" }]));
          }
          if (call.cmd === "gh" && call.args[1] === "delete") return errRes(1, "HTTP 500: internal error");
          throw new Error(`Unexpected call: ${call.cmd} ${call.args.join(" ")}`);
        },
        { repo: "acme/app" },
      );

      await expect(
        h.provider.create({ lifetimeMinutes: 15, labels: { agenthaul: "check" }, idempotencyKey: createId }),
      ).rejects.toThrow(/Failed state/);
      const output = stderr.join("");
      expect(output).toContain("WARNING");
      expect(output).toContain("cs-broken");
      expect(output).toContain("agenthaul reap");
    } finally {
      process.stderr.write = origErr;
    }
  });
});
