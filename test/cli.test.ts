import { describe, expect, test } from "bun:test";
import { parseArgs, rawAfter } from "../src/cli.js";
import { expandHome, pickSteps, statusLine, tail } from "../src/presets/check.js";
import { hostId, hostMatches } from "../src/providers/ssh.js";
import type { CheckConfig } from "../src/config.js";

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
