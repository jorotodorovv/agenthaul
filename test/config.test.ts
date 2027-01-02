import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.js";
import { normalizeMachineSpecs } from "../src/core/routing.js";
import { localProvider, tempDir } from "./helpers.js";

describe("strict config keys", () => {
  const fn = (): never => { throw new Error("Validation should not call runtime methods"); };
  const provider = { ...localProvider(tempDir()), extraMethod: fn };
  const machine = { provider };
  const persistent = { provider, persistent: { name: "box" } };
  const runner = { name: "ci", trigger: fn, status: fn, cancel: fn, artifacts: fn, downloadArtifact: fn, extraMethod: fn };
  const image = { snapshot: "snap", label: fn };
  const typo = { misspelled: true };

  const cases: [string, unknown][] = [
    ["workspace", { workspace: { machine: persistent, ...typo } }],
    ["check", { check: { machine, steps: {}, ...typo } }],
    ["run", { run: { machine, ...typo } }],
    ["check.machine", { check: { machine: { ...machine, ...typo }, steps: {} } }],
    ["check.machine.1", { check: { machine: [persistent, { ...machine, ...typo }], steps: {} } }],
    ["run.machine", { run: { machine: { ...persistent, ...typo } } }],
    ["run.machine.persistent", { run: { machine: { provider, persistent: typo } } }],
    ["phone", { phone: { machine, ...typo } }],
    ["phone.expoGo", { phone: { machine, expoGo: { sdk: fn, ...typo } } }],
    ["phone.reuse", { phone: { machine, reuse: typo } }],
    ["phone.maestro", { phone: { machine, maestro: typo } }],
    ["phone.snapshots", { phone: { machine, snapshots: typo } }],
    ["phone.image", { phone: { machine, image: { ...image, ...typo } } }],
    ["phone.image.recovery", { phone: { machine, image: { ...image, recovery: typo } } }],
    ["ios", { ios: { runner, ...typo } }],
    ["ios.expoGo", { ios: { runner, expoGo: { sdk: fn, ...typo } } }],
    ["ios.maestro", { ios: { runner, maestro: typo } }],
    ["publish", { publish: typo }],
    ["publish.secretScan", { publish: { secretScan: typo } }],
    ["evidence", { evidence: { captures: [{ name: "cap", run: "true" }], ...typo } }],
    ["evidence.captures.0", { evidence: { captures: [{ name: "cap", run: "true", ...typo }] } }],
    ["evidence.captures.0.viewport", { evidence: { captures: [{ name: "cap", run: "true", viewport: { width: 1280, height: 720, ...typo } }] } }],
    ["sync", { sync: typo }],
    ["sync.secretScan", { sync: { secretScan: typo } }],
    ["cache", { cache: { url: "https://example.com", ...typo } }],
    ["usage", { usage: typo }],
    ["usage.budgets.custom", { usage: { budgets: { custom: typo } } }],
    ["tools.echo", { tools: { echo: { description: "echo", run: fn, ...typo } } }],
  ];
  for (const [path, config] of cases) {
    test(`rejects unknown keys under ${path}`, () => {
      expect(() => validateConfig(config, "project.ts")).toThrow(`Invalid project.ts: ${path}: Unrecognized key: "misspelled"`);
    });
  }

  test("reports every typo even alongside missing required fields", () => {
    expect(() => validateConfig({ chek: {}, usgae: {}, cache: { ulr: "url" } }))
      .toThrow(/cache\.url.*cache: Unrecognized key: "ulr".*Unrecognized keys: "chek", "usgae"/);
  });

  test("keeps secret scan typos visible alongside an invalid option", () => {
    expect(() => validateConfig({ sync: { secretScan: { gitleaks: "bad", allowPath: [] } } }))
      .toThrow(/sync\.secretScan\.gitleaks.*sync\.secretScan: Unrecognized key: "allowPath"/);
  });

  test("rejects malformed or mixed machine specs without falling back to another branch", () => {
    expect(() => validateConfig({ run: { machine: { ...machine, persistent: {} } } }))
      .toThrow(/run\.machine\.persistent: persistent machine needs id or name/);
    expect(() => validateConfig({ run: { machine: { ...persistent, lifetimeMinutes: 5 } } }))
      .toThrow(/run\.machine: Unrecognized key: "lifetimeMinutes"/);
    expect(() => validateConfig({ run: { machine: { ...machine, queue: false } } }))
      .toThrow(/run\.machine: Unrecognized key: "queue"/);
    expect(() => validateConfig({ run: {} })).toThrow(/run\.machine/);
  });

  test("preserves extension objects and permits user-defined record keys", () => {
    const sink = { name: "store", put: fn, extraMethod: fn };
    const config = validateConfig({
      env: () => ({ SCCACHE_DIR: "~/.cache/sccache" }),
      forwardEnv: ["CACHE_TOKEN"],
      workspace: { machine: { ...persistent, queue: false }, idleSeconds: 30 },
      check: { machine: { provider, labels: { label: "a" } }, steps: { build: "true" }, env: { KEY: "value" } },
      run: { machine, env: { RUN_KEY: "1" } },
      phone: { machine, logcatFilter: "MyApp:V", prepare: fn, image: { ...image, recovery: { quarantineThreshold: 2 } } },
      ios: { runners: { custom: runner }, defaultRunner: "custom", checks: { lint: "true" } },
      sinks: { custom: sink },
      usage: { budgets: { custom: { limit: 1, unit: "usd", warnAt: 0.8 } } },
      sync: { secretScan: { allowPatterns: [/example/] } },
    });
    expect(normalizeMachineSpecs(config.check!.machine)[0]!.provider).toBe(provider);
    expect(config.sinks?.custom).toBe(sink);
    expect(config.ios?.runners?.custom).toBe(runner);
    expect(config.forwardEnv).toEqual(["CACHE_TOKEN"]);
    expect(config.phone?.logcatFilter).toBe("MyApp:V");
  });

  test("rejects invalid shared env, forwardEnv, and logcatFilter types", () => {
    expect(() => validateConfig({ env: "bad" }, "test.ts")).toThrow(/Invalid test\.ts: env/);
    expect(() => validateConfig({ forwardEnv: [123] }, "test.ts")).toThrow(/Invalid test\.ts: forwardEnv/);
    expect(() => validateConfig({ run: { machine, env: 42 } }, "test.ts")).toThrow(/Invalid test\.ts: run\.env/);
    expect(() => validateConfig({ phone: { machine, logcatFilter: 123 } }, "test.ts")).toThrow(/Invalid test\.ts: phone\.logcatFilter/);
  });
});
