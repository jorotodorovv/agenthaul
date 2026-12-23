import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { main } from "../src/cli.js";
import { makeCtx, validateConfig, type AgenthaulConfig, type PhoneConfig } from "../src/config.js";
import { Machine } from "../src/core/machine.js";
import type { ImageStore } from "../src/core/provider.js";
import { withUsageLedger } from "../src/core/usage.js";
import { createMcpServer } from "../src/mcp/server.js";
import { bootOutcome, waitScript } from "../src/presets/phone/boot.js";
import {
  expoGoInstallScript,
  expoGoVerifyCacheScript,
  matchesExpoGoVersion,
  normalizeExpoSdk,
  parseExpoGoStatus,
} from "../src/presets/phone/expo.js";
import { ensureImage, resolveImageExpoSdk } from "../src/presets/phone/image.js";
import { Phone, phoneUp } from "../src/presets/phone/index.js";
import {
  claimExplicitPhone,
  claimPooledPhone,
  clearPooledPhones,
  destroyRetiredPhones,
  listPooledPhones,
  poolCriteria,
  PROJECT_LABEL,
  projectIsolationKey,
  registerPooledPhone,
  releasePooledPhone,
  releaseRetirementClaim,
  removePooledPhone,
} from "../src/presets/phone/pool.js";
import {
  canAttemptAutoRecovery,
  getSnapshotHealth,
  isSnapshotQuarantined,
  recordQuickBootFailure,
  recordQuickBootSuccess,
  recordRecoveryAttempt,
} from "../src/presets/phone/snapshot-health.js";
import { phoneVerify } from "../src/presets/phone/verify.js";
import { bashAt, connectMcp, fakePhoneProvider, gitRepo, tempDir } from "./helpers.js";

function makeValidApkZip(path: string): { sha256: string; size: number } {
  const py = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as zf:
    zf.writestr("AndroidManifest.xml", b"manifest-bytes")
`;
  const r = spawnSync("python3", ["-c", py, path]);
  if (r.status !== 0) throw new Error(r.stderr.toString());
  const bytes = readFileSync(path);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

describe("Quick Boot timeout, early exit detection, and cold boot readiness", () => {
  test("waitScript detects fatal emulator exit and snapshot load failure early without waiting for full timeout", () => {
    const dir = tempDir();
    const deadAdb = join(dir, "dead-adb");
    writeFileSync(deadAdb, "#!/bin/bash\nexit 1\n", { mode: 0o700 });

    // 1. Emulator process not running -> immediate exit 2 ("emulator stopped") well under 20s limit.
    const t0 = Date.now();
    const stopped = bashAt(dir, waitScript(deadAdb, 20));
    expect(stopped.code).toBe(2);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(bootOutcome({ ...stopped, ok: false, timedOut: false, output: stopped.stdout })).toMatchObject({
      failed: true,
      reason: "emulator stopped",
    });

    // 2. Emulator running, but log reports "Failed to load snapshot" -> exit 3 ("snapshot load failed") immediately.
    const logFile = join(dir, "emu.log");
    writeFileSync(logFile, "INFO | Loading snapshot 'ready'...\nWARNING | Failed to load snapshot 'ready'\n");
    const wrap = (inner: string) =>
      `bash -c 'exec -a "emulator -avd dummy" sleep 15' </dev/null >/dev/null 2>&1 &\npid=$!\ntrap 'kill "$pid" 2>/dev/null || true' EXIT\n(${inner})`;
    const t1 = Date.now();
    const snapFail = bashAt(dir, wrap(waitScript(deadAdb, 20, { quickBootSnapshot: "ready", logFile })));
    expect(snapFail.code).toBe(3);
    expect(Date.now() - t1).toBeLessThan(5_000);
    expect(bootOutcome({ ...snapFail, ok: false, timedOut: false, output: snapFail.stdout })).toMatchObject({
      failed: true,
      reason: "snapshot load failed",
    });
  });

  test("waitScript requires pm path android before marking Android booted", () => {
    const dir = tempDir();
    const pmCount = join(dir, "pm-count");
    const adb = join(dir, "adb");
    writeFileSync(
      adb,
      `#!/bin/bash
if [[ $2 = getprop ]]; then printf '1\\r\\n'; exit 0; fi
if [[ $2 = pm && $3 = path ]]; then
  n=$(( $(cat "${pmCount}" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "${pmCount}"
  [ "$n" -ge 2 ] && { echo "package:/system/framework/framework-res.apk"; exit 0; }
  exit 1
fi
exit 0
`,
      { mode: 0o700 },
    );
    const wrap = (inner: string) =>
      `bash -c 'exec -a "emulator -avd dummy" sleep 10' </dev/null >/dev/null 2>&1 &\npid=$!\ntrap 'kill "$pid" 2>/dev/null || true' EXIT\n(${inner})`;
    const r = bashAt(dir, wrap(waitScript(adb, 10)));
    expect(r.code).toBe(0);
    expect(Number(readFileSync(pmCount, "utf8").trim())).toBe(2);
    expect(bootOutcome({ ...r, ok: true, timedOut: false, output: r.stdout })).toMatchObject({
      failed: false,
      reason: undefined,
    });
  });
});

describe("Expo Go verification and offline APK cache", () => {
  test("normalizeExpoSdk and parseExpoGoStatus reject broken pkg=null and missing pm path", () => {
    expect(normalizeExpoSdk("58")).toEqual({ major: "58", full: "58.0.0" });
    expect(normalizeExpoSdk("^58.0.7")).toEqual({ major: "58", full: "58.0.0" });
    expect(normalizeExpoSdk("")).toBeUndefined();

    // Exact observed cold-boot failure shape: versionCode present, pkg=null, empty pm path.
    const broken = parseExpoGoStatus(
      "===AGENTHAUL-PM-PATH===\n\n===AGENTHAUL-DUMPSYS===\nPackage [host.exp.exponent]:\n  pkg=null\n  versionCode=472 targetSdk=36\n",
    );
    expect(broken.valid).toBe(false);
    expect(broken.brokenPkg).toBe(true);
    expect(broken.sdkMajor).toBeUndefined();

    const missingPm = parseExpoGoStatus(
      "===AGENTHAUL-PM-PATH===\n\n===AGENTHAUL-DUMPSYS===\n  versionName=58.0.7\n",
    );
    expect(missingPm.valid).toBe(false);

    const healthy = parseExpoGoStatus(
      "===AGENTHAUL-PM-PATH===\npackage:/data/app/~~abc/host.exp.exponent/base.apk\n===AGENTHAUL-DUMPSYS===\n  pkg=Package{123 host.exp.exponent}\n  versionName=58.0.7\n",
    );
    expect(healthy).toEqual({
      installed: true,
      valid: true,
      brokenPkg: false,
      packagePath: "/data/app/~~abc/host.exp.exponent/base.apk",
      versionName: "58.0.7",
      sdkMajor: "58",
    });
  });

  test("expoGoVerifyCacheScript handles valid, missing, stale, and corrupt cached APKs", () => {
    const dir = tempDir("agenthaul-expo-cache-");
    const me = spawnSync("id", ["-un"]).stdout.toString().trim();
    const cacheDir = join(dir, ".cache/agenthaul/expo-go");
    const runCheck = (sdk: string) => {
      // Rewrite getent lookup to use HOME in local test.
      const script = expoGoVerifyCacheScript(me, sdk).replace(
        /\$\(getent passwd [^)]+\)/,
        dir,
      );
      return bashAt(dir, script).stdout.trim();
    };

    // 1. Missing
    expect(runCheck("58")).toBe("AGENTHAUL-CACHE missing");

    // 2. Valid cached APK
    mkdirSync(cacheDir, { recursive: true });
    const apkPath = join(cacheDir, "sdk-58.apk");
    const metaPath = join(cacheDir, "sdk-58.json");
    const { sha256, size } = makeValidApkZip(apkPath);
    writeFileSync(metaPath, JSON.stringify({ sdk: "58", sdkFull: "58.0.0", sha256, size }));
    expect(runCheck("58")).toBe(`AGENTHAUL-CACHE valid ${sha256} ${size}`);

    // 3. SDK change -> missing for 59
    expect(runCheck("59")).toBe("AGENTHAUL-CACHE missing");

    // 4. Stale metadata (sdk mismatch)
    writeFileSync(metaPath, JSON.stringify({ sdk: "57", sdkFull: "57.0.0", sha256, size }));
    expect(runCheck("58")).toBe("AGENTHAUL-CACHE stale sdk-mismatch");

    // 5. Corrupt: sha256 mismatch
    writeFileSync(metaPath, JSON.stringify({ sdk: "58", sdkFull: "58.0.0", sha256: "a".repeat(64), size }));
    expect(runCheck("58")).toBe("AGENTHAUL-CACHE corrupt sha256-mismatch");

    // 6. Corrupt: truncated/non-zip APK with matching sha256
    writeFileSync(apkPath, "not-a-zip");
    const badBytes = readFileSync(apkPath);
    writeFileSync(
      metaPath,
      JSON.stringify({
        sdk: "58",
        sdkFull: "58.0.0",
        sha256: createHash("sha256").update(badBytes).digest("hex"),
        size: badBytes.length,
      }),
    );
    expect(runCheck("58")).toBe("AGENTHAUL-CACHE corrupt invalid-zip");

    // 7. Corrupt: malformed JSON
    writeFileSync(metaPath, "{bad-json");
    expect(runCheck("58")).toBe("AGENTHAUL-CACHE corrupt invalid-json");
  });

  test("expoGoInstallScript warns and continues with verified install when cache persistence fails", () => {
    const dir = tempDir();
    const binDir = join(dir, "bin");
    const homeDir = join(dir, "home");
    const cacheDir = join(homeDir, ".cache/agenthaul/expo-go");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    const fixtureApk = join(dir, "fixture.apk");
    makeValidApkZip(fixtureApk);

    const adbPath = join(binDir, "adb");
    writeFileSync(
      adbPath,
      `#!/usr/bin/env bash
if [ "$1" = "install" ]; then exit 0; fi
if [ "$1" = "shell" ] && [ "$2" = "pm" ]; then echo "package:/data/app/host.exp.exponent/base.apk"; exit 0; fi
if [ "$1" = "shell" ] && [ "$2" = "dumpsys" ]; then echo "versionName=58.0.7"; exit 0; fi
exit 0
`,
    );
    chmodSync(adbPath, 0o755);

    const getentPath = join(binDir, "getent");
    writeFileSync(getentPath, `#!/usr/bin/env bash\necho "fakeuser:x:1000:1000::${homeDir}:/bin/bash"\n`);
    chmodSync(getentPath, 0o755);

    const sudoPath = join(binDir, "sudo");
    writeFileSync(sudoPath, `#!/usr/bin/env bash\nexit 1\n`);
    chmodSync(sudoPath, 0o755);

    const curlPath = join(binDir, "curl");
    writeFileSync(
      curlPath,
      `#!/usr/bin/env bash
out=""
for ((i=1; i<=$#; i++)); do
  if [ "\${!i}" = "-o" ]; then
    next=$((i+1))
    out="\${!next}"
  fi
done
if [ -n "$out" ]; then
  cp ${JSON.stringify(fixtureApk)} "$out"
else
  printf '{"data":{"sdkVersions":{"58.0.0":{"androidClientUrl":"https://example.test/expo-58.apk","androidClientVersion":"58.0.7"}}}}'
fi
`,
    );
    chmodSync(curlPath, 0o755);

    // Make cacheDir read-only so cp/meta persistence fails after verified install.
    chmodSync(cacheDir, 0o555);
    try {
      const script = expoGoInstallScript(adbPath, "fakeuser", "58");
      const res = spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("AGENTHAUL-EXPO-INSTALL network 58.0.7");
      expect(res.stderr).toContain("Warning: could not persist offline Expo Go cache for SDK 58; continuing with verified install.");
    } finally {
      chmodSync(cacheDir, 0o755);
    }
  });

  test("ensureExpoGo reinstalls from offline cache when broken pkg=null is detected and records stage timing", async () => {
    const dir = tempDir();
    let installed = false;
    const fake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-EXPO-INSTALL")) {
          installed = true;
          return { code: 0, stdout: "AGENTHAUL-EXPO-INSTALL offline-cache\n", stderr: "", timedOut: false };
        }
        if (script.includes("AGENTHAUL-PM-PATH")) {
          return {
            code: 0,
            stdout: installed
              ? "===AGENTHAUL-PM-PATH===\npackage:/data/app/host.exp.exponent/base.apk\n===AGENTHAUL-DUMPSYS===\nversionName=58.0.7\n"
              : "===AGENTHAUL-PM-PATH===\n\n===AGENTHAUL-DUMPSYS===\n  pkg=null\n  versionCode=472\n",
            stderr: "",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    const ledger = join(dir, "usage.jsonl");
    const result = await withUsageLedger(ledger, () =>
      phoneVerify(
        {
          machine: { provider: fake.provider, from: "snap" },
          expoGo: { sdk: () => "58" },
        },
        makeCtx(dir),
        { steps: [{ action: "ui" }] },
      ),
    );
    expect(result.ok).toBe(true);
    expect(installed).toBe(true);
    const rows = readFileSync(join(dir, "phone-timings.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { stage: string; status: string; reason?: string });
    expect(rows.find((r) => r.stage === "Expo Go install" && r.status === "ok")).toMatchObject({
      reason: "offline cache",
    });
  });

  test("resolveImageExpoSdk falls back to phone.expoGo.sdk when image.expoSdk is omitted", () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    expect(
      resolveImageExpoSdk(
        {
          machine: { provider: fake.provider },
          expoGo: { sdk: () => "58" },
          image: { snapshot: "s", label: () => "l" },
        },
        makeCtx(root),
      ),
    ).toEqual({ major: "58", full: "58.0.0" });
  });
});

function makeMockImageProvider(options: {
    initial?: { id: string; label: string };
    onExec?: (id: string, script: string) => import("../src/core/provider.js").ExecResult | undefined;
  }) {
    const fake = fakePhoneProvider({
      onExec: (id, script) => {
        if (script.includes('echo "AGENTHAUL-JOB')) {
          const out = Buffer.from("Phone image ready\n");
          return {
            code: 0,
            stdout: `AGENTHAUL-JOB 0 ${out.length} 0 0\n${out.toString("base64")}\n\n`,
            stderr: "",
            timedOut: false,
          };
        }
        return options.onExec?.(id, script);
      },
    });
    let current = options.initial ? { ...options.initial } : undefined;
    let stageSeq = 0;
    const staged: string[] = [];
    const promoted: Array<{ stagedId: string; name: string; label: string; replacing?: string }> = [];
    const removed: string[] = [];

    const images: ImageStore = {
      async get(name) {
        return current && name ? { ...current } : undefined;
      },
      async save(_machineId, _name, label) {
        current = { id: `saved-${++stageSeq}`, label };
      },
      async stage(_machineId, label) {
        const id = `staged-${++stageSeq}`;
        staged.push(id);
        return { id, label };
      },
      async promote(stagedId, name, label, replacing) {
        promoted.push({ stagedId, name, label, ...(replacing ? { replacing: replacing.id } : {}) });
        current = { id: stagedId, label };
      },
      async remove(id) {
        removed.push(id);
      },
    };
    const createInputs: Array<import("../src/core/provider.js").CreateInput> = [];
    const origCreate = fake.provider.create.bind(fake.provider);
    const provider = {
      ...fake.provider,
      async create(input: import("../src/core/provider.js").CreateInput) {
        createInputs.push(input);
        return origCreate(input);
      },
      images,
    };
    return { fake, provider, staged, promoted, removed, createInputs, getCurrent: () => current };
  }

describe("Staged snapshot validation, promotion, and quarantine auto-recovery", () => {

  test("stages snapshot, destroys builder VM, validates Quick Boot + cold boot + Expo Go on a fresh VM, then promotes", async () => {
    const root = tempDir();
    const snapName = `test-snap-${Date.now()}`;
    const mock = makeMockImageProvider({ initial: { id: "old-good-1", label: "old" } });
    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      expoGo: { sdk: () => "58" },
      image: { snapshot: snapName, label: () => "Expo SDK 58" },
    };

    const result = await withUsageLedger(join(root, "usage.jsonl"), () => ensureImage(config, makeCtx(root)));
    expect(result).toEqual({ id: "staged-1", label: "Expo SDK 58" });
    expect(mock.staged).toEqual(["staged-1"]);
    expect(mock.promoted).toEqual([{ stagedId: "staged-1", name: snapName, label: "Expo SDK 58", replacing: "old-good-1" }]);
    expect(mock.removed).toEqual(["old-good-1"]);
    // Builder VM (phone-vm-1) destroyed BEFORE validator VM (phone-vm-2) created; both destroyed.
    expect(mock.fake.created).toEqual(["phone-vm-1", "phone-vm-2"]);
    expect(mock.fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);
    expect(mock.fake.events.indexOf("destroy:phone-vm-1")).toBeLessThan(mock.fake.events.indexOf("create:phone-vm-2"));
    // Validator checked BOTH Quick Boot (-snapshot ready) and cold boot (-no-snapshot) + Expo Go cache.
    expect(mock.fake.scripts.some((s) => s.includes("-snapshot ready"))).toBe(true);
    expect(mock.fake.scripts.some((s) => s.includes("-no-snapshot "))).toBe(true);
    expect(mock.fake.events).toContain("expo:cache-check");
  });

  test("preserves known-good snapshot and deletes staged snapshot when cold-boot Expo Go validation fails", async () => {
    const root = tempDir();
    const snapName = `test-fail-snap-${Date.now()}`;
    let expoChecks = 0;
    const mock = makeMockImageProvider({
      initial: { id: "known-good-99", label: "Expo SDK 57" },
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-PM-PATH")) {
          expoChecks += 1;
          // Passes on Quick Boot (1st check), fails with pkg=null on cold boot (2nd check)!
          if (expoChecks === 2) {
            return {
              code: 0,
              stdout: "===AGENTHAUL-PM-PATH===\n\n===AGENTHAUL-DUMPSYS===\n  pkg=null\n  versionCode=472\n",
              stderr: "",
              timedOut: false,
            };
          }
        }
        return undefined;
      },
    });
    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      expoGo: { sdk: () => "58" },
      image: { snapshot: snapName, label: () => "Expo SDK 58" },
    };

    await expect(
      withUsageLedger(join(root, "usage.jsonl"), () => ensureImage(config, makeCtx(root))),
    ).rejects.toThrow(/cold boot.*pkg=null/);

    // Known-good snapshot is preserved; staged snapshot was deleted and never promoted!
    expect(mock.getCurrent()).toEqual({ id: "known-good-99", label: "Expo SDK 57" });
    expect(mock.promoted).toEqual([]);
    expect(mock.removed).toEqual(["staged-1"]);
    expect(mock.fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);
  });

  test("quarantines snapshot after repeated Quick Boot failures, skips bad restores, and bounds recovery rebuilds", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const key = { provider: "fake-phone", snapshot: "q-snap", snapshotId: "sh-bad-1" };

    // 1. Threshold = 2: first failure does not quarantine; second failure quarantines.
    const f1 = recordQuickBootFailure(key, "ADB timeout", { ledgerPath: ledger });
    expect(f1.newlyQuarantined).toBe(false);
    expect(isSnapshotQuarantined(key, { ledgerPath: ledger })).toBe(false);

    const f2 = recordQuickBootFailure(key, "ADB timeout", { ledgerPath: ledger });
    expect(f2.newlyQuarantined).toBe(true);
    expect(isSnapshotQuarantined(key, { ledgerPath: ledger })).toBe(true);

    // 2. Bounded auto-recovery: allowed once, then blocked by cooldown, then blocked by maxAutoRebuilds.
    let nowMs = 1_700_000_000_000;
    const opts = { ledgerPath: ledger, now: () => nowMs, maxAutoRebuilds: 2, rebuildCooldownMinutes: 15 };
    expect(canAttemptAutoRecovery(key, opts)).toMatchObject({ allowed: true });

    recordRecoveryAttempt(key, opts);
    expect(canAttemptAutoRecovery(key, opts)).toMatchObject({ allowed: false, reason: "cooldown" });

    // Advance past 15m cooldown -> 2nd attempt allowed
    nowMs += 16 * 60_000;
    expect(canAttemptAutoRecovery(key, opts)).toMatchObject({ allowed: true });

    recordRecoveryAttempt(key, opts);
    // Advance past 30m cooldown -> blocked by max-rebuilds (2/2)
    nowMs += 60 * 60_000;
    expect(canAttemptAutoRecovery(key, opts)).toMatchObject({ allowed: false, reason: "max-rebuilds" });

    // 3. Success resets health record
    recordQuickBootSuccess(key, { ledgerPath: ledger });
    expect(isSnapshotQuarantined(key, { ledgerPath: ledger })).toBe(false);
    expect(getSnapshotHealth(key, { ledgerPath: ledger })?.consecutiveFailures).toBe(0);
  });

  test("phoneUp quarantines repeatedly failing Quick Boot snapshots and skips bad restores on subsequent runs", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const snapName = `quarantine-live-${Date.now()}`;
    let qbAttempts = 0;

    const mock = makeMockImageProvider({
      initial: { id: "sh-flaky-1", label: "Expo SDK 58" },
      onExec: (_id, script) => {
        if (script.includes("sys.boot_completed") && script.includes("qb_snap=ready")) {
          qbAttempts += 1;
          return {
            code: 1,
            stdout: "agenthaul-boot start 10.00\nagenthaul-boot end 30.00\n",
            stderr: "Not booted and online after 20s.\n",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      image: { snapshot: snapName, label: () => "Expo SDK 58", autoRebuild: false },
    };

    await withUsageLedger(ledger, async () => {
      // Run 1 & 2: Quick Boot fails -> falls back to cold boot -> quarantines sh-flaky-1 after 2 failures.
      const p1 = await phoneUp(config, makeCtx(root));
      await p1.machine.destroy();
      expect(qbAttempts).toBe(1);
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-flaky-1" })).toBe(false);

      const p2 = await phoneUp(config, makeCtx(root));
      await p2.machine.destroy();
      expect(qbAttempts).toBe(2);
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-flaky-1" })).toBe(true);

      // Run 3: snapshot is quarantined -> skips Quick Boot immediately (qbAttempts stays 2!) and cold boots.
      const p3 = await phoneUp(config, makeCtx(root));
      await p3.machine.destroy();
      expect(qbAttempts).toBe(2);
    });
  });

  test("quarantined snapshot with autoRebuild recovers cleanly when validation passes, and avoids rebuild storms on failure", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const snapName = `auto-recover-${Date.now()}`;
    let failValidation = true;
    const mock = makeMockImageProvider({
      initial: { id: "sh-broken-1", label: "Expo SDK 58" },
      onExec: (_id, script) => {
        if (failValidation && script.includes("AGENTHAUL-CACHE") && !script.includes("AGENTHAUL-EXPO-INSTALL")) {
          return { code: 0, stdout: "AGENTHAUL-CACHE missing\n", stderr: "", timedOut: false };
        }
        return undefined;
      },
    });
    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      expoGo: { sdk: () => "58" },
      image: {
        snapshot: snapName,
        label: () => "Expo SDK 58",
        autoRebuild: true,
        recovery: { quarantineThreshold: 1, maxAutoRebuilds: 2, rebuildCooldownMinutes: 15 },
      },
    };

    await withUsageLedger(ledger, async () => {
      // Pre-quarantine sh-broken-1.
      recordQuickBootFailure({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-broken-1" }, "ADB timeout", {
        quarantineThreshold: 1,
      });

      // Attempt 1: validation fails -> existing sh-broken-1 preserved -> phoneUp STILL succeeds via cold boot!
      const p1 = await phoneUp(config, makeCtx(root));
      await p1.machine.destroy();
      expect(mock.getCurrent()).toEqual({ id: "sh-broken-1", label: "Expo SDK 58" });
      expect(mock.staged).toEqual(["staged-1"]);
      expect(mock.removed).toEqual(["staged-1"]);

      // Immediate Run 2: cooldown active -> NO second rebuild storm! Goes straight to cold boot.
      const p2 = await phoneUp(config, makeCtx(root));
      await p2.machine.destroy();
      expect(mock.staged).toEqual(["staged-1"]);

      // Now simulate cooldown elapsed + healthy rebuild -> promotes staged-2 and replaces sh-broken-1!
      failValidation = false;
      const snapName2 = `auto-recover-ok-${Date.now()}`;
      const mock2 = makeMockImageProvider({ initial: { id: "sh-broken-2", label: "Expo SDK 58" } });
      recordQuickBootFailure({ provider: "fake-phone", snapshot: snapName2, snapshotId: "sh-broken-2" }, "ADB timeout", {
        quarantineThreshold: 1,
      });
      const p3 = await phoneUp(
        {
          ...config,
          machine: { provider: mock2.provider },
          image: { ...config.image!, snapshot: snapName2 },
        },
        makeCtx(root),
      );
      await p3.machine.destroy();
      expect(mock2.getCurrent()).toEqual({ id: "staged-1", label: "Expo SDK 58" });
      expect(mock2.promoted).toHaveLength(1);
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName2, snapshotId: "staged-1" })).toBe(false);
    });
  });

  test("ensureImage refreshes incrementally from existing snapshot by default, uses plain Ubuntu on --full, and escalates recovery attempts", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");

    const decodedJobScripts = (scripts: readonly string[]) =>
      scripts
        .flatMap((s) => [...s.matchAll(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8")));

    // 1. Default `ensureImage` with an existing snapshot boots `from: old.id` and runs phone-image.sh with RESET_AVD=1.
    const incMock = makeMockImageProvider({ initial: { id: "sh-prev-1", label: "Expo SDK 57" } });
    const incConfig: PhoneConfig = {
      machine: { provider: incMock.provider },
      expoGo: { sdk: () => "58" },
      image: { snapshot: `inc-${Date.now()}`, label: () => "Expo SDK 58" },
    };
    await withUsageLedger(ledger, () => ensureImage(incConfig, makeCtx(root)));
    expect(incMock.createInputs[0]?.from).toBe("sh-prev-1");
    expect(decodedJobScripts(incMock.fake.scripts).some((s) => s.includes("export RESET_AVD=1"))).toBe(true);

    // 2. Explicit `full: true` boots from plain Ubuntu (`from` omitted) with RESET_AVD=0.
    const fullMock = makeMockImageProvider({ initial: { id: "sh-prev-2", label: "Expo SDK 57" } });
    const fullConfig: PhoneConfig = {
      machine: { provider: fullMock.provider },
      expoGo: { sdk: () => "58" },
      image: { snapshot: `full-${Date.now()}`, label: () => "Expo SDK 58" },
    };
    await withUsageLedger(ledger, () => ensureImage(fullConfig, makeCtx(root), { full: true }));
    expect(fullMock.createInputs[0]?.from).toBeUndefined();
    expect(decodedJobScripts(fullMock.fake.scripts).some((s) => s.includes("export RESET_AVD=0"))).toBe(true);

    // 3. Quarantined recovery: 1st attempt refreshes incrementally from existing snapshot (0 GB Android SDK re-download).
    const snapQ = `q-inc-${Date.now()}`;
    const qMock = makeMockImageProvider({ initial: { id: "sh-q-1", label: "Expo SDK 58" } });
    await withUsageLedger(ledger, async () => {
      recordQuickBootFailure({ provider: "fake-phone", snapshot: snapQ, snapshotId: "sh-q-1" }, "ADB timeout", {
        quarantineThreshold: 1,
      });
      await ensureImage(
        {
          machine: { provider: qMock.provider },
          expoGo: { sdk: () => "58" },
          image: { snapshot: snapQ, label: () => "Expo SDK 58", autoRebuild: true, recovery: { quarantineThreshold: 1 } },
        },
        makeCtx(root),
        { onlyIfStale: true, auto: true },
      );
      expect(qMock.createInputs[0]?.from).toBe("sh-q-1");
      expect(decodedJobScripts(qMock.fake.scripts).some((s) => s.includes("export RESET_AVD=1"))).toBe(true);
    });

    // 4. Verify assets/phone-image.sh passes bash -n syntax check and includes bandwidth-saving guards.
    const scriptPath = join(process.cwd(), "assets/phone-image.sh");
    const syntax = spawnSync("bash", ["-n", scriptPath]);
    expect(syntax.status).toBe(0);
    const scriptText = readFileSync(scriptPath, "utf8");
    expect(scriptText).toContain("Acquire::Languages=none");
    expect(scriptText).toContain("--no-install-recommends");
    expect(scriptText).toContain("missing_sdk");
    expect(scriptText).toContain("Reusing verified cached Expo Go APK");
    expect(scriptText).toContain('installed_maestro}" != "${MAESTRO_VERSION}"');
  });
});

describe("Opt-in phone reuse with isolation, exclusive lease, health checks, state reset, and cleanup", () => {
  test("reuses a healthy phone across related verifications, resets app/session state, and keeps disposable default", async () => {
    const repo = gitRepo({ ".maestro/smoke.yaml": "appId: host.exp.exponent\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    const fake = fakePhoneProvider({ maestroExitCode: 0, maestroShots: ["shot.png"] });
    const config: AgenthaulConfig = {
      phone: {
        machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 30 },
        expoGo: { sdk: () => "58" },
        reuse: { maxLifetimeMinutes: 30, idleTimeoutMinutes: 15, maxReuses: 2 },
      },
    };

    await withUsageLedger(ledger, async () => {
      // 1. Default disposable: creates & destroys VM immediately.
      const disp = await phoneVerify(config, makeCtx(repo), { flow: ".maestro/smoke.yaml" });
      expect(disp.ok).toBe(true);
      expect(disp.reused).toBeUndefined();
      expect(disp.pooled).toBeUndefined();
      expect(fake.created).toEqual(["phone-vm-1"]);
      expect(fake.destroyed).toEqual(["phone-vm-1"]);

      // 2. First opted-in reusePhone run: boots VM-2 into pool, resets on release, keeps alive.
      const first = await phoneVerify(config, makeCtx(repo), { flow: ".maestro/smoke.yaml", reusePhone: true });
      expect(first.ok).toBe(true);
      expect(first.reused).toBeUndefined();
      expect(first.pooled).toBe(true);
      expect(first.machineId).toBe("phone-vm-2");
      expect(fake.created).toEqual(["phone-vm-1", "phone-vm-2"]);
      expect(fake.destroyed).toEqual(["phone-vm-1"]);
      expect(fake.events.filter((e) => e === "phone:reset")).toHaveLength(1);

      // 3. Second opted-in reusePhone run: reuses VM-2 (no VM-3 created!), runs health check + pre-reset + post-reset,
      // and retires/destroys VM-2 since maxReuses=2 is now reached!
      const second = await phoneVerify(config, makeCtx(repo), { flow: ".maestro/smoke.yaml", reusePhone: true });
      expect(second.ok).toBe(true);
      expect(second.reused).toBe(true);
      expect(second.pooled).toBeUndefined();
      expect(fake.created).toEqual(["phone-vm-1", "phone-vm-2"]);
      expect(fake.destroyed).toEqual(["phone-vm-1", "phone-vm-2"]);
      expect(fake.events).toContain("phone:health");
      expect(fake.events.filter((e) => e === "phone:reset").length).toBeGreaterThanOrEqual(3);
      // Verify reset script scrubs Expo Go, Chrome, clipboard, and logcat.
      const resetScript = fake.scripts.find((s) => s.includes("pm clear"));
      expect(resetScript).toContain("host.exp.exponent");
      expect(resetScript).toContain("com.android.chrome");
      expect(resetScript).toContain("logcat -c");
      expect(resetScript).toContain("cmd clipboard set");
    });
  });

  test("enforces project isolation, scope isolation, exclusive leases, and retires unhealthy or unresettable phones", async () => {
    const repoA = gitRepo({ "a.txt": "a\n" });
    const repoB = gitRepo({ "b.txt": "b\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    const fake = fakePhoneProvider();
    const cfg: PhoneConfig = {
      machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 30 },
      expoGo: { sdk: () => "58" },
    };

    await withUsageLedger(ledger, async () => {
      const critA = poolCriteria(cfg, makeCtx(repoA), "pr-1");
      const critB = poolCriteria(cfg, makeCtx(repoB), "pr-1");
      expect(critA.projectKey).not.toBe(critB.projectKey);

      // Register a pooled phone for Repo A and release it.
      const reg = registerPooledPhone("vm-iso-1", critA, { lifetimeMinutes: 30, idleTimeoutMs: 15 * 60_000, maxReuses: 5 });
      releasePooledPhone("vm-iso-1", reg.leaseId);

      // Repo B cannot claim Repo A's phone even explicitly!
      expect(() => claimExplicitPhone("vm-iso-1", critB)).toThrow(/belongs to a different project/);

      // Repo A can claim it exclusively; a second concurrent claim on the same ID is rejected!
      const lease1 = claimExplicitPhone("vm-iso-1", critA);
      expect(() => claimExplicitPhone("vm-iso-1", critA)).toThrow(/currently in use/);
      releasePooledPhone("vm-iso-1", lease1.leaseId);

      // Cleanup helper destroys idle phones for Repo A only.
      fake.created.push("vm-iso-1");
      const cleared = await clearPooledPhones(cfg, makeCtx(repoA));
      expect(cleared.destroyed).toEqual(["vm-iso-1"]);
      expect(listPooledPhones({ projectKey: projectIsolationKey(repoA) })).toEqual([]);
    });

    // Unhealthy pooled phone is automatically retired and a fresh phone is booted instead.
    let healthCount = 0;
    const flaky = fakePhoneProvider({
      onExec: (id, script) => {
        if (script.includes("AGENTHAUL-HEALTH") && id === "phone-vm-1") {
          healthCount += 1;
          return { code: 0, stdout: "AGENTHAUL-HEALTH fail emulator-stopped\n", stderr: "", timedOut: false };
        }
        return undefined;
      },
    });
    const flakyCfg: PhoneConfig = { machine: { provider: flaky.provider, from: "snap-1" } };
    await withUsageLedger(join(tempDir(), "usage.jsonl"), async () => {
      const r1 = await phoneVerify(flakyCfg, makeCtx(repoA), { reusePhone: true, steps: [{ action: "ui" }] });
      expect(r1.machineId).toBe("phone-vm-1");
      const r2 = await phoneVerify(flakyCfg, makeCtx(repoA), { reusePhone: true, steps: [{ action: "ui" }] });
      expect(healthCount).toBe(1);
      expect(r2.reused).toBeUndefined();
      expect(r2.machineId).toBe("phone-vm-2");
      expect(flaky.destroyed).toContain("phone-vm-1");
      await clearPooledPhones(flakyCfg, makeCtx(repoA));
      expect(flaky.destroyed).toContain("phone-vm-2");
    });

    // Post-run reset failure destroys the dirty phone instead of returning it to the pool.
    const dirty = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("pm clear")) {
          return { code: 1, stdout: "", stderr: "Failed to clear package host.exp.exponent\n", timedOut: false };
        }
        return undefined;
      },
    });
    const dirtyCfg: PhoneConfig = { machine: { provider: dirty.provider, from: "snap-1" } };
    await withUsageLedger(join(tempDir(), "usage.jsonl"), async () => {
      const r = await phoneVerify(dirtyCfg, makeCtx(repoA), { reusePhone: true, steps: [{ action: "ui" }] });
      expect(r.ok).toBe(true);
      expect(r.pooled).toBeUndefined();
      expect(dirty.destroyed).toEqual(["phone-vm-1"]);
      expect(listPooledPhones({ projectKey: projectIsolationKey(repoA) })).toEqual([]);
    });
  });

  test("CLI phone verify --reuse-phone and phone pool list/clear work end-to-end", async () => {
    const repo = gitRepo({ ".maestro/smoke.yaml": "appId: host.exp.exponent\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    const helpersUrl = pathToFileURL(join(process.cwd(), "test/helpers.ts")).href;
    const configPath = join(repo, "agenthaul.config.ts");
    const stateFile = join(repo, "provider-state.json");
    writeFileSync(
      configPath,
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fakePhoneProvider } from ${JSON.stringify(helpersUrl)};
const statePath = ${JSON.stringify(stateFile)};
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { created: [], destroyed: [] };
const fake = fakePhoneProvider({ maestroExitCode: 0 });
const origCreate = fake.provider.create.bind(fake.provider);
const origDestroy = fake.provider.destroy.bind(fake.provider);
const origLookup = fake.provider.lookup.bind(fake.provider);
fake.provider.create = async (input) => {
  const id = "phone-vm-" + (state.created.length + 1);
  state.created.push(id);
  writeFileSync(statePath, JSON.stringify(state));
  await origCreate(input);
  return id;
};
fake.provider.lookup = async ({ id }) => {
  if (id && state.created.includes(id) && !state.destroyed.includes(id)) return { id, state: "running" };
  return origLookup({ id });
};
fake.provider.destroy = async (id) => {
  state.destroyed.push(id);
  writeFileSync(statePath, JSON.stringify(state));
  await origDestroy(id);
};
export default {
  phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 } },
};
`,
    );

    await withUsageLedger(ledger, async () => {
      expect(await main(["--config", configPath, "phone", "verify", join(repo, ".maestro/smoke.yaml"), "--reuse-phone", "--reuse-scope", "pr-7"])).toBe(0);
      expect(await main(["--config", configPath, "phone", "verify", join(repo, ".maestro/smoke.yaml"), "--reuse-phone", "--reuse-scope", "pr-7"])).toBe(0);
      const stateAfterReuse = JSON.parse(readFileSync(stateFile, "utf8")) as { created: string[]; destroyed: string[] };
      expect(stateAfterReuse.created).toEqual(["phone-vm-1"]);
      expect(stateAfterReuse.destroyed).toEqual([]);

      // Clear pool via CLI
      expect(await main(["--config", configPath, "phone", "pool", "clear", "--scope", "pr-7"])).toBe(0);
      const stateAfterClear = JSON.parse(readFileSync(stateFile, "utf8")) as { created: string[]; destroyed: string[] };
      expect(stateAfterClear.destroyed).toEqual(["phone-vm-1"]);
    });
  });

  test("MCP agenthaul_phone_verify supports reusePhone, phoneId, session list pooled, and cleans up pooled VMs on shutdown", async () => {
    const repo = gitRepo({ ".maestro/smoke.yaml": "appId: host.exp.exponent\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    const fake = fakePhoneProvider({ maestroExitCode: 0, maestroShots: ["s.png"] });
    const config: AgenthaulConfig = {
      phone: {
        machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 30 },
        expoGo: { sdk: () => "58" },
      },
    };

    await withUsageLedger(ledger, async () => {
      const server = createMcpServer(config, makeCtx(repo), { handleSignals: false, maxPhones: 1 });
      const client = await connectMcp(server);
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await client.callTool({ name, arguments: args });
          const block = res.content[0];
          if (block?.type !== "text") throw new Error("Expected text block");
          return JSON.parse(block.text) as Record<string, unknown>;
        };

        // 1. First reusePhone verification boots VM-1 and keeps it pooled.
        const r1 = await call("agenthaul_phone_verify", { flow: ".maestro/smoke.yaml", reusePhone: true, includeImages: false });
        expect(r1).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-1" });

        // 2. Session list reports the pooled phone.
        const listed = await call("agenthaul_phone_session", { action: "list" });
        expect(listed.pooled).toMatchObject([{ id: "phone-vm-1", status: "idle", reuseCount: 1 }]);

        // 3. Second reusePhone verification reuses VM-1 even with maxPhones: 1!
        const r2 = await call("agenthaul_phone_verify", { flow: ".maestro/smoke.yaml", reusePhone: true, includeImages: false });
        expect(r2).toMatchObject({ ok: true, reused: true, pooled: true, machineId: "phone-vm-1" });
        expect(fake.created).toEqual(["phone-vm-1"]);

        // 4. Explicit phoneId verification also reuses VM-1 cleanly.
        const r3 = await call("agenthaul_phone_verify", { flow: ".maestro/smoke.yaml", phoneId: "phone-vm-1", includeImages: false });
        expect(r3).toMatchObject({ ok: true, reused: true, machineId: "phone-vm-1" });
        expect(fake.created).toEqual(["phone-vm-1"]);
      } finally {
        await client.close();
        await server.cleanup();
      }
      // Server shutdown destroys pooled VM-1!
      expect(fake.destroyed).toEqual(["phone-vm-1"]);
      expect(existsSync(repo)).toBe(true);
    });
  });

  test("validateConfig accepts phone.reuse and phone.image.validate/recovery options and rejects invalid values", () => {
    const fake = fakePhoneProvider();
    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            quickBootTimeoutSeconds: 20,
            reuse: { maxLifetimeMinutes: 30, idleTimeoutMinutes: 10, maxReuses: 5, clearPackages: ["com.example.app"] },
            image: {
              snapshot: "my-snap",
              label: () => "v1",
              validate: true,
              recovery: { quarantineThreshold: 2, maxAutoRebuilds: 2, rebuildCooldownMinutes: 15 },
            },
          },
        },
        "test.ts",
      ),
    ).not.toThrow();

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap" },
            reuse: { maxReuses: 0 },
          },
        },
        "test.ts",
      ),
    ).toThrow(/phone\.reuse\.maxReuses/);
  });

  test("phone-image.sh preserves explicitly empty QUICK_BOOT_SNAPSHOT when quickBoot is false", () => {
    const scriptText = readFileSync(join(process.cwd(), "assets/phone-image.sh"), "utf8");
    expect(scriptText).toContain('QUICK_BOOT_SNAPSHOT="${QUICK_BOOT_SNAPSHOT-ready}"');
    const emptyRes = spawnSync("bash", ["-c", 'QUICK_BOOT_SNAPSHOT=""; QUICK_BOOT_SNAPSHOT="${QUICK_BOOT_SNAPSHOT-ready}"; printf "%s" "$QUICK_BOOT_SNAPSHOT"']);
    expect(emptyRes.stdout.toString()).toBe("");
    const unsetRes = spawnSync("bash", ["-c", 'unset QUICK_BOOT_SNAPSHOT; QUICK_BOOT_SNAPSHOT="${QUICK_BOOT_SNAPSHOT-ready}"; printf "%s" "$QUICK_BOOT_SNAPSHOT"']);
    expect(unsetRes.stdout.toString()).toBe("ready");
  });

  test("waitScript recalculates remaining timeout before pm path android and skips when expired", () => {
    const dir = tempDir();
    const callsLog = join(dir, "adb-calls.log");
    const fakeAdb = join(dir, "fake-adb");
    writeFileSync(
      fakeAdb,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}
if [ "$2" = "getprop" ]; then
  sleep 2
  echo 1
  exit 0
fi
exit 0
`,
    );
    chmodSync(fakeAdb, 0o755);
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "pgrep"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(fakeBin, "pgrep"), 0o755);
    const script = waitScript(fakeAdb, 1, { maxLimit: 1 });
    expect(script).toContain("pm_t=$((end - SECONDS))");
    expect(script).toContain('if [ "$pm_t" -gt 0 ]');
    const r = bashAt(dir, `export PATH=${JSON.stringify(fakeBin)}:"$PATH"\n${script}`);
    expect(r.code).toBe(1);
    const calls = readFileSync(callsLog, "utf8");
    expect(calls).toContain("getprop sys.boot_completed");
    expect(calls).not.toContain("pm path android");
  });

  test("Expo Go verification supports SDK 33-53 2.x client versions alongside SDK 54+ major versions", async () => {
    // 1. Unit matching for SDK 58 vs SDK 53.
    const status58 = parseExpoGoStatus("===AGENTHAUL-PM-PATH===\npackage:/data/app/base.apk\n===AGENTHAUL-DUMPSYS===\nversionName=58.0.0\n");
    const status53 = parseExpoGoStatus("===AGENTHAUL-PM-PATH===\npackage:/data/app/base.apk\n===AGENTHAUL-DUMPSYS===\nversionName=2.33.22\n");
    expect(matchesExpoGoVersion(status58, "58")).toBe(true);
    expect(matchesExpoGoVersion(status58, "57")).toBe(false);
    expect(matchesExpoGoVersion(status53, "53", "2.33.22")).toBe(true);
    expect(matchesExpoGoVersion(status53, "53", "2.32.18")).toBe(false);
    expect(matchesExpoGoVersion(status53, "53")).toBe(false);

    // 2. Offline cache verification & install script works for SDK 53 (`2.33.22`).
    const home = tempDir();
    const cacheDir = join(home, ".cache", "agenthaul", "expo-go");
    mkdirSync(cacheDir, { recursive: true });
    const apkPath = join(cacheDir, "sdk-53.apk");
    const { sha256, size } = makeValidApkZip(apkPath);
    writeFileSync(
      join(cacheDir, "sdk-53.json"),
      JSON.stringify({ sdk: "53", sdkFull: "53.0.0", versionName: "2.33.22", androidClientVersion: "2.33.22", sha256, size }),
    );
    const fakeAdb = join(home, "fake-adb");
    writeFileSync(
      fakeAdb,
      `#!/usr/bin/env bash
if [ "$1" = "install" ]; then exit 0; fi
if [ "$1" = "shell" ] && [ "$2" = "pm" ] && [ "$3" = "path" ]; then echo "package:/data/app/host.exp.exponent/base.apk"; exit 0; fi
if [ "$1" = "shell" ] && [ "$2" = "dumpsys" ]; then echo "versionName=2.33.22"; exit 0; fi
exit 0
`,
    );
    chmodSync(fakeAdb, 0o755);
    const installScript = expoGoInstallScript(fakeAdb, "tester", "53", { offlineOnly: true }).replace(
      /\$\(getent passwd [^)]+\)/g,
      home,
    );
    const run = bashAt(home, installScript);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("AGENTHAUL-EXPO-INSTALL offline-cache");

    // 3. Phone.ensureExpoGo + Phone.healthCheck accept SDK 53 with matching cached androidClientVersion.
    const fake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-CACHE") && !script.includes("AGENTHAUL-EXPO-INSTALL")) {
          return { code: 0, stdout: `AGENTHAUL-CACHE valid ${sha256} ${size} 2.33.22\n`, stderr: "", timedOut: false };
        }
        if (script.includes("dumpsys") && script.includes("host.exp.exponent")) {
          return {
            code: 0,
            stdout: "===AGENTHAUL-PM-PATH===\npackage:/data/app/host.exp.exponent/base.apk\n===AGENTHAUL-DUMPSYS===\nversionName=2.33.22\n",
            stderr: "",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    const cfg: PhoneConfig = { machine: { provider: fake.provider, from: "snap-53" }, expoGo: { sdk: () => "53" } };
    const machine = new Machine(fake.provider, "phone-vm-53", true);
    const phone = new Phone(machine, cfg, makeCtx(home));
    await phone.ensureExpoGo();
    expect(fake.scripts.some((s) => s.includes("AGENTHAUL-EXPO-INSTALL"))).toBe(false);
    expect(await phone.healthCheck()).toEqual({ ok: true });
  });

  test("resetState fails closed on package inspection errors, browser clear failure, clipboard transport error, or logcat clear failure", async () => {
    const runResetWithFakeAdb = async (adbBody: string) => {
      const dir = tempDir();
      const fakeAdb = join(dir, "fake-adb");
      writeFileSync(fakeAdb, `#!/usr/bin/env bash\n${adbBody}\n`);
      chmodSync(fakeAdb, 0o755);
      const fake = fakePhoneProvider({
        onExec: (_id, script) => {
          if (script.includes("pm list packages")) {
            const rewritten = script.replaceAll("/home/ubuntu/Android/Sdk/platform-tools/adb", fakeAdb);
            const r = bashAt(dir, rewritten);
            return { code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false };
          }
          return undefined;
        },
      });
      const cfg: PhoneConfig = { machine: { provider: fake.provider, from: "snap-1" } };
      const phone = new Phone(new Machine(fake.provider, "vm-reset", true), cfg, makeCtx(dir));
      return phone.resetState();
    };

    // 1. Package inspection error (missing package:android sentinel) -> MUST fail!
    await expect(
      runResetWithFakeAdb(`if [ "$2" = "pm" ] && [ "$3" = "list" ]; then echo "error: device offline" >&2; exit 1; fi; exit 0`),
    ).rejects.toThrow(/Failed to inspect installed packages/);

    // 2. Installed browser clear failure -> MUST fail!
    await expect(
      runResetWithFakeAdb(`
if [ "$2" = "pm" ] && [ "$3" = "list" ]; then printf 'package:android\\npackage:host.exp.exponent\\npackage:com.android.chrome\\n'; exit 0; fi
if [ "$2" = "pm" ] && [ "$3" = "clear" ] && [ "$4" = "com.android.chrome" ]; then exit 1; fi
exit 0`),
    ).rejects.toThrow(/Failed to clear package com\.android\.chrome/);

    // 3. Clipboard transport error -> MUST fail!
    await expect(
      runResetWithFakeAdb(`
if [ "$2" = "pm" ] && [ "$3" = "list" ]; then printf 'package:android\\npackage:host.exp.exponent\\n'; exit 0; fi
if [ "$2" = "cmd" ] && [ "$3" = "clipboard" ]; then echo "error: device not found" >&2; exit 1; fi
exit 0`),
    ).rejects.toThrow(/Failed to clear clipboard/);

    // 4. logcat -c failure -> MUST fail!
    await expect(
      runResetWithFakeAdb(`
if [ "$2" = "pm" ] && [ "$3" = "list" ]; then printf 'package:android\\npackage:host.exp.exponent\\n'; exit 0; fi
if [ "$1" = "logcat" ]; then exit 1; fi
exit 0`),
    ).rejects.toThrow(/Failed to clear logcat/);

    // 5. Healthy device (with unsupported clipboard subcommand tolerated and absent browsers skipped) -> succeeds!
    await expect(
      runResetWithFakeAdb(`
if [ "$2" = "pm" ] && [ "$3" = "list" ]; then printf 'package:android\\npackage:host.exp.exponent\\n'; exit 0; fi
if [ "$2" = "cmd" ] && [ "$3" = "clipboard" ]; then echo "Unknown command: set" >&2; exit 1; fi
exit 0`),
    ).resolves.toBeUndefined();
  });

  test("ensureImage disposes late-resolving staged snapshots on abort and preserves newly promoted live snapshot on cancel", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");

    // 1. Late-resolving stage after abort must delete the staged snapshot.
    const ac1 = new AbortController();
    let resolveStage!: (snap: { id: string; label: string }) => void;
    const removed1: string[] = [];
    const base1 = makeMockImageProvider({ initial: { id: "sh-old", label: "v1" } });
    const stageProvider: PhoneConfig["machine"]["provider"] = {
      ...base1.provider,
      images: {
        ...base1.provider.images!,
        stage: async () =>
          new Promise((resolve) => {
            resolveStage = resolve;
            queueMicrotask(() => ac1.abort("cancelled during stage"));
          }),
        remove: async (id) => {
          removed1.push(id);
        },
      },
    };
    const p1 = withUsageLedger(ledger, () =>
      ensureImage(
        { machine: { provider: stageProvider }, image: { snapshot: `abort-stage-${Date.now()}`, label: () => "v2" } },
        makeCtx(root),
        { signal: ac1.signal },
      ),
    );
    await expect(p1).rejects.toThrow();
    resolveStage({ id: "staged-late-1", label: "v2" });
    await new Promise((r) => setTimeout(r, 20));
    expect(removed1).toEqual(["staged-late-1"]);

    // 2. Abort while promote is in flight and succeeds -> reconciles live binding and does NOT delete staged snapshot!
    const ac2 = new AbortController();
    const removed2: string[] = [];
    let currentSnap: { id: string; label: string } | undefined = { id: "sh-old-2", label: "v1" };
    const base2 = makeMockImageProvider({ initial: currentSnap });
    const promoteProvider: PhoneConfig["machine"]["provider"] = {
      ...base2.provider,
      images: {
        ...base2.provider.images!,
        get: async () => currentSnap,
        promote: async (stagedId, _name, label) => {
          ac2.abort("cancelled mid-promote");
          await new Promise((r) => setTimeout(r, 10));
          currentSnap = { id: stagedId, label };
        },
        remove: async (id) => {
          removed2.push(id);
        },
      },
    };
    await expect(
      withUsageLedger(ledger, () =>
        ensureImage(
          { machine: { provider: promoteProvider }, image: { snapshot: `abort-promote-${Date.now()}`, label: () => "v2" } },
          makeCtx(root),
          { signal: ac2.signal },
        ),
      ),
    ).rejects.toThrow();
    expect(currentSnap?.id).toBe("staged-1");
    expect(removed2).not.toContain("staged-1");
    expect(removed2).toContain("sh-old-2");
  });

  test("phoneUp isolates snapshot health when machine.from overrides image.snapshot and skips unguarded auto-recovery on unwritable store", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const snapName = `img-override-${Date.now()}`;

    // 1. Explicit machine.from !== image.snapshot must NOT quarantine image.snapshot on Quick Boot failure.
    const mock = makeMockImageProvider({
      initial: { id: "sh-img-1", label: "v1" },
      onExec: (_id, script) => {
        if (script.includes("sys.boot_completed") && script.includes("qb_snap=ready")) {
          return { code: 1, stdout: "agenthaul-boot start 1.00\nagenthaul-boot end 21.00\n", stderr: "timeout", timedOut: false };
        }
        return undefined;
      },
    });
    await withUsageLedger(ledger, async () => {
      const p = await phoneUp(
        {
          machine: { provider: mock.provider, from: "custom-override-snap" },
          image: { snapshot: snapName, label: () => "v1", recovery: { quarantineThreshold: 1 } },
        },
        makeCtx(root),
      );
      await p.machine.destroy();
      expect(mock.createInputs[0]?.from).toBe("custom-override-snap");
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-img-1" })).toBe(false);

      // 2. When using config.image without override, phoneUp boots directly from resolved immutable snapshot ID.
      const p2 = await phoneUp(
        {
          machine: { provider: mock.provider },
          image: { snapshot: snapName, label: () => "v1", recovery: { quarantineThreshold: 1 } },
        },
        makeCtx(root),
      );
      await p2.machine.destroy();
      expect(mock.createInputs[1]?.from).toBe("sh-img-1");
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-img-1" })).toBe(true);
    });

    // 3. Unwritable recovery guard returns persisted: false and prevents unguarded rebuild storms.
    const blockedDir = join(tempDir(), "blocked-file");
    writeFileSync(blockedDir, "not-a-directory");
    const badLedger = join(blockedDir, "usage.db");
    const attempt = recordRecoveryAttempt(
      { provider: "freestyle", snapshot: "snap", snapshotId: "sh-1" },
      { ledgerPath: badLedger },
    );
    expect(attempt.persisted).toBe(false);
  });

  test("pool criteria precedence, acquisition-based expiry, explicit compatibility/ownership, failed retirement retry, and ledger requirement", async () => {
    const repoA = gitRepo({ "README.md": "a\n" });
    const repoB = gitRepo({ "README.md": "b\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    const fake = fakePhoneProvider();

    // 1. poolCriteria uses machine.from over image.snapshot (matching phoneUp).
    const critFrom = poolCriteria(
      {
        machine: { provider: fake.provider, from: "override-snap" },
        image: { snapshot: "config-image-snap", label: () => "v1" },
      },
      makeCtx(repoA),
    );
    expect(critFrom.snapshotSlug).toBe("override-snap");

    await withUsageLedger(ledger, async () => {
      const baseCfg: PhoneConfig = {
        machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 10 },
        expoGo: { sdk: () => "58" },
      };
      const critScope1 = poolCriteria(baseCfg, makeCtx(repoA), "pr-1");
      const critScope2 = poolCriteria(baseCfg, makeCtx(repoA), "pr-2");

      // 2. registerPooledPhone bases expiry on VM acquisition time (createdAt), not startup completion.
      const acquiredAt = Date.parse("2026-12-22T12:00:00Z");
      const finishedBootAt = acquiredAt + 4 * 60_000;
      const reg = registerPooledPhone(
        "vm-age-1",
        critScope1,
        { lifetimeMinutes: 10, idleTimeoutMs: 15 * 60_000, maxReuses: 5 },
        { createdAt: acquiredAt, now: () => finishedBootAt },
      );
      expect(reg.entry.createdAt).toBe("2026-12-22T12:00:00.000Z");
      expect(reg.entry.expiresAt).toBe("2026-12-22T12:10:00.000Z");
      releasePooledPhone("vm-age-1", reg.leaseId, { now: () => finishedBootAt });

      // 3. Explicit claim rejects scope/AVD/snapshot mismatch and expiry!
      expect(() => claimExplicitPhone("vm-age-1", critScope2, { now: () => finishedBootAt })).toThrow(/reuse scope/);
      expect(() => claimExplicitPhone("vm-age-1", critScope1, { now: () => acquiredAt + 6 * 60_000 })).toThrow(/expired/);
      // Expired managed entry is marked retiring (excluded from reuse, discoverable for cleanup).
      expect(listPooledPhones({ projectKey: critScope1.projectKey })).toMatchObject([{ machineId: "vm-age-1", status: "retiring" }]);

      // 4. Explicit phoneId rejects foreign, unlabeled, and non-pooled same-project VMs (never hijacks disposable/interactive VMs).
      const foreignId = await fake.provider.create({
        from: "snap-1",
        labels: { [PROJECT_LABEL]: projectIsolationKey(repoB) },
      });
      await expect(
        phoneVerify(baseCfg, makeCtx(repoA), { phoneId: foreignId, steps: [{ action: "ui" }] }),
      ).rejects.toThrow(/not in this project's reuse pool/);

      const unlabeledId = await fake.provider.create({ from: "snap-1", labels: {} });
      await expect(
        phoneVerify(baseCfg, makeCtx(repoA), { phoneId: unlabeledId, steps: [{ action: "ui" }] }),
      ).rejects.toThrow(/not in this project's reuse pool/);

      const disposableSameProjectId = await fake.provider.create({
        from: "snap-1",
        labels: { [PROJECT_LABEL]: projectIsolationKey(repoA) },
      });
      await expect(
        phoneVerify(baseCfg, makeCtx(repoA), { phoneId: disposableSameProjectId, steps: [{ action: "ui" }] }),
      ).rejects.toThrow(/not in this project's reuse pool/);

      // 5. Explicit managed pooled phone that fails health check is DESTROYED (not left running).
      let failHealth = false;
      const explicitFake = fakePhoneProvider({
        onExec: (_id, script) => {
          if (failHealth && script.includes("AGENTHAUL-HEALTH")) {
            return { code: 0, stdout: "AGENTHAUL-HEALTH fail emulator-stopped\n", stderr: "", timedOut: false };
          }
          return undefined;
        },
      });
      const explicitCfg: PhoneConfig = { machine: { provider: explicitFake.provider, from: "snap-1", lifetimeMinutes: 30 } };
      const rBoot = await phoneVerify(explicitCfg, makeCtx(repoA), { reusePhone: true, steps: [{ action: "ui" }] });
      expect(rBoot.machineId).toBe("phone-vm-1");
      failHealth = true;
      await expect(
        phoneVerify(explicitCfg, makeCtx(repoA), { phoneId: "phone-vm-1", steps: [{ action: "ui" }] }),
      ).rejects.toThrow(/unhealthy/);
      expect(explicitFake.destroyed).toEqual(["phone-vm-1"]);

      // 6. Failed retirement in clearPooledPhones releases its exclusive claim while staying `retiring`,
      //    prevents concurrent double-destroy, and succeeds on retry!
      let failDestroy = true;
      let holdDestroy = false;
      let releaseDestroy!: () => void;
      let destroyAttempts = 0;
      const retryFake = fakePhoneProvider();
      const baseDestroy = retryFake.provider.destroy.bind(retryFake.provider);
      retryFake.provider.destroy = async (id) => {
        destroyAttempts += 1;
        if (holdDestroy) {
          await new Promise<void>((resolve) => {
            releaseDestroy = resolve;
          });
        }
        if (failDestroy) throw new Error("transient provider outage");
        return baseDestroy(id);
      };
      const retryCfg: PhoneConfig = { machine: { provider: retryFake.provider, from: "snap-1", lifetimeMinutes: 30 } };
      await phoneVerify(retryCfg, makeCtx(repoA), { reusePhone: true, steps: [{ action: "ui" }] });

      const firstClear = await clearPooledPhones(retryCfg, makeCtx(repoA));
      expect(firstClear.errors).toHaveLength(1);
      expect(listPooledPhones({ projectKey: projectIsolationKey(repoA), provider: retryFake.provider.name })).toMatchObject([
        { machineId: "phone-vm-1", status: "retiring" },
      ]);
      // Retiring entry is excluded from reuse claims; failing destroyRetiredPhones releases its claim for retry.
      const retiringClaim = claimPooledPhone(poolCriteria(retryCfg, makeCtx(repoA)));
      expect(retiringClaim.claimed).toBeUndefined();
      expect(retiringClaim.retired).toHaveLength(1);
      // While retiringClaim holds exclusive destruction ownership, a concurrent clear skips it instead of double-destroying!
      const concurrentClear = await clearPooledPhones(retryCfg, makeCtx(repoA));
      expect(concurrentClear.destroyed).toEqual([]);
      expect(concurrentClear.skippedBusy).toEqual(["phone-vm-1"]);
      await destroyRetiredPhones(retryCfg, retiringClaim.retired);

      // Now allow destruction to succeed and verify two concurrent clears only destroy once!
      failDestroy = false;
      holdDestroy = true;
      destroyAttempts = 0;
      const clear1 = clearPooledPhones(retryCfg, makeCtx(repoA));
      const clear2 = clearPooledPhones(retryCfg, makeCtx(repoA));
      await new Promise((r) => setTimeout(r, 20));
      releaseDestroy();
      const [res1, res2] = await Promise.all([clear1, clear2]);
      expect(destroyAttempts).toBe(1);
      expect([...res1.destroyed, ...res2.destroyed]).toEqual(["phone-vm-1"]);
      expect(listPooledPhones({ projectKey: projectIsolationKey(repoA), provider: retryFake.provider.name })).toEqual([]);
    });

    // 7. Opt-in phone reuse rejects clearly when usage ledger is disabled.
    const prevLedger = process.env.AGENTHAUL_USAGE_LEDGER;
    process.env.AGENTHAUL_USAGE_LEDGER = "off";
    try {
      await expect(
        withUsageLedger(undefined, () =>
          phoneVerify({ machine: { provider: fake.provider, from: "snap-1" } }, makeCtx(repoA), {
            reusePhone: true,
            steps: [{ action: "ui" }],
          }),
        ),
      ).rejects.toThrow(/persistent local ledger/);
    } finally {
      if (prevLedger === undefined) delete process.env.AGENTHAUL_USAGE_LEDGER;
      else process.env.AGENTHAUL_USAGE_LEDGER = prevLedger;
    }
  });

  test("MCP server enforces maxPhones across pooled phones, reserves slots on candidate fallback, releases on abort, and respects active leases on cleanup", async () => {
    const repo = gitRepo({ ".maestro/smoke.yaml": "appId: host.exp.exponent\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    let unhealthyId: string | undefined;
    const fake = fakePhoneProvider({
      maestroExitCode: 0,
      onExec: (id, script) => {
        if (id === unhealthyId && script.includes("AGENTHAUL-HEALTH")) {
          return { code: 0, stdout: "AGENTHAUL-HEALTH fail emulator-stopped\n", stderr: "", timedOut: false };
        }
        return undefined;
      },
    });
    const config: AgenthaulConfig = {
      phone: {
        machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 30 },
        expoGo: { sdk: () => "58" },
      },
    };

    await withUsageLedger(ledger, async () => {
      const server = createMcpServer(config, makeCtx(repo), { handleSignals: false, maxPhones: 1 });
      const client = await connectMcp(server);
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await client.callTool({ name, arguments: args });
          const block = res.content[0];
          if (block?.type !== "text") throw new Error("Expected text block");
          return { isError: Boolean(res.isError), data: JSON.parse(block.text) as Record<string, unknown> };
        };

        // 1. keepPhone: true retains VM-1 in #pooledMachines.
        const r1 = await call("agenthaul_phone_verify", { flow: ".maestro/smoke.yaml", keepPhone: true, includeImages: false });
        expect(r1.isError).toBe(false);
        expect(r1.data).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-1" });

        // 2. Sequential keepPhone: true (requesting a brand-new VM) MUST hit maxPhones: 1!
        const rLimit = await call("agenthaul_phone_verify", { flow: ".maestro/smoke.yaml", keepPhone: true, includeImages: false });
        expect(rLimit.isError).toBe(true);
        expect(String(rLimit.data.error)).toContain("Phone limit reached");

        // 3. Unhealthy candidate reuse retires VM-1, frees its slot, and boots replacement VM-2 WITH slot reservation!
        unhealthyId = "phone-vm-1";
        const rFallback = await call("agenthaul_phone_verify", { flow: ".maestro/smoke.yaml", reusePhone: true, includeImages: false });
        expect(rFallback.isError).toBe(false);
        expect(rFallback.data).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-2" });
        expect(fake.destroyed).toContain("phone-vm-1");

        // 4. Replacement VM-2 is counted against maxPhones: 1 so a new phone_session up is blocked!
        const rUpBlocked = await call("agenthaul_phone_session", { action: "up" });
        expect(rUpBlocked.isError).toBe(true);
        expect(String(rUpBlocked.data.error)).toContain("Phone limit reached");

        // 5. Simulate another process holding an active lease on VM-2 during server.cleanup() -> VM-2 must NOT be destroyed!
        const criteria = poolCriteria(config.phone!, makeCtx(repo));
        const activeLease = claimExplicitPhone("phone-vm-2", criteria);
        await client.close();
        await server.cleanup();
        expect(fake.destroyed).not.toContain("phone-vm-2");

        // Release external lease and clear pool cleanly.
        releasePooledPhone("phone-vm-2", activeLease.leaseId);
        const cleared = await clearPooledPhones(config.phone!, makeCtx(repo));
        expect(cleared.destroyed).toEqual(["phone-vm-2"]);
      } finally {
        await client.close().catch(() => {});
        await server.cleanup().catch(() => {});
      }
    });
  });

  test("MCP releases tracking and capacity when a reused verification is cancelled mid-actions", async () => {
    const repo = gitRepo({ ".maestro/smoke.yaml": "appId: host.exp.exponent\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    let holdUi = false;
    let releaseUi!: () => void;
    const fake = fakePhoneProvider({ maestroExitCode: 0 });
    const baseExec = fake.provider.exec.bind(fake.provider);
    fake.provider.exec = async (id, script, opts) => {
      if (holdUi && script.includes("uiautomator") && script.includes("dump")) {
        await new Promise<void>((resolve) => {
          releaseUi = resolve;
        });
      }
      return baseExec(id, script, opts);
    };
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 30 } },
    };

    await withUsageLedger(ledger, async () => {
      const server = createMcpServer(config, makeCtx(repo), { handleSignals: false, maxPhones: 1 });
      const client = await connectMcp(server);
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await client.callTool({ name, arguments: args });
          const block = res.content[0];
          if (block?.type !== "text") throw new Error("Expected text block");
          return { isError: Boolean(res.isError), data: JSON.parse(block.text) as Record<string, unknown> };
        };

        // 1. Boot and pool phone-vm-1.
        const r1 = await call("agenthaul_phone_verify", { steps: [{ action: "ui" }], reusePhone: true });
        expect(r1.data).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-1" });

        // 2. Start an async explicit phoneId verification that blocks in `ui`, then cancel it.
        holdUi = true;
        const started = await call("agenthaul_phone_verify", {
          phoneId: "phone-vm-1",
          steps: [{ action: "ui" }],
          async: true,
        });
        const jobId = String(started.data.jobId);
        await new Promise((r) => setTimeout(r, 30));
        await call("agenthaul_job", { action: "cancel", id: jobId });
        releaseUi?.();
        await call("agenthaul_job", { action: "wait", id: jobId, waitSeconds: 5 });
        expect(fake.destroyed).toContain("phone-vm-1");

        // 3. Tracking/capacity was released on abort, so a fresh phone_session up succeeds with maxPhones: 1!
        holdUi = false;
        const up = await call("agenthaul_phone_session", { action: "up" });
        expect(up.isError).toBe(false);
        expect(up.data).toMatchObject({ ok: true, id: "phone-vm-2" });
      } finally {
        await client.close().catch(() => {});
        await server.cleanup().catch(() => {});
      }
    });
  });

  test("MCP reconciles externally cleared pooled phones, retires expired last-slot phones, and does not destroy externally kept phones on shutdown", async () => {
    const repo = gitRepo({ ".maestro/smoke.yaml": "appId: host.exp.exponent\n" });
    const ledger = join(tempDir(), "usage.jsonl");
    const fake = fakePhoneProvider({ maestroExitCode: 0 });
    const config: AgenthaulConfig = {
      phone: { machine: { provider: fake.provider, from: "snap-1", lifetimeMinutes: 30 } },
    };

    await withUsageLedger(ledger, async () => {
      const server = createMcpServer(config, makeCtx(repo), { handleSignals: false, maxPhones: 1 });
      const client = await connectMcp(server);
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await client.callTool({ name, arguments: args });
          const block = res.content[0];
          if (block?.type !== "text") throw new Error("Expected text block");
          return { isError: Boolean(res.isError), data: JSON.parse(block.text) as Record<string, unknown> };
        };

        // 1. Boot and pool phone-vm-1 (uses slot 1/1).
        const r1 = await call("agenthaul_phone_verify", { steps: [{ action: "ui" }], reusePhone: true });
        expect(r1.data).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-1" });

        // 2. External process runs `phone pool clear` -> deletes phone-vm-1 and records confirmed deletion.
        //    Even after >24h and subsequent deletions of other phones, phone-vm-1's tombstone persists.
        const t0 = Date.now();
        const cleared = await clearPooledPhones(config.phone!, makeCtx(repo), { now: () => t0 });
        expect(cleared.destroyed).toEqual(["phone-vm-1"]);
        removePooledPhone("phone-vm-other", { now: () => t0 + 48 * 60 * 60_000 });

        // 3. Next reusePhone call reconciles confirmed external deletion and frees slot 1/1 for phone-vm-2!
        const r2 = await call("agenthaul_phone_verify", { steps: [{ action: "ui" }], reusePhone: true });
        expect(r2.isError).toBe(false);
        expect(r2.data).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-2" });

        // 4. Mark phone-vm-2 as retiring/expired while still occupying slot 1/1 -> reusePhone retires it first, freeing slot for phone-vm-3!
        const crit = poolCriteria(config.phone!, makeCtx(repo));
        const lease2 = claimExplicitPhone("phone-vm-2", crit);
        const rel2 = releasePooledPhone("phone-vm-2", lease2.leaseId, { retire: true });
        if (rel2.retiringOwnerId) releaseRetirementClaim("phone-vm-2", rel2.retiringOwnerId);
        const r3 = await call("agenthaul_phone_verify", { steps: [{ action: "ui" }], reusePhone: true });
        expect(r3.isError).toBe(false);
        expect(r3.data).toMatchObject({ ok: true, pooled: true, machineId: "phone-vm-3" });
        expect(fake.destroyed).toContain("phone-vm-2");

        // 5. Another process removes phone-vm-3 from the pool without deleting the VM (e.g. keepOnFailure).
        //    Worker shutdown MUST NOT destroy phone-vm-3!
        removePooledPhone("phone-vm-3", { deleted: false });
        await client.close();
        await server.cleanup();
        expect(fake.destroyed).not.toContain("phone-vm-3");
      } finally {
        await client.close().catch(() => {});
        await server.cleanup().catch(() => {});
      }
    });
  });

  test("staged promotion preserves newly promoted snapshot when post-promotion lookup fails, and phoneUp retries if snapshot ID moved concurrently", async () => {
    const repo = gitRepo({ "package.json": JSON.stringify({ dependencies: { expo: "~58.0.0" } }) });
    const fake = fakePhoneProvider();
    let liveSnap = { id: "snap-old", label: "old-label" };
    let getShouldFail = false;
    const removed: string[] = [];

    const store: ImageStore = {
      async get(slug) {
        if (getShouldFail) throw new Error("transient lookup outage");
        return slug === "agenthaul-android" ? liveSnap : undefined;
      },
      async save() {},
      async stage(_machineId, label) {
        return { id: "snap-staged-new", label };
      },
      async promote(snapshotId, _slug, label) {
        liveSnap = { id: snapshotId, label };
        getShouldFail = true;
      },
      async remove(id) {
        removed.push(id);
      },
    };
    Object.assign(fake.provider, { images: store });

    // 1. Abort during promotion + failing store.get must NOT delete `snap-staged-new`!
    const ac = new AbortController();
    const basePromote = store.promote!;
    store.promote = async (snapshotId, slug, label, prev) => {
      ac.abort("cancelled during promote");
      return basePromote(snapshotId, slug, label, prev);
    };
    await expect(
      ensureImage(
        { machine: { provider: fake.provider, from: "ubuntu" }, image: { snapshot: "agenthaul-android", label: () => "expected" } },
        makeCtx(repo),
        { signal: ac.signal },
      ),
    ).rejects.toThrow(/cancelled during promote/);
    expect(removed).not.toContain("snap-staged-new");

    // 2. phoneUp retries VM create once when a concurrent refresh moved & deleted the initially resolved snapshot ID.
    getShouldFail = false;
    liveSnap = { id: "snap-v1", label: "expected" };
    const { ProviderError } = await import("../src/core/provider.js");
    const baseCreate = fake.provider.create.bind(fake.provider);
    let createCalls = 0;
    const seenFrom: Array<string | undefined> = [];
    fake.provider.create = async (spec) => {
      createCalls += 1;
      seenFrom.push(spec.from);
      if (createCalls === 1 && spec.from === "snap-v1") {
        liveSnap = { id: "snap-v2", label: "expected" };
        throw new ProviderError("Snapshot snap-v1 not found", "not_found", fake.provider.name);
      }
      return baseCreate(spec);
    };
    const phone = await phoneUp(
      {
        machine: { provider: fake.provider, from: "agenthaul-android", lifetimeMinutes: 30 },
        image: { snapshot: "agenthaul-android", label: () => "expected" },
      },
      makeCtx(repo),
    );
    expect(seenFrom).toEqual(["snap-v1", "snap-v2"]);
    await phone.machine.destroy();
  });
});
