import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { main } from "../src/cli.js";
import { makeCtx, validateConfig, type AgenthaulConfig, type PhoneConfig } from "../src/config.js";
import type { ImageStore } from "../src/core/provider.js";
import { withUsageLedger } from "../src/core/usage.js";
import { createMcpServer } from "../src/mcp/server.js";
import { bootOutcome, waitScript } from "../src/presets/phone/boot.js";
import { expoGoVerifyCacheScript, normalizeExpoSdk, parseExpoGoStatus } from "../src/presets/phone/expo.js";
import { ensureImage, resolveImageExpoSdk } from "../src/presets/phone/image.js";
import { phoneUp } from "../src/presets/phone/index.js";
import {
  claimExplicitPhone,
  clearPooledPhones,
  listPooledPhones,
  poolCriteria,
  projectIsolationKey,
  registerPooledPhone,
  releasePooledPhone,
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

describe("Staged snapshot validation, promotion, and quarantine auto-recovery", () => {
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
});
