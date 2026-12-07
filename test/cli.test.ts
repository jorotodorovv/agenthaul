import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/cli.js";
import { expandHome, pickSteps, statusLine, tail } from "../src/presets/check.js";
import { parseEntries } from "../src/providers/ssh.js";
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

describe("ssh driver", () => {
  test("parses find -printf records", () => {
    const out = "f\x00" + "12\x00" + "1700000000.5\x00" + "644\x00" + "/workspace/a b\x00" + "d\x00" + "4096\x00" + "1700000001\x00" + "755\x00" + "/workspace/dir\x00";
    expect(parseEntries(out)).toEqual([
      { type: "file", size: 12, modifiedAt: 1700000000500, mode: 0o644, path: "/workspace/a b" },
      { type: "directory", size: 4096, modifiedAt: 1700000001000, mode: 0o755, path: "/workspace/dir" },
    ]);
  });
});
