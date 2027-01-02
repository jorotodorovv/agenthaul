import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, parseArgs, parsePositiveInt } from "../src/cli.js";
import { makeCtx, validateConfig, type CheckConfig } from "../src/config.js";
import { expandHome, pickSteps, runCheck, statusLine, tail } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { hostId, hostMatches } from "../src/providers/ssh.js";
import { gitRepo, localProvider, tempDir } from "./helpers.js";

describe("cli args", () => {
  test("flags, repeats, booleans and the rest after --", () => {
    const p = parseArgs(["run", "--artifact", "a/*.png", "--artifact=b.txt", "--skip-secret-scan", "--out", "o", "--", "echo", "--not-a-flag"]);
    expect(p.positional).toEqual(["run"]);
    expect(p.flags.get("artifact")).toEqual(["a/*.png", "b.txt"]);
    expect(p.flags.get("skip-secret-scan")).toEqual(["true"]);
    expect(p.flags.get("out")).toEqual(["o"]);
    expect(p.rest).toEqual(["echo", "--not-a-flag"]);
  });
  test("a value flag without a value is an error", () => {
    expect(() => parseArgs(["publish", "--sink"])).toThrow(/needs a value/);
  });
  test("accepts command flags, aliases, and config before or after a command", () => {
    const commands = [
      "init --provider ssh --preset checks --section check --mode keep --format ts --env-file .env.local --machine vm --template t3os --repo repo --machine-type ubuntu --image image --gpu A100 --host host --user user --port 22 --identity-file file --snapshot snap --setup setup --step lint=true --non-interactive --yes --force --write-env --no-write-env --run --no-run --no-gitignore --json",
      "check --skip-secret-scan --json test", "doctor --json", "probe check --require git --require sudo",
      "run --timeout 5 --artifact file --out dir --skip-secret-scan -- true",
      "usage --ledger path --month 2026-12 --provider custom --all --json", "reap --list --all --dry-run --json",
      "publish --sink default --pr 1 --prefix path --title title --marker <!--m--> --update --skip-secret-scan --upload-only file",
      "publish --pr 1 --update --marker <!--m--> --markdown-file report.md",
      "evidence --pr 1 --capture a --capture b --base main --head HEAD --sink default --title t --marker m --prefix p --device dev --viewport 1280x720 --not-checked note1 --not-checked note2 --manifest-out m.json --skip-secret-scan --upload-only --json",
      "tool greet --json {}",
      "workspace up", "workspace status", "workspace suspend", "workspace watch",
      "phone up --snapshot snap --arg a=b --no-prepare", "phone down vm", "phone ui vm", "phone shot vm file",
      "phone install vm app.apk",
      "phone verify --snapshot a --arg a=b --pr 1 --sink s --title t --prefix p --fail-on fail --logcat-filter App:V --out dir --phone vm --reuse-scope scope --no-prepare --keep-on-failure --reuse-phone --keep-phone",
      "phone shard --matrix --flows a,b --concurrency 2 --leg-timeout 60 --snapshot a --arg a=b --pr 1 --sink s --title t --prefix p --fail-on fail --logcat-filter App:E --out dir --no-prepare --json",
      "phone pool --json", "phone pool list --scope s", "phone pool clear --scope s --all --json",
      "phone snapshot --json", "phone snapshot create vm a --app app --description d --retention 3 --no-validate --json",
      "phone snapshot list --no-quarantined --json", "phone snapshot restore a --prepare --arg k=v", "phone snapshot delete a --json",
      "phone open vm url --browser", "phone open vm --app com.example.app", "phone tap vm -10 -20 --retries 2 --retry-delay-ms 10", "phone type-env vm VAR",
      "phone maestro vm flow dir", "phone logcat vm --fail-on text --filter MyTag:D", "phone image --full", "phone expo-go vm",
      "ios run --device dev --url url --flow flow --command true --ref ref --runner r --machine m --workflow w --out out --timeout 5 --skip-secret-scan",
      "ios check --runner r --machine m --workflow w --ref ref --out out --timeout 5 --skip-secret-scan test",
      "ios exec --runner r --machine m --workflow w --ref ref --out out --timeout 5 --skip-secret-scan --artifact file -- true",
      "ios init --runner r --force", "cache status --probe --json", "cache init dir --name w --bucket b --team t --force",
      "cache deploy --name w --bucket b --team a --team b --expire-days 3 --token t --account-id id --read-only --write-env --no-probe --json",
      "mcp --max-phones 2", "mcp init --path - --command cmd --force",
    ];
    for (const command of commands) {
      const args = command.split(" ");
      expect(parseArgs(["--config", "config.ts", ...args]).flags.get("config")).toEqual(["config.ts"]);
    }
    for (const args of [
      "mcp", "mcp --global", "mcp connect", "mcp connect --fallback-stdio", "mcp connect --fallback-stdio=false",
      "mcp trust", "mcp untrust", "mcp serve --service", "mcp status", "mcp uninstall",
      "mcp install --dashboard --port 80 --global --max-phones 1 --max-runs 2 --budgets b --budget-mode warn --retention-days 2",
      "mcp serve --dashboard --port 0 --project a=. --project b=.. --max-phones 1 --max-runs 2 --budgets b --budget-mode warn --retention-days 2",
    ]) expect(() => parseArgs(args.split(" "))).not.toThrow();
    expect(parseArgs(["check", "--config=file.ts"]).flags.get("config")).toEqual(["file.ts"]);
    expect(parseArgs(["-h"]).flags.get("help")).toEqual(["true"]);
    expect(parseArgs(["-v"]).flags.get("version")).toEqual(["true"]);
    expect(parseArgs(["tool", "echo", "--json", "{}"]).flags.get("json")).toEqual(["{}"]);
    expect(parseArgs(["usage", "--json=true", "--all=false"]).flags.get("all")).toEqual(["false"]);
  });

  test("rejects unknown long and short flags before config loading or command side effects", async () => {
    for (const command of [
      "", "version", "help", "init", "doctor", "check", "run", "probe", "usage", "reap", "publish", "evidence", "tool",
      "workspace status", "workspace up", "workspace suspend", "workspace watch",
      "phone up", "phone verify", "phone shard", "phone tap", "phone type", "phone adb", "phone down", "phone image",
      "phone pool clear", "phone snapshot create", "phone snapshot restore", "phone snapshot list", "phone snapshot delete",
      "ios run", "ios check", "ios exec", "ios init", "cache init", "cache deploy", "cache status",
      "mcp", "mcp connect", "mcp serve", "mcp install", "mcp status", "mcp uninstall", "mcp trust", "mcp untrust", "mcp init",
    ]) {
      for (const flag of ["--unknown", "-x"]) {
        const args = command ? command.split(" ") : [];
        await expect(main([...args, flag])).rejects.toThrow(`Unknown flag ${flag} for agenthaul${command && " " + command}. Run \`agenthaul help\`.`);
      }
    }
  });

  test("CLI exits nonzero and reports typos only on stderr", () => {
    const result = spawnSync(process.execPath, [join(import.meta.dir, "../src/cli.ts"), "run", "--artifcat", "a"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown flag --artifcat for agenthaul run");
  });

  test("rejects flags from other commands, bad booleans and missing values", () => {
    for (const args of [
      "check --full", "run --full", "phone pool list --all", "phone snapshot restore --json",
      "phone verify --concurrency 2", "ios check --device dev", "cache init --probe", "mcp status --global",
      "mcp install --service", "mcp connect --global", "mcp connect --config config.ts", "mcp trust --config config.ts", "mcp serve --config config.ts", "reap --typo=true",
    ]) expect(() => parseArgs(args.split(" "))).toThrow(/Unknown flag .*agenthaul help/);
    expect(() => parseArgs(["mcp", "connect", "--fallback-stdio=maybe"])).toThrow(/--fallback-stdio.*true or false/);
    expect(() => parseArgs(["usage", "--json=maybe"])).toThrow(/--json.*true or false/);
    expect(() => parseArgs(["tool", "echo", "--json"])).toThrow(/--json needs a value/);
    expect(() => parseArgs(["run", "--out", "--", "cmd"])).toThrow(/--out needs a value/);
    expect(() => parseArgs(["usage", "--provider", "--all"])).toThrow(/--provider needs a value/);
  });

  test("preserves remote command, adb and type arguments without interpreting flags", () => {
    const raw = ["--help", "--config", "-x", "--unknown", "--", "--version", "--json=maybe"];
    for (const command of [["run"], ["ios", "exec"], ["workspace", "exec"]]) {
      expect(parseArgs([...command, "--", ...raw]).rest).toEqual(raw);
    }
    for (const sub of ["adb", "type"]) {
      const args = parseArgs(["phone", sub, "--config", "c.ts", "vm", ...raw]);
      expect(args.flags).toEqual(new Map([["config", ["c.ts"]]]));
      expect(args.positional).toEqual(["phone", sub, "vm"]);
      expect(args.rest).toEqual(raw);
      expect(parseArgs(["phone", sub, "vm", "--trailing-flag"]).rest).toEqual(["--trailing-flag"]);
    }
  });

  test("reports the budget file, provider and misspelled field before daemon startup", async () => {
    const file = join(tempDir(), "budgets.json");
    writeFileSync(file, JSON.stringify({ custom: { limti: 10, unit: "usd" } }));
    for (const action of ["serve", "install"]) {
      await expect(main(["mcp", action, "--budgets", file])).rejects.toThrow(/--budgets file .*budgets.json.*usage\.budgets\.custom.*limti/);
    }
    writeFileSync(file, "{");
    await expect(main(["mcp", "serve", "--budgets", file])).rejects.toThrow(/Invalid --budgets file .*budgets.json/);
  });
  test("parsePositiveInt rejects invalid numbers", () => {
    expect(parsePositiveInt("42", "--pr")).toBe(42);
    expect(() => parsePositiveInt("abc", "--pr")).toThrow(/positive integer/);
    expect(() => parsePositiveInt("0", "--retries")).toThrow(/positive integer/);
    expect(() => parsePositiveInt("-5", "--timeout")).toThrow(/positive integer/);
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
    expect(r2.steps[0]).toEqual({ name: "setup", ok: true, ms: 0, cached: true });
    expect(r2.steps[1]?.log).toBe(join(logsDir, "test.log"));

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

  test("returns step log paths, failure tail, and resolves shared + callback env across check and run", async () => {
    const root = gitRepo({ "a.txt": "1" }, { ".env.local": "SHARED_TOKEN=tok-123\n" });
    const home = tempDir();
    const provider = localProvider(home);
    const logsDir = tempDir();
    const sharedEnv = { env: () => ({ FROM_SHARED: "~/cache-dir", OVERRIDE: "base" }), forwardEnv: ["SHARED_TOKEN"] };

    const checkRes = await runCheck(
      {
        machine: { provider, persistent: { name: "local" }, queue: false },
        env: { OVERRIDE: "step-wins" },
        steps: {
          envcheck: 'test "$OVERRIDE" = "step-wins" && test "$SHARED_TOKEN" = "tok-123" && case "$FROM_SHARED" in /*/cache-dir) true ;; *) false ;; esac',
          boom: "echo line-a && echo line-b && exit 7",
        },
      },
      makeCtx(root),
      [],
      { logsDir, sharedEnv, onOutput: () => {} },
    );
    expect(checkRes.ok).toBe(false);
    expect(checkRes.steps[0]).toMatchObject({ name: "envcheck", ok: true, log: join(logsDir, "envcheck.log") });
    expect(checkRes.steps[1]).toMatchObject({ name: "boom", ok: false, log: join(logsDir, "boom.log"), tail: ["line-a", "line-b"] });

    const runCode = await runRemote(
      { provider, persistent: { name: "local" }, queue: false },
      makeCtx(root),
      {
        command: 'test "$OVERRIDE" = "base" && test "$SHARED_TOKEN" = "tok-123" && test "$RUN_ONLY" = "yes"',
        env: () => ({ RUN_ONLY: "yes" }),
        sharedEnv,
      },
    );
    expect(runCode).toBe(0);
  });

  test("agenthaul check --json emits structured JSON to stdout without human status lines", () => {
    const root = gitRepo({ "a.txt": "1" });
    const home = tempDir();
    const configFile = join(root, "agenthaul.config.ts");
    writeFileSync(
      configFile,
      [
        `import { localProvider } from ${JSON.stringify(join(import.meta.dir, "helpers.ts"))};`,
        `export default {`,
        `  check: {`,
        `    machine: { provider: localProvider(${JSON.stringify(home)}), persistent: { name: "local" }, queue: false },`,
        `    steps: { ok: "echo good", bad: "echo fail-line && exit 2" },`,
        `  },`,
        `};`,
      ].join("\n"),
    );
    const proc = spawnSync(process.execPath, [join(import.meta.dir, "../src/cli.ts"), "check", "--config", configFile, "--json"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(proc.status).toBe(1);
    const parsed = JSON.parse(proc.stdout) as { ok: boolean; logsDir: string; steps: Array<{ name: string; ok: boolean; log?: string; tail?: string[] }> };
    expect(parsed.ok).toBe(false);
    expect(typeof parsed.logsDir).toBe("string");
    expect(parsed.logsDir.length).toBeGreaterThan(0);
    expect(parsed.steps.map((s) => ({ name: s.name, ok: s.ok }))).toEqual([
      { name: "ok", ok: true },
      { name: "bad", ok: false },
    ]);
    expect(parsed.steps[0]?.log).toBe(join(parsed.logsDir, "ok.log"));
    expect(parsed.steps[1]?.tail).toContain("fail-line");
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
