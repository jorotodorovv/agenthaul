import { describe, expect, test } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ssh } from "../src/providers/ssh.js";
import { makeCtx, type CheckConfig } from "../src/config.js";
import { acquire } from "../src/core/machine.js";
import { probe } from "../src/core/probe.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { gitRepo, tempDir } from "../test/helpers.js";
import { hosts } from "./hosts.js";

// End to end on real SSH hosts: agenthaul's own jobs over the SSH driver and provider-layer.
describe.skipIf(hosts.length < 2)("agenthaul on ssh hosts", { timeout: 180_000 }, () => {
  const provider = () => ssh({ hosts: hosts.slice(0, 2), hostKeyChecking: "no" });
  const repo = gitRepo(
    { "package.json": "{}", "src/ok.sh": "echo fine", ".gitignore": "out/\n" },
    { ".env.local": "LOCAL_SECRET=never-upload\nFORWARD_ME=forwarded-value\n", "untracked.txt": "u" },
  );
  const ctx = makeCtx(repo);

  const config = (steps: Record<string, string>): CheckConfig => ({
    machine: { provider: provider(), persistent: { key: "agenthaul-it-check" } },
    setup: "test -f package.json && echo installed",
    steps,
    forwardEnv: ["FORWARD_ME"],
    env: { CACHE_DIR: "~/.cache/x" },
  });

  test("check: step results, failing tail, env forwarding, no secrets uploaded", async () => {
    const logs = tempDir();
    const r = await runCheck(
      config({
        files: "test -f untracked.txt && test ! -e .env.local && echo files-ok",
        env: 'test "$FORWARD_ME" = forwarded-value && test "$CACHE_DIR" = "$HOME/.cache/x" && test "$CI" = 1 && echo env-ok',
        broken: "echo about to fail; exit 3",
      }),
      ctx,
      [],
      { logsDir: logs },
    );
    expect(r.steps.map((s) => [s.name, s.ok])).toEqual([
      ["setup", true],
      ["files", true],
      ["env", true],
      ["broken", false],
    ]);
    expect(r.ok).toBe(false);
    expect(readFileSync(join(logs, "files.log"), "utf8")).toContain("files-ok");
    expect(readFileSync(join(logs, "broken.log"), "utf8")).toContain("about to fail");
  });

  test("check: parallel runs on one persistent machine take turns", async () => {
    const slow = config({ hold: 'echo "start $(date +%s%N)" >> "$HOME/order.log"; sleep 3; echo "end $(date +%s%N)" >> "$HOME/order.log"' });
    const [a, b] = await Promise.all([runCheck(slow, ctx, []), runCheck(slow, ctx, [])]);
    expect(a.ok && b.ok).toBe(true);
    const machine = await acquire(slow.machine, "it");
    const lines = (await machine.must('cat "$HOME/order.log"; rm -f "$HOME/order.log"')).trim().split("\n");
    await machine.close();
    // Never two "start"s in a row: the second run waited for the first to end.
    const kinds = lines.slice(-4).map((l) => l.split(" ")[0]);
    expect(kinds).toEqual(["start", "end", "start", "end"]);
  });

  test("run: streams a command and pulls artifacts back, even on failure", async () => {
    const out = tempDir();
    const code = await runRemote({ provider: provider() }, ctx, {
      command: "mkdir -p out/shots && echo png > out/shots/a.png && echo log > out/run.log && exit 5",
      artifacts: ["out/**/*.png", "out/*.log", "missing/*"],
      out,
    });
    expect(code).toBe(5);
    expect(existsSync(join(out, "out/shots/a.png"))).toBe(true);
    expect(existsSync(join(out, "out/run.log"))).toBe(true);
    expect(readdirSync(join(out, "out")).sort()).toEqual(["run.log", "shots"]);
  });

  test("probe reports what the host offers", async () => {
    const machine = await acquire({ provider: provider() }, "probe");
    try {
      const caps = await probe(machine);
      expect(caps.user).toBe("root");
      expect(caps.tools.git).toBe(true);
      expect(caps.tools.flock).toBe(true);
      expect(caps.cpus).toBeGreaterThan(0);
    } finally {
      await machine.destroy();
    }
  });
});
