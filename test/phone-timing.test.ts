import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx } from "../src/config.js";
import { withUsageLedger } from "../src/core/usage.js";
import { bootOutcome, waitScript } from "../src/presets/phone/boot.js";
import { phoneVerify } from "../src/presets/phone/verify.js";
import { bashAt, fakePhoneProvider, tempDir } from "./helpers.js";

function timings(dir: string) {
  return readFileSync(join(dir, "phone-timings.jsonl"), "utf8").trim().split("\n").map((line) =>
    JSON.parse(line) as { runId: string; elapsedMs: number; stage: string; status: string; durationMs?: number });
}

describe("phone verification timing", () => {
  test("guest clock marks ADB, Android, network and unlock in one bash invocation", () => {
    const dir = tempDir();
    const adb = join(dir, "fake adb");
    writeFileSync(adb, "#!/bin/bash\nif [[ $2 = getprop ]]; then printf '1\\r\\n'; fi\n", { mode: 0o700 });
    const result = bashAt(dir, waitScript(adb, 45));
    expect(result.code).toBe(0);
    expect(bootOutcome({ ...result, ok: true, timedOut: false, output: result.stdout })).toEqual({
      failed: false, reason: undefined, adbMs: expect.any(Number), androidMs: expect.any(Number),
      networkMs: expect.any(Number), unlockMs: expect.any(Number),
    });
  });

  test("a network timeout is distinct from a slow Android boot, and a failed flow still downloads and cleans up", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".maestro"));
    writeFileSync(join(dir, ".maestro/test.yaml"), "appId: x");
    const secret = "timing-canary";
    let waits = 0;
    const fake = fakePhoneProvider({
      onExec: (_, script) => {
        if (script.includes("sys.boot_completed") && ++waits === 1) {
          const stdout = "agenthaul-boot start 300.00\nagenthaul-boot adb 301.25\nagenthaul-boot android 305.00\nagenthaul-boot end 345.00\n";
          return { code: 1, stdout, stderr: secret, timedOut: false };
        }
        if (script.includes('echo "AGENTHAUL-JOB')) {
          const out = Buffer.from("Running on emulator\n > Flow test\n");
          return { code: 0, stdout: `AGENTHAUL-JOB 1 ${out.length} 0 0\n${out.toString("base64")}\n\n`, stderr: "", timedOut: false };
        }
        return undefined;
      },
    });
    const progress: string[] = [];
    const result = await withUsageLedger(join(dir, "usage.jsonl"), () => phoneVerify({
      machine: { provider: fake.provider, from: secret },
      quickBootTimeoutSeconds: 45,
      maestro: { env: () => ({ TOKEN: secret }) },
    }, makeCtx(dir), { args: { url: secret }, onProgress: (msg) => progress.push(msg) }));
    expect(result.ok).toBe(false);
    const rows = timings(dir);
    expect(result.runId).toBeDefined();
    expect(new Set(rows.map((r) => r.runId))).toEqual(new Set([result.runId ?? ""]));
    expect(rows.every((r, i) => r.elapsedMs >= (rows[i - 1]?.elapsedMs ?? 0))).toBe(true);
    const done = rows.filter((r) => r.status !== "start");
    expect(done.every((r) => (r.durationMs ?? -1) >= 0)).toBe(true);
    expect(done.find((r) => r.stage === "Quick Boot")).toMatchObject({
      status: "failed", reason: "network timeout", adbMs: 1250, androidMs: 3750, networkMs: 40000,
    });
    expect(done.slice(-8).map((r) => [r.stage, r.status])).toEqual([
      ["cold boot", "ok"], ["boot UI", "ok"], ["Maestro setup", "ok"], ["Maestro startup", "ok"],
      ["Maestro flow", "failed"], ["download", "ok"], ["cleanup", "ok"], ["verify", "failed"],
    ]);
    expect(JSON.stringify({ rows, progress })).not.toContain(secret);
    expect(statSync(join(dir, "phone-timings.jsonl")).mode & 0o777).toBe(0o600);
  });

  test("a broken listener and storage errors cannot prevent cleanup or mask a hook exception", async () => {
    const dir = tempDir();
    const fake = fakePhoneProvider();
    const run = () => withUsageLedger(join(dir, "usage.jsonl"), () => phoneVerify({
      machine: { provider: fake.provider },
      prepare: () => { throw new Error("private hook error"); },
    }, makeCtx(dir), { onProgress: () => { throw new Error("gone"); } }));
    await expect(run()).rejects.toThrow("private hook error");
    expect(timings(dir).slice(-4).map((r) => [r.stage, r.status])).toEqual([
      ["prepare", "failed"], ["cleanup", "start"], ["cleanup", "ok"], ["verify", "failed"],
    ]);
    expect(JSON.stringify(timings(dir))).not.toContain("private");
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "");
    await expect(withUsageLedger(join(blocked, "usage.jsonl"), () =>
      phoneVerify({ machine: { provider: fake.provider } }, makeCtx(dir)))).resolves.toMatchObject({ ok: true });
    expect(fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);
  });
});
