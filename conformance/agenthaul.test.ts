import { describe, expect, test } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { hostId, ssh } from "../src/providers/ssh.js";
import { makeCtx, type CheckConfig } from "../src/config.js";
import { acquire } from "../src/core/machine.js";
import { probe } from "../src/core/probe.js";
import { reap } from "../src/core/reaper.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { gitRepo, tempDir } from "../test/helpers.js";
import { hosts } from "./hosts.js";

// End to end on real SSH hosts: agenthaul's own jobs over the SSH driver.
describe.skipIf(hosts.length < 2)("agenthaul on ssh hosts", { timeout: 180_000 }, () => {
  const provider = () => ssh({ hosts: hosts.slice(0, 2), hostKeyChecking: "no" });
  const repo = gitRepo(
    { "package.json": "{}", "src/ok.sh": "echo fine", ".gitignore": "out/\n" },
    { ".env.local": "LOCAL_SECRET=never-upload\nFORWARD_ME=forwarded-value\n", "untracked.txt": "u" },
  );
  const ctx = makeCtx(repo);

  const config = (steps: Record<string, string>): CheckConfig => ({
    machine: { provider: provider(), persistent: { name: hostId(hosts[0]!) } },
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

  test("reap lists SSH claims, releases expired and --all claims, and protects persistent hosts", async () => {
    const p = provider();
    const m0 = await acquire({ provider: p, lifetimeMinutes: 5 }, "check");
    const m1 = await acquire({ provider: p, lifetimeMinutes: 5 }, "phone");
    const cfg = {
      check: { machine: { provider: p, persistent: { name: m0.id } }, steps: { ok: "true" } },
      phone: { machine: { provider: p, lifetimeMinutes: 5 } },
    };
    try {
      // Dry-run sees both claims without releasing either.
      const dry = await reap(cfg, { dryRun: true });
      expect(dry.deleted).toEqual([]);
      expect(dry.machines.find((m) => m.id === m0.id)).toMatchObject({ persistent: true, eligible: false, purpose: "check" });
      expect(dry.machines.find((m) => m.id === m1.id)).toMatchObject({ persistent: false, expired: false, eligible: false, purpose: "phone" });

      // Default reap before expiry releases nothing.
      const before = await reap(cfg);
      expect(before.deleted).toEqual([]);

      // Reap past expiry releases m1 while sparing persistent m0.
      const expired = await reap(cfg, { now: new Date(Date.now() + 10 * 60_000) });
      expect(expired.deleted.map((m) => m.id)).toEqual([m1.id]);
      expect((await p.list!()).map((m) => m.id)).toEqual([m0.id]);

      // Re-claim the freed host with a long lifetime, then reap with --all: releases m1Again, spares m0.
      const m1Again = await acquire({ provider: p, lifetimeMinutes: 60 }, "phone");
      expect(m1Again.id).toBe(m1.id);
      const forced = await reap(cfg, { all: true });
      expect(forced.deleted.map((m) => m.id)).toEqual([m1.id]);
      expect((await p.list!()).map((m) => m.id)).toEqual([m0.id]);
    } finally {
      await m0.destroy().catch(() => undefined);
      await m1.destroy().catch(() => undefined);
    }
  });
});
