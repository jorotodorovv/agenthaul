import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeCtx, type PhoneConfig } from "../src/config.js";
import { Machine } from "../src/core/machine.js";
import type { ImageStore, Provider } from "../src/core/provider.js";
import { quote } from "../src/core/shell.js";
import { withUsageLedger } from "../src/core/usage.js";
import {
  DEFAULT_QUICK_BOOT_MIN_THROUGHPUT_MBPS,
  DEFAULT_QUICK_BOOT_TIMEOUT_SECONDS,
  evaluateStorageWarmth,
  parseStorageProbeOutput,
  storageWarmthProbeScript,
} from "../src/phone/android/storage.js";
import { ensureImage, getSnapshotHealth, isSnapshotQuarantined, Phone, phoneUp, phoneVerify } from "../src/phone/index.js";
import { bashAt, fakePhoneProvider, tempDir } from "./helpers.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function readTimings(dir: string) {
  return readFileSync(join(dir, "phone-timings.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { stage: string; status: string; reason?: string; durationMs?: number });
}

function makeMockImageProvider(options: {
  initial?: { id: string; label: string };
  onExec?: (id: string, script: string) => import("../src/core/provider.js").ExecResult | undefined;
}) {
  const fake = fakePhoneProvider({
    ...(options.onExec ? { onExec: options.onExec } : {}),
  });
  let current = options.initial ? { ...options.initial } : undefined;
  let stagedSeq = 0;
  const staged: string[] = [];

  const images: ImageStore = {
    async get() {
      return current ? { ...current } : undefined;
    },
    async save(_machineId, _name, label) {
      current = { id: `saved-${++stagedSeq}`, label };
    },
    async stage(_machineId, label) {
      const id = `staged-${++stagedSeq}`;
      staged.push(id);
      return { id, label };
    },
    async promote(snapshotId, _name, label) {
      current = { id: snapshotId, label };
    },
    async remove() {},
  };

  const provider: Provider = {
    ...fake.provider,
    images,
  };

  return { fake, provider, staged };
}

describe("Adaptive Quick Boot storage-warmth gating and ram.bin optimization", () => {
  test("parseStorageProbeOutput and evaluateStorageWarmth classify warm, cold, borderline, timeout, and disabled cases", () => {
    expect(DEFAULT_QUICK_BOOT_TIMEOUT_SECONDS).toBe(60);
    expect(DEFAULT_QUICK_BOOT_MIN_THROUGHPUT_MBPS).toBe(64);

    // 1. Warm storage: 16 MiB in 40 ms -> 400 MB/s on 3 GiB ram.bin -> est ~7.7s (warm)
    const warmProbe = parseStorageProbeOutput(
      `AGENTHAUL-SNAPSHOT-EXISTS\nAGENTHAUL-STORAGE-PROBE status=ok size=${3 * GIB} alloc=${3 * GIB} read=${16 * MIB} ms=40\n`,
    );
    expect(warmProbe).toEqual({
      status: "ok",
      sizeBytes: 3 * GIB,
      allocatedBytes: 3 * GIB,
      readBytes: 16 * MIB,
      elapsedMs: 40,
    });
    const warmDecision = evaluateStorageWarmth(warmProbe, {
      minThroughputMBps: 64,
      quickBootTimeoutSeconds: 60,
    });
    expect(warmDecision.cold).toBe(false);
    expect(warmDecision.throughputMBps).toBeCloseTo(400, 0);
    expect(warmDecision.projectedReadSeconds).toBeCloseTo(7.68, 1);

    // 2. Cold storage: 16 MiB in 650 ms -> ~24.6 MB/s on 3 GiB ram.bin -> cold
    const coldProbe = parseStorageProbeOutput(
      `AGENTHAUL-STORAGE-PROBE status=ok size=${3 * GIB} alloc=${3 * GIB} read=${16 * MIB} ms=650\n`,
    );
    const coldDecision = evaluateStorageWarmth(coldProbe, {
      minThroughputMBps: 64,
      quickBootTimeoutSeconds: 60,
    });
    expect(coldDecision.cold).toBe(true);
    expect(coldDecision.reason).toContain("MB/s < 64 MB/s");

    // 3. Above floor (70 MB/s) but projected read exceeds 75% of 45s timeout for dense 3 GiB ram.bin -> cold;
    //    same 70 MB/s on a lean 1.2 GiB allocated ram.bin (after drop_caches) -> est 17.6s <= 33.75s -> warm!
    const borderlineDense = parseStorageProbeOutput(
      `AGENTHAUL-STORAGE-PROBE status=ok size=${3 * GIB} alloc=${3 * GIB} read=${16 * MIB} ms=228.57\n`,
    );
    expect(
      evaluateStorageWarmth(borderlineDense, { minThroughputMBps: 64, quickBootTimeoutSeconds: 45 }),
    ).toMatchObject({ cold: true });

    const borderlineLean = parseStorageProbeOutput(
      `AGENTHAUL-STORAGE-PROBE status=ok size=${2 * GIB} alloc=${Math.round(1.2 * GIB)} read=${16 * MIB} ms=228.57\n`,
    );
    expect(
      evaluateStorageWarmth(borderlineLean, { minThroughputMBps: 64, quickBootTimeoutSeconds: 45 }),
    ).toMatchObject({ cold: false });

    // 4. Probe timeout -> cold
    const timeoutProbe = parseStorageProbeOutput(
      `AGENTHAUL-STORAGE-PROBE status=timeout size=${3 * GIB} alloc=0 read=0 ms=3000\n`,
    );
    expect(
      evaluateStorageWarmth(timeoutProbe, { minThroughputMBps: 64, quickBootTimeoutSeconds: 60 }),
    ).toMatchObject({ cold: true });

    // 5. Small or missing ram.bin -> warm (fail-open)
    const smallProbe = parseStorageProbeOutput(
      `AGENTHAUL-STORAGE-PROBE status=small size=${4 * MIB} alloc=${4 * MIB} read=0 ms=0\n`,
    );
    expect(evaluateStorageWarmth(smallProbe, { minThroughputMBps: 64, quickBootTimeoutSeconds: 60 }).cold).toBe(false);

    // 6. Unavailable probe falls back to VM create + first exec latency only when both are slow
    const unavailProbe = parseStorageProbeOutput(
      `AGENTHAUL-STORAGE-PROBE status=unavailable size=0 alloc=0 read=0 ms=0\n`,
    );
    expect(
      evaluateStorageWarmth(unavailProbe, {
        minThroughputMBps: 64,
        quickBootTimeoutSeconds: 60,
        vmCreateMs: 15_000,
        firstExecMs: 4_000,
      }).cold,
    ).toBe(true);
    expect(
      evaluateStorageWarmth(unavailProbe, {
        minThroughputMBps: 64,
        quickBootTimeoutSeconds: 60,
        vmCreateMs: 800,
        firstExecMs: 250,
      }).cold,
    ).toBe(false);

    // 7. Disabled gating or absent probe output -> never cold
    expect(evaluateStorageWarmth(coldProbe, { minThroughputMBps: false, quickBootTimeoutSeconds: 60 }).cold).toBe(false);
    expect(evaluateStorageWarmth(undefined, { minThroughputMBps: 64, quickBootTimeoutSeconds: 60 }).cold).toBe(false);
    expect(parseStorageProbeOutput("")).toBeUndefined();
  });

  test("storageWarmthProbeScript runs cleanly on real snapshot directories", () => {
    const dir = tempDir();
    const snapDir = join(dir, "ready");
    mkdirSync(snapDir, { recursive: true });

    // Missing snapshot.pb -> exit 1
    const missing = bashAt(dir, storageWarmthProbeScript(quote(snapDir)));
    expect(missing.code).toBe(1);

    // snapshot.pb present, ram.bin missing -> exit 0, status=missing
    writeFileSync(join(snapDir, "snapshot.pb"), "pb");
    const noRam = bashAt(dir, storageWarmthProbeScript(quote(snapDir)));
    expect(noRam.code).toBe(0);
    expect(parseStorageProbeOutput(noRam.stdout)).toMatchObject({ status: "missing" });

    // Small ram.bin (< 16 MiB) -> exit 0, status=small
    writeFileSync(join(snapDir, "ram.bin"), Buffer.alloc(1024));
    const smallRam = bashAt(dir, storageWarmthProbeScript(quote(snapDir)));
    expect(smallRam.code).toBe(0);
    expect(parseStorageProbeOutput(smallRam.stdout)).toMatchObject({ status: "small", sizeBytes: 1024 });

    // 32 MiB dense ram.bin -> reads 16 MiB across 4 distributed regions (10%, 35%, 60%, 85%) and reports status=ok
    writeFileSync(join(snapDir, "ram.bin"), Buffer.alloc(32 * MIB, 0x5a));
    const realRam = bashAt(dir, storageWarmthProbeScript(quote(snapDir)));
    expect(realRam.code).toBe(0);
    const parsed = parseStorageProbeOutput(realRam.stdout);
    expect(parsed).toMatchObject({ status: "ok", sizeBytes: 32 * MIB, readBytes: 16 * MIB });
    expect(parsed!.elapsedMs).toBeGreaterThan(0);
  });

  test("cold-storage probe skips straight to cold boot with cold-storage reason, never quarantines, and never triggers autoRebuild", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const snapName = `cold-no-quarantine-${Date.now()}`;
    let qbStarts = 0;
    let coldStarts = 0;
    let stopCalls = 0;

    const mock = makeMockImageProvider({
      initial: { id: "sh-healthy-cold-1", label: "Expo SDK 58" },
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-STORAGE-PROBE")) {
          return {
            code: 0,
            stdout: `AGENTHAUL-SNAPSHOT-EXISTS\nAGENTHAUL-STORAGE-PROBE status=ok size=${3 * GIB} alloc=${3 * GIB} read=${16 * MIB} ms=650\n`,
            stderr: "",
            timedOut: false,
          };
        }
        if (script.includes("-snapshot ready")) {
          qbStarts += 1;
        }
        if (script.includes("-no-snapshot ") && !script.includes("-no-snapshot-save")) {
          coldStarts += 1;
        }
        if (script.includes("systemctl stop agenthaul-emulator")) {
          stopCalls += 1;
        }
        return undefined;
      },
    });

    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      image: {
        snapshot: snapName,
        label: () => "Expo SDK 58",
        autoRebuild: true,
        recovery: { quarantineThreshold: 2, maxAutoRebuilds: 2 },
      },
    };

    await withUsageLedger(ledger, async () => {
      // Run 3 consecutive cold-host boots (> quarantineThreshold=2): none should attempt Quick Boot,
      // quarantine the snapshot, or trigger an auto-rebuild.
      for (let i = 0; i < 3; i++) {
        const res = await phoneVerify(config, makeCtx(root), { steps: [{ action: "ui" }] });
        expect(res.ok).toBe(true);
      }

      expect(qbStarts).toBe(0);
      expect(stopCalls).toBe(0);
      expect(coldStarts).toBe(3);
      expect(mock.staged).toEqual([]);
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-healthy-cold-1" })).toBe(false);
      expect(getSnapshotHealth({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-healthy-cold-1" })).toBeUndefined();

      const rows = readTimings(root).filter((r) => r.status !== "start");
      const lookups = rows.filter((r) => r.stage === "snapshot lookup");
      expect(lookups).toHaveLength(3);
      expect(lookups.every((r) => r.status === "ok" && r.reason === "cold-storage")).toBe(true);
      expect(rows.some((r) => r.stage === "Quick Boot")).toBe(false);
      expect(rows.some((r) => r.stage === "emulator stop")).toBe(false);
    });
  });

  test("warm-storage probe runs Quick Boot with 60s default timeout and ram.bin pre-warm, and skips cold boot", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-STORAGE-PROBE")) {
          return {
            code: 0,
            stdout: `AGENTHAUL-SNAPSHOT-EXISTS\nAGENTHAUL-STORAGE-PROBE status=ok size=${2 * GIB} alloc=${Math.round(1.5 * GIB)} read=${16 * MIB} ms=40\n`,
            stderr: "",
            timedOut: false,
          };
        }
        return undefined;
      },
    });
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
      makeCtx(root),
    );

    await phone.boot();

    expect(fake.scripts.some((s) => s.includes("-snapshot ready -no-snapshot-save"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("agenthaul-ram-prewarm"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("SECONDS + 60"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("-no-snapshot ") && !s.includes("-no-snapshot-save"))).toBe(false);
  });

  test("skipColdFallback: true still attempts Quick Boot on cold storage with extended timeout and never falls back to cold boot", async () => {
    const root = tempDir();
    let qbAttempts = 0;
    let coldAttempts = 0;

    // 1. Cold storage + skipColdFallback: true succeeds with extended timeout (>= 150s)
    const okFake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-STORAGE-PROBE")) {
          return {
            code: 0,
            stdout: `AGENTHAUL-SNAPSHOT-EXISTS\nAGENTHAUL-STORAGE-PROBE status=ok size=${3 * GIB} alloc=${3 * GIB} read=${16 * MIB} ms=650\n`,
            stderr: "",
            timedOut: false,
          };
        }
        if (script.includes("-snapshot ready")) qbAttempts += 1;
        if (script.includes("-no-snapshot ") && !script.includes("-no-snapshot-save")) coldAttempts += 1;
        return undefined;
      },
    });
    const okPhone = new Phone(
      new Machine(okFake.provider, "phone-vm-1", true),
      { machine: { provider: okFake.provider, from: "snap", lifetimeMinutes: 15 }, bootTimeoutSeconds: 300 },
      makeCtx(root),
    );
    await okPhone.boot(undefined, { skipColdFallback: true });
    expect(qbAttempts).toBe(1);
    expect(coldAttempts).toBe(0);
    const waitCmd = okFake.scripts.find((s) => s.includes("sys.boot_completed"));
    // At ~24.6 MB/s on 3 GiB, projected read is ~125s -> 1.6x = 200s (extended above 60s default, capped at 300s)
    expect(waitCmd).toContain("end=$((SECONDS + 200))");

    // 2. Cold storage + skipColdFallback: true fails instead of falling back to cold boot when Quick Boot fails
    let failColdAttempts = 0;
    const failFake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-STORAGE-PROBE")) {
          return {
            code: 0,
            stdout: `AGENTHAUL-SNAPSHOT-EXISTS\nAGENTHAUL-STORAGE-PROBE status=timeout size=${3 * GIB} alloc=0 read=0 ms=3000\n`,
            stderr: "",
            timedOut: false,
          };
        }
        if (script.includes("sys.boot_completed")) {
          return { code: 3, stdout: "", stderr: "Quick Boot snapshot 'ready' failed to load.\n", timedOut: false };
        }
        if (script.includes("-no-snapshot ") && !script.includes("-no-snapshot-save")) failColdAttempts += 1;
        return undefined;
      },
    });
    const failPhone = new Phone(
      new Machine(failFake.provider, "phone-vm-1", true),
      { machine: { provider: failFake.provider, from: "snap", lifetimeMinutes: 15 } },
      makeCtx(root),
    );
    await expect(failPhone.boot(undefined, { skipColdFallback: true })).rejects.toThrow(/Quick Boot failed/);
    expect(failColdAttempts).toBe(0);
  });

  test("quickBootMinThroughputMBps: false disables the storage probe and runs Quick Boot directly", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const phone = new Phone(
      new Machine(fake.provider, "phone-vm-1", true),
      {
        machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 },
        quickBootMinThroughputMBps: false,
        quickBootTimeoutSeconds: 45,
      },
      makeCtx(root),
    );

    await phone.boot();

    expect(fake.scripts.some((s) => s.includes("AGENTHAUL-STORAGE-PROBE"))).toBe(false);
    expect(fake.scripts.some((s) => s.includes("snapshot.pb"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("-snapshot ready"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("SECONDS + 45"))).toBe(true);
  });

  test("stopEmulator cleans up any running ram.bin pre-warm process", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const phone = new Phone(
      new Machine(fake.provider, "phone-vm-1", true),
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } },
      makeCtx(root),
    );

    await phone.stopEmulator();

    expect(fake.scripts.some((s) => s.includes("pkill -TERM -f '[a]genthaul-ram-prewarm'"))).toBe(true);
  });

  test("ensureImage passes configured image.ramMb to phone-image.sh and phone-image.sh optimizes ram.bin", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const mock = makeMockImageProvider({});
    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      expoGo: { sdk: () => "58" },
      image: { snapshot: `ram-cfg-${Date.now()}`, label: () => "Expo SDK 58", ramMb: 3072 },
    };

    await withUsageLedger(ledger, () => ensureImage(config, makeCtx(root)));

    const decodedJobScripts = mock.fake.scripts.flatMap((s) =>
      [...s.matchAll(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/g)].map((m) =>
        Buffer.from(m[1]!, "base64").toString("utf8"),
      ),
    );
    expect(decodedJobScripts.some((s) => s.includes("export ANDROID_RAM_MB=3072"))).toBe(true);

    // Verify phone-image.sh syntax, 2048 MiB default RAM, QuickbootFileBacked=off, and drop_caches before snapshot save
    const scriptPath = join(process.cwd(), "assets/phone-image.sh");
    expect(spawnSync("bash", ["-n", scriptPath]).status).toBe(0);
    const scriptText = readFileSync(scriptPath, "utf8");
    expect(scriptText).toContain('ANDROID_RAM_MB="${ANDROID_RAM_MB:-2048}"');
    expect(scriptText).toContain("QuickbootFileBacked = off");
    expect(scriptText).toContain("/proc/sys/vm/drop_caches");
    const dropIdx = scriptText.indexOf("/proc/sys/vm/drop_caches");
    const saveIdx = scriptText.indexOf('emu avd snapshot save "${QUICK_BOOT_SNAPSHOT}"');
    expect(dropIdx).toBeGreaterThan(0);
    expect(saveIdx).toBeGreaterThan(dropIdx);
  });

  test("phoneUp passes vmCreateMs and still quarantines genuinely broken snapshots on warm storage", async () => {
    const root = tempDir();
    const ledger = join(root, "usage.jsonl");
    const snapName = `warm-broken-${Date.now()}`;

    const mock = makeMockImageProvider({
      initial: { id: "sh-warm-broken-1", label: "Expo SDK 58" },
      onExec: (_id, script) => {
        if (script.includes("AGENTHAUL-STORAGE-PROBE")) {
          return {
            code: 0,
            stdout: `AGENTHAUL-SNAPSHOT-EXISTS\nAGENTHAUL-STORAGE-PROBE status=ok size=${2 * GIB} alloc=${2 * GIB} read=${16 * MIB} ms=35\n`,
            stderr: "",
            timedOut: false,
          };
        }
        if (script.includes("sys.boot_completed") && script.includes("qb_snap=ready")) {
          return { code: 3, stdout: "", stderr: "Quick Boot snapshot 'ready' failed to load.\n", timedOut: false };
        }
        return undefined;
      },
    });
    const config: PhoneConfig = {
      machine: { provider: mock.provider },
      image: {
        snapshot: snapName,
        label: () => "Expo SDK 58",
        autoRebuild: false,
        recovery: { quarantineThreshold: 2 },
      },
    };

    await withUsageLedger(ledger, async () => {
      const p1 = await phoneUp(config, makeCtx(root));
      await p1.machine.destroy();
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-warm-broken-1" })).toBe(false);

      const p2 = await phoneUp(config, makeCtx(root));
      await p2.machine.destroy();
      expect(isSnapshotQuarantined({ provider: "fake-phone", snapshot: snapName, snapshotId: "sh-warm-broken-1" })).toBe(true);
    });
  });
});
