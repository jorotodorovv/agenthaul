import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, parsePositiveInt, rawAfter } from "../src/cli.js";
import { makeCtx, validateConfig, type CheckConfig } from "../src/config.js";
import { expandHome, pickSteps, runCheck, statusLine, tail } from "../src/presets/check.js";
import { hostId, hostMatches } from "../src/providers/ssh.js";
import { gitRepo, localProvider, tempDir } from "./helpers.js";

describe("cli args", () => {
  test("flags, repeats, booleans and the rest after --", () => {
    const p = parseArgs(["run", "--artifact", "a/*.png", "--artifact=b.txt", "--full", "--out", "o", "--", "echo", "--not-a-flag"], ["full"]);
    expect(p.positional).toEqual(["run"]);
    expect(p.flags.get("artifact")).toEqual(["a/*.png", "b.txt"]);
    expect(p.flags.get("full")).toEqual(["true"]);
    expect(p.flags.get("out")).toEqual(["o"]);
    expect(p.rest).toEqual(["echo", "--not-a-flag"]);
  });
  test("a value flag without a value is an error", () => {
    expect(() => parseArgs(["--sink"])).toThrow(/needs a value/);
  });
  test("parsePositiveInt rejects invalid numbers", () => {
    expect(parsePositiveInt("42", "--pr")).toBe(42);
    expect(() => parsePositiveInt("abc", "--pr")).toThrow(/positive integer/);
    expect(() => parsePositiveInt("0", "--retries")).toThrow(/positive integer/);
    expect(() => parsePositiveInt("-5", "--timeout")).toThrow(/positive integer/);
  });
});

describe("publish CLI", () => {
  test("a Markdown file overrides the configured report and stdout still carries only URLs", () => {
    const root = gitRepo({
      "agenthaul.config.ts": 'export default { publish: { markdown: "Default\\n\\n{{gallery}}" } };',
      "report.md": "Custom\n\n[Download]({{url:1}})",
      "screen.png": "png",
    });
    const run = (...args: string[]) => {
      const summary = join(root, "summary.md");
      writeFileSync(summary, "");
      const result = Bun.spawnSync([process.execPath, resolve("src/cli.ts"), "publish", ...args, "screen.png::Home"], {
        cwd: root,
        env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
      });
      expect(result.exitCode).toBe(0);
      const url = result.stdout.toString().trim();
      expect(readFileSync(url, "utf8")).toBe("png");
      return { url, body: readFileSync(summary, "utf8").trim() };
    };
    expect(run().body).toStartWith("Default\n\n**Home**");
    const { url, body } = run("--markdown-file", "report.md");
    expect(body).toBe(`Custom\n\n[Download](${url})`);
    expect(run("--markdown", "{{table}}").body).toStartWith("### Screenshots");
  });
});

describe("config validation", () => {
  test("rejects invalid config shapes with clear Zod errors", () => {
    const provider = localProvider(tempDir());
    expect(() =>
      validateConfig({ check: { machine: { provider, persistent: { name: "box" } }, steps: { a: "true" }, timeoutMinutes: -1 } }, "test.ts"),
    ).toThrow(/Invalid test\.ts/);
    expect(() =>
      validateConfig({ check: { machine: { provider, persistent: { name: "box" } }, steps: { a: "true" }, parallel: "yes" } }, "test.ts"),
    ).toThrow(/Invalid test\.ts/);
    expect(() =>
      validateConfig({ check: { machine: { provider, persistent: { name: "box" } }, steps: { a: "true" }, parallel: true } }, "test.ts"),
    ).not.toThrow();
  });
});

describe("runCheck", () => {
  test("skips setup when lockfiles match and re-runs when bun.lock changes", async () => {
    const root = gitRepo({ "package.json": '{"name":"x"}', "bun.lock": "lock-v1" }, { ".env.local": "SECRET=AGENTHAUL_CANARY_SECRET_987\n" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      setup: "mkdir -p node_modules && echo ran >> setup-count.txt",
      steps: { test: "test -d node_modules" },
    };

    const r1 = await runCheck(config, makeCtx(root), [], { logsDir });
    expect(r1.ok).toBe(true);
    expect(r1.steps[0]!.name).toBe("setup");

    const r2 = await runCheck(config, makeCtx(root), [], { logsDir });
    expect(r2.ok).toBe(true);
    expect(r2.steps[0]).toEqual({ name: "setup", ok: true, ms: 0 });

    writeFileSync(join(root, "bun.lock"), "lock-v2");
    const r3 = await runCheck(config, makeCtx(root), [], { logsDir });
    expect(r3.ok).toBe(true);
    expect(r3.steps[0]!.name).toBe("setup");
  });

  test("runs steps in parallel when parallel: true", async () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    mkdirSync(logsDir, { recursive: true });
    const config: CheckConfig = {
      machine: { provider, persistent: { name: "local" }, queue: false },
      steps: {
        one: "sleep 0.15 && echo one",
        two: "sleep 0.15 && echo two",
        three: "sleep 0.15 && echo three",
      },
      parallel: true,
    };
    const r = await runCheck(config, makeCtx(root), [], { logsDir });
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.name)).toEqual(["one", "two", "three"]);
  });
});

describe("check helpers", () => {
  const config = { machine: {} as never, steps: { typecheck: "a", lint: "b", test: "c" }, defaultSteps: ["typecheck", "test"] } as CheckConfig;
  test("steps", () => {
    expect(pickSteps(config, [])).toEqual(["typecheck", "test"]);
    expect(pickSteps(config, ["lint"])).toEqual(["lint"]);
    expect(() => pickSteps(config, ["nope"])).toThrow(/Unknown step: nope \(use: typecheck lint test\)/);
  });
  test("output", () => {
    expect(statusLine("typecheck", true, 12_400)).toBe("typecheck  ok       12s");
    expect(statusLine("test", false, 61_000)).toBe("test       FAILED   61s");
    expect(tail("1\n2\n3\n4\n", 2)).toEqual(["3", "4"]);
    expect(expandHome({ A: "~/x", B: "/abs", C: "a~/b" }, "/home/u")).toEqual({ A: "/home/u/x", B: "/abs", C: "a~/b" });
  });
});

describe("raw arguments", () => {
  test("pass through untouched after the prefix", () => {
    const argv = ["--config", "c.ts", "phone", "adb", "vm1", "shell", "pm", "list", "--user", "0", "--", "x"];
    expect(rawAfter(argv, ["phone", "adb", "vm1"])).toEqual(["shell", "pm", "list", "--user", "0", "--", "x"]);
    expect(rawAfter(["phone", "type", "vm1", "--x"], ["phone", "type", "vm1"])).toEqual(["--x"]);
    expect(rawAfter(["phone"], ["phone", "type", "vm1"])).toEqual([]);
  });
});

describe("ssh driver", () => {
  test("names a host by its id, user@host or host", () => {
    const h = { host: "10.0.0.5", user: "ubuntu", port: 2222 };
    expect(hostId(h)).toBe("ubuntu@10.0.0.5:2222");
    expect(hostId({ host: "box" })).toBe("box:22");
    for (const name of ["ubuntu@10.0.0.5:2222", "ubuntu@10.0.0.5", "10.0.0.5"]) expect(hostMatches(h, name)).toBe(true);
    expect(hostMatches(h, "root@10.0.0.5")).toBe(false);
    expect(hostMatches(h, "")).toBe(false);
  });
});
