import { phoneVerify } from "../src/phone/index.js";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx } from "../src/config.js";
import { withUsageLedger } from "../src/core/usage.js";
import { bootOutcome, waitScript } from "../src/phone/android/boot.js";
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

  test("waitScript extends the deadline on adb/android milestones up to maxLimit, and still fails at limit without milestones", () => {
    const dir = tempDir();
    // 1. ADB connects on first check (before limit=1), Android completes on second check (after limit=1, within grace=4).
    const countFile = join(dir, "count");
    const slowAdb = join(dir, "slow-adb");
    writeFileSync(
      slowAdb,
      `#!/bin/bash
if [[ $2 = getprop ]]; then
  n=$(( $(cat "${countFile}" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "${countFile}"
  if [ "$n" -ge 2 ]; then printf '1\\r\\n'; else printf '\\r\\n'; fi
fi
`,
      { mode: 0o700 },
    );
    const wrap = (inner: string) =>
      `bash -c 'exec -a "emulator -avd dummy" sleep 10' </dev/null >/dev/null 2>&1 &\npid=$!\ntrap 'kill "$pid" 2>/dev/null || true' EXIT\n(${inner})`;
    const okResult = bashAt(dir, wrap(waitScript(slowAdb, 1, { maxLimit: 10, phaseGraceSeconds: 4 })));
    expect(okResult.code).toBe(0);
    expect(bootOutcome({ ...okResult, ok: true, timedOut: false, output: okResult.stdout })).toMatchObject({
      failed: false,
      reason: undefined,
    });

    // 2. When ADB never responds, limit is not extended and exit is 1 with ADB timeout.
    const deadAdb = join(dir, "dead-adb");
    writeFileSync(deadAdb, "#!/bin/bash\nexit 1\n", { mode: 0o700 });
    const failResult = bashAt(dir, wrap(waitScript(deadAdb, 1, { maxLimit: 10, phaseGraceSeconds: 4 })));
    expect(failResult.code).toBe(1);
    expect(bootOutcome({ ...failResult, ok: false, timedOut: false, output: failResult.stdout })).toMatchObject({
      failed: true,
      reason: "ADB timeout",
    });

    // 3. When ADB connects but Android never completes, hard_end caps the extension.
    const stuckAdb = join(dir, "stuck-adb");
    writeFileSync(stuckAdb, "#!/bin/bash\nif [[ $2 = getprop ]]; then printf '\\r\\n'; fi\n", { mode: 0o700 });
    const capped = bashAt(dir, wrap(waitScript(stuckAdb, 1, { maxLimit: 2, phaseGraceSeconds: 20 })));
    expect(capped.code).toBe(1);
    expect(bootOutcome({ ...capped, ok: false, timedOut: false, output: capped.stdout })).toMatchObject({
      failed: true,
      reason: "Android timeout",
    });
  }, 15_000);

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

  test("waitScript caps post-android network wait and supports nc/curl fallbacks when ping fails", () => {
    const dir = tempDir();
    const defaultScript = waitScript("/usr/bin/adb", 300);
    expect(defaultScript).toContain("net_limit=45;");

    const wrap = (inner: string) =>
      `bash -c 'exec -a "emulator -avd dummy" sleep 15' </dev/null >/dev/null 2>&1 &\npid=$!\ntrap 'kill "$pid" 2>/dev/null || true' EXIT\n(${inner})`;

    // 1. After mark android succeeds, failing network probes fail fast at networkTimeoutSeconds (not 300s).
    const noNetBin = join(dir, "bin-none");
    mkdirSync(noNetBin);
    writeFileSync(join(noNetBin, "ping"), "#!/bin/bash\nexit 1\n", { mode: 0o700 });
    const adbNoNet = join(dir, "adb-no-net");
    writeFileSync(
      adbNoNet,
      `#!/bin/bash
if [[ $1 = shell && $2 = getprop ]]; then printf '1\\r\\n'; exit 0; fi
if [[ $1 = shell && $2 = pm && $3 = path ]]; then echo "package:/system/framework/framework-res.apk"; exit 0; fi
if [[ $1 = shell && $2 = *dns.google* ]]; then exit 1; fi
exit 0
`,
      { mode: 0o700 },
    );
    const t0 = Date.now();
    const netFail = bashAt(dir, wrap(waitScript(adbNoNet, 300, { networkTimeoutSeconds: 2 })));
    const elapsedMs = Date.now() - t0;
    expect(netFail.code).toBe(1);
    expect(elapsedMs).toBeLessThan(10_000);
    const failOutcome = bootOutcome({ ...netFail, ok: false, timedOut: false, output: netFail.stdout });
    expect(failOutcome.networkMs ?? Infinity).toBeLessThan(10_000);
    expect(failOutcome).toMatchObject({
      failed: true,
      reason: "network timeout",
      adbMs: expect.any(Number),
      androidMs: expect.any(Number),
      networkMs: expect.any(Number),
    });

    // 2. When ICMP ping fails, TCP fallback via nc succeeds with expected host/port args.
    const ncBin = join(dir, "bin-nc");
    const ncArgsFile = join(dir, "nc-args.log");
    mkdirSync(ncBin);
    writeFileSync(join(ncBin, "timeout"), '#!/bin/bash\nshift\nexec "$@"\n', { mode: 0o700 });
    writeFileSync(join(ncBin, "ping"), "#!/bin/bash\nexit 1\n", { mode: 0o700 });
    writeFileSync(join(ncBin, "nc"), `#!/bin/bash\nprintf '%s\\n' "$*" > ${JSON.stringify(ncArgsFile)}\nexit 0\n`, { mode: 0o700 });
    const adbNc = join(dir, "adb-nc");
    writeFileSync(
      adbNc,
      `#!/bin/bash
if [[ $1 = shell && $2 = getprop ]]; then printf '1\\r\\n'; exit 0; fi
if [[ $1 = shell && $2 = pm && $3 = path ]]; then echo "package:/system/framework/framework-res.apk"; exit 0; fi
if [[ $1 = shell && $2 = *dns.google* ]]; then PATH=${JSON.stringify(ncBin)} /bin/bash -c "$2"; exit $?; fi
exit 0
`,
      { mode: 0o700 },
    );
    const ncRes = bashAt(dir, wrap(waitScript(adbNc, 10)));
    expect(ncRes.code).toBe(0);
    expect(readFileSync(ncArgsFile, "utf8").trim()).toBe("-w 2 -z dns.google 443");
    expect(bootOutcome({ ...ncRes, ok: true, timedOut: false, output: ncRes.stdout })).toMatchObject({
      failed: false,
      reason: undefined,
      networkMs: expect.any(Number),
    });

    // 3. When ICMP ping fails and neither nc nor toybox is installed, curl HTTPS fallback succeeds.
    const curlBin = join(dir, "bin-curl");
    const curlArgsFile = join(dir, "curl-args.log");
    mkdirSync(curlBin);
    writeFileSync(join(curlBin, "timeout"), '#!/bin/bash\nshift\nexec "$@"\n', { mode: 0o700 });
    writeFileSync(join(curlBin, "ping"), "#!/bin/bash\nexit 1\n", { mode: 0o700 });
    writeFileSync(join(curlBin, "curl"), `#!/bin/bash\nprintf '%s\\n' "$*" > ${JSON.stringify(curlArgsFile)}\nexit 0\n`, { mode: 0o700 });
    const adbCurl = join(dir, "adb-curl");
    writeFileSync(
      adbCurl,
      `#!/bin/bash
if [[ $1 = shell && $2 = getprop ]]; then printf '1\\r\\n'; exit 0; fi
if [[ $1 = shell && $2 = pm && $3 = path ]]; then echo "package:/system/framework/framework-res.apk"; exit 0; fi
if [[ $1 = shell && $2 = *dns.google* ]]; then PATH=${JSON.stringify(curlBin)} /bin/bash -c "$2"; exit $?; fi
exit 0
`,
      { mode: 0o700 },
    );
    const curlRes = bashAt(dir, wrap(waitScript(adbCurl, 10)));
    expect(curlRes.code).toBe(0);
    expect(readFileSync(curlArgsFile, "utf8").trim()).toContain("https://dns.google/");
    expect(bootOutcome({ ...curlRes, ok: true, timedOut: false, output: curlRes.stdout })).toMatchObject({
      failed: false,
      reason: undefined,
      networkMs: expect.any(Number),
    });
  }, 15_000);
});
