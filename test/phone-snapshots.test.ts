import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { makeCtx, type AgenthaulConfig, type PhoneConfig } from "../src/config.js";
import type { ImageStore, Provider } from "../src/core/provider.js";
import { openLedger, withUsageLedger } from "../src/core/usage.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  createNamedSnapshot,
  deleteNamedSnapshot,
  formatSnapshotSize,
  isSnapshotQuarantined,
  listNamedSnapshots,
  namedSnapshotHealthKey,
  parseSnapshotRef,
  phoneUp,
  phoneVerify,
  resolveNamedSnapshot,
  restoreNamedSnapshot,
} from "../src/phone/index.js";
import { connectMcp, fakePhoneProvider, tempDir } from "./helpers.js";

function makeSnapshotProvider(options: {
  failValidateOnBoot?: (from?: string) => boolean;
  failHealthCheckOnId?: (id: string) => boolean;
  failQuickBootSave?: () => boolean;
  missingQuickBootOnFrom?: (from?: string) => boolean;
  failStage?: () => boolean;
} = {}) {
  const base = fakePhoneProvider();
  let snapSeq = 0;
  const stagedSnapshots = new Map<string, { id: string; label: string; machineId: string }>();
  const removedIds: string[] = [];
  const createdFrom: Array<{ id: string; from?: string }> = [];
  const destroyedIds: string[] = [];
  const execLog: Array<{ id: string; script: string }> = [];

  const images: ImageStore = {
    async get(name: string) {
      for (const s of stagedSnapshots.values()) {
        if (s.label === name) return { id: s.id, label: s.label };
      }
      return undefined;
    },
    async save(machineId: string, _name: string, label: string) {
      if (options.failStage?.()) throw new Error("stage failed");
      const id = `snap-${++snapSeq}`;
      stagedSnapshots.set(id, { id, label, machineId });
    },
    async stage(machineId: string, label: string) {
      if (options.failStage?.()) throw new Error("stage failed");
      const id = `snap-${++snapSeq}`;
      stagedSnapshots.set(id, { id, label, machineId });
      return { id, label };
    },
    async remove(id: string) {
      removedIds.push(id);
      stagedSnapshots.delete(id);
    },
  };

  const machineFrom = new Map<string, string | undefined>();
  const provider: Provider = {
    ...base.provider,
    images,
    async create(input) {
      const id = await base.provider.create(input);
      machineFrom.set(id, input.from);
      createdFrom.push({ id, ...(input.from !== undefined ? { from: input.from } : {}) });
      return id;
    },
    async destroy(id) {
      destroyedIds.push(id);
      return base.provider.destroy(id);
    },
    async exec(id, script, opts) {
      execLog.push({ id, script });
      const from = machineFrom.get(id);
      if (script.includes("emu avd snapshot save") && options.failQuickBootSave?.()) {
        return { code: 0, stdout: "available sub-commands:\r\nKO: bad sub-command\r\n", stderr: "", timedOut: false };
      }
      if (script.includes("ro.build.version.sdk")) {
        return {
          code: 0,
          stdout: "api=35\nmodel=Pixel_8_Pro\nlocale=bg-BG\nsize=1610612736\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (script.includes("snapshot.pb")) {
        if (options.missingQuickBootOnFrom?.(from)) {
          return { code: 1, stdout: "", stderr: "", timedOut: false };
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (options.failValidateOnBoot?.(from) && script.includes("sys.boot_completed")) {
        return { code: 3, stdout: "", stderr: "Failed to load snapshot", timedOut: false };
      }
      if (options.failHealthCheckOnId?.(id) && script.includes("AGENTHAUL-HEALTH")) {
        return { code: 0, stdout: "AGENTHAUL-HEALTH fail package-manager\n", stderr: "", timedOut: false };
      }
      if (script.includes("AGENTHAUL-HEALTH")) {
        return { code: 0, stdout: "AGENTHAUL-HEALTH ok\n", stderr: "", timedOut: false };
      }
      if (script.includes("pm path")) {
        return { code: 0, stdout: "package:/data/app/host.exp.exponent/base.apk\nversionName=54.0.0\n", stderr: "", timedOut: false };
      }
      return base.provider.exec(id, script, opts);
    },
  };

  return { provider, base, stagedSnapshots, removedIds, createdFrom, destroyedIds, execLog };
}

function makePhoneConfig(provider: Provider, overrides: Partial<PhoneConfig> = {}): PhoneConfig {
  return {
    machine: { provider, from: "base-phone-image", lifetimeMinutes: 60 },
    quickBoot: "ready",
    ...overrides,
  };
}

describe("Named, versioned emulator snapshot library", () => {
  test("parseSnapshotRef and formatSnapshotSize handle valid and invalid inputs", () => {
    expect(parseSnapshotRef("logged-in")).toEqual({ name: "logged-in" });
    expect(parseSnapshotRef("logged-in@2")).toEqual({ name: "logged-in", version: 2 });
    expect(parseSnapshotRef("bg_locale.v1@10")).toEqual({ name: "bg_locale.v1", version: 10 });
    expect(() => parseSnapshotRef("")).toThrow();
    expect(() => parseSnapshotRef("bad name")).toThrow();
    expect(() => parseSnapshotRef("logged-in@0")).toThrow();
    expect(() => parseSnapshotRef("logged-in@abc")).toThrow();

    expect(formatSnapshotSize(undefined)).toBe("-");
    expect(formatSnapshotSize(512)).toBe("512 B");
    expect(formatSnapshotSize(1024 * 1024 * 512)).toBe("512.0 MB");
    expect(formatSnapshotSize(1_610_612_736)).toBe("1.50 GB");
  });

  test("create, list with metadata, restore (latest and pinned), and delete", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, stagedSnapshots, removedIds, createdFrom } = makeSnapshotProvider();
    const phoneConfig = makePhoneConfig(provider);

    await withUsageLedger(ledger, async () => {
      // Boot a prepared phone and capture v1 and v2 of "logged-in".
      const prepared = await phoneUp(phoneConfig, ctx);
      const r1 = await createNamedSnapshot(phoneConfig, ctx, prepared, "logged-in", {
        appPackage: "com.example.app",
        description: "Signed-in test user",
      });
      expect(r1.snapshot.name).toBe("logged-in");
      expect(r1.snapshot.version).toBe(1);
      expect(r1.snapshot.healthStatus).toBe("healthy");
      expect(r1.snapshot.apiLevel).toBe("35");
      expect(r1.snapshot.deviceProfile).toBe("Pixel_8_Pro");
      expect(r1.snapshot.locale).toBe("bg-BG");
      expect(r1.snapshot.sizeBytes).toBe(1_610_612_736);
      expect(r1.snapshot.appPackage).toBe("com.example.app");
      expect(r1.pruned).toHaveLength(0);

      const r2 = await createNamedSnapshot(phoneConfig, ctx, prepared.machine.id, "logged-in", {
        appPackage: "com.example.app",
      });
      expect(r2.snapshot.version).toBe(2);

      // List returns newest version first with metadata.
      const listed = listNamedSnapshots(phoneConfig, ctx);
      expect(listed.map((s) => `${s.name}@${s.version}`)).toEqual(["logged-in@2", "logged-in@1"]);

      // Restore latest ("logged-in") boots from v2's snapshot ID.
      const latest = await restoreNamedSnapshot(phoneConfig, ctx, "logged-in");
      expect(latest.snapshot.version).toBe(2);
      expect(createdFrom.at(-1)?.from).toBe(r2.snapshot.snapshotId);
      await latest.phone.machine.destroy();

      // Restore pinned ("logged-in@1") boots from v1's snapshot ID (paired-evidence friendly).
      const pinned = await restoreNamedSnapshot(phoneConfig, ctx, "logged-in@1");
      expect(pinned.snapshot.version).toBe(1);
      expect(createdFrom.at(-1)?.from).toBe(r1.snapshot.snapshotId);
      await pinned.phone.machine.destroy();

      // Delete a single version ("logged-in@1").
      const delOne = await deleteNamedSnapshot(phoneConfig, ctx, "logged-in@1");
      expect(delOne.deleted.map((d) => d.version)).toEqual([1]);
      expect(removedIds).toContain(r1.snapshot.snapshotId);
      expect(listNamedSnapshots(phoneConfig, ctx).map((s) => s.version)).toEqual([2]);

      // Delete all remaining versions by name ("logged-in").
      const delAll = await deleteNamedSnapshot(phoneConfig, ctx, "logged-in");
      expect(delAll.deleted.map((d) => d.version)).toEqual([2]);
      expect(stagedSnapshots.size).toBe(0);
      expect(listNamedSnapshots(phoneConfig, ctx)).toHaveLength(0);

      await prepared.machine.destroy();
    });
  });

  test("version numbers remain strictly monotonic after deleting highest or all versions", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider } = makeSnapshotProvider();
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const v1 = await createNamedSnapshot(phoneConfig, ctx, prepared, "pinned");
      const v2 = await createNamedSnapshot(phoneConfig, ctx, prepared, "pinned");
      expect([v1.snapshot.version, v2.snapshot.version]).toEqual([1, 2]);

      await deleteNamedSnapshot(phoneConfig, ctx, "pinned@2");
      const v3 = await createNamedSnapshot(phoneConfig, ctx, prepared, "pinned");
      expect(v3.snapshot.version).toBe(3);

      await deleteNamedSnapshot(phoneConfig, ctx, "pinned");
      expect(listNamedSnapshots(phoneConfig, ctx, { name: "pinned" })).toHaveLength(0);

      const v4 = await createNamedSnapshot(phoneConfig, ctx, prepared, "pinned");
      expect(v4.snapshot.version).toBe(4);

      await prepared.machine.destroy();
    });
  });

  test("failed Quick Boot save aborts capture instead of publishing stale state", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, stagedSnapshots } = makeSnapshotProvider({ failQuickBootSave: () => true });
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      await expect(createNamedSnapshot(phoneConfig, ctx, prepared, "bad-save")).rejects.toThrow(/Failed to save emulator Quick Boot state/i);
      expect(stagedSnapshots.size).toBe(0);
      expect(listNamedSnapshots(phoneConfig, ctx)).toHaveLength(0);
      await prepared.machine.destroy();
    });
  });

  test("named restore requires Quick Boot when capture saved Quick Boot state and quarantines on missing Quick Boot", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    let missingQuickBoot = false;
    const { provider } = makeSnapshotProvider({
      missingQuickBootOnFrom: (from) => missingQuickBoot && Boolean(from?.startsWith("snap-")),
    });
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const created = await createNamedSnapshot(phoneConfig, ctx, prepared, "qb-required");
      expect(created.snapshot.quickBoot).toBe("ready");

      // Simulate missing Quick Boot state on restore -> must fail & quarantine rather than cold-booting silently.
      missingQuickBoot = true;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "qb-required@1")).rejects.toThrow(/Quick Boot snapshot "ready" is missing/i);
      expect(isSnapshotQuarantined(namedSnapshotHealthKey(created.snapshot))).toBe(true);
      expect(listNamedSnapshots(phoneConfig, ctx, { name: "qb-required" })[0]?.healthStatus).toBe("quarantined");

      await prepared.machine.destroy();
    });
  });

  test("prepare failures after healthy boot do not quarantine the snapshot", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, destroyedIds } = makeSnapshotProvider();
    let failPrepare = false;
    const phoneConfig = makePhoneConfig(provider, {
      snapshots: { validate: false },
      prepare: () => {
        if (failPrepare) throw new Error("downstream app prepare failed");
      },
    });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx, { skipPrepare: true });
      const created = await createNamedSnapshot(phoneConfig, ctx, prepared, "healthy-base");

      failPrepare = true;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "healthy-base@1", { skipPrepare: false })).rejects.toThrow(
        /downstream app prepare failed/,
      );
      expect(isSnapshotQuarantined(namedSnapshotHealthKey(created.snapshot))).toBe(false);
      expect(listNamedSnapshots(phoneConfig, ctx, { name: "healthy-base" })[0]?.healthStatus).toBe("healthy");

      await expect(phoneUp(phoneConfig, ctx, { snapshot: "healthy-base@1" })).rejects.toThrow(/downstream app prepare failed/);
      expect(isSnapshotQuarantined(namedSnapshotHealthKey(created.snapshot))).toBe(false);
      expect(destroyedIds.length).toBeGreaterThanOrEqual(2);

      // Once prepare is fixed, the snapshot still restores cleanly.
      failPrepare = false;
      const restored = await restoreNamedSnapshot(phoneConfig, ctx, "healthy-base@1", { skipPrepare: false });
      expect(restored.snapshot.version).toBe(1);
      await restored.phone.machine.destroy();
      await prepared.machine.destroy();
    });
  });

  test("retention policy automatically prunes older versions including quarantined ones", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    let failHealth = false;
    const { provider, stagedSnapshots, removedIds } = makeSnapshotProvider({
      failHealthCheckOnId: () => failHealth,
    });
    const phoneConfig = makePhoneConfig(provider, { snapshots: { maxVersions: 1, validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const v1 = await createNamedSnapshot(phoneConfig, ctx, prepared, "seeded");
      // Quarantine v1 via failed restore (provider image still exists at this point).
      failHealth = true;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "seeded@1")).rejects.toThrow(/health check/i);
      expect(stagedSnapshots.has(v1.snapshot.snapshotId)).toBe(true);

      // Creating v2 with maxVersions: 1 prunes quarantined v1 from both provider and ledger.
      failHealth = false;
      const v2 = await createNamedSnapshot(phoneConfig, ctx, prepared, "seeded");
      expect(v2.pruned.map((p) => p.version)).toEqual([1]);
      expect(removedIds).toContain(v1.snapshot.snapshotId);
      expect(stagedSnapshots.has(v1.snapshot.snapshotId)).toBe(false);
      expect(listNamedSnapshots(phoneConfig, ctx, { name: "seeded" }).map((s) => s.version)).toEqual([2]);

      await prepared.machine.destroy();
    });
  });

  test("ledger write failure on create cleans up captured image and on restore still destroys VM", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    let failHealth = false;
    const { provider, stagedSnapshots, removedIds, destroyedIds } = makeSnapshotProvider({
      failHealthCheckOnId: () => failHealth,
    });
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const created = await createNamedSnapshot(phoneConfig, ctx, prepared, "ro-test");
      expect(created.snapshot.version).toBe(1);

      // Make SQLite connection read-only to force ledger write failures reliably.
      const db = openLedger(ledger);
      db.exec("PRAGMA query_only = ON");
      try {
        // Create fails during ledger insert and cleans up the captured provider image.
        const stagedBefore = stagedSnapshots.size;
        await expect(createNamedSnapshot(phoneConfig, ctx, prepared, "ro-test")).rejects.toThrow();
        expect(stagedSnapshots.size).toBe(stagedBefore);
        expect(removedIds.length).toBeGreaterThanOrEqual(1);

        // A read-only ledger prevents the reservation before any provider create.
        const destroyedBefore = destroyedIds.length;
        await expect(restoreNamedSnapshot(phoneConfig, ctx, "ro-test@1")).rejects.toThrow(/readonly/i);
        expect(destroyedIds).toHaveLength(destroyedBefore);

        // Inject the failure after admission to exercise quarantine and cleanup as well.
        db.exec("PRAGMA query_only = OFF");
        failHealth = true;
        await expect(restoreNamedSnapshot(phoneConfig, ctx, "ro-test@1", {
          onMachine: () => db.exec("PRAGMA query_only = ON"),
        })).rejects.toThrow(/health check/i);
        expect(destroyedIds.length).toBe(destroyedBefore + 1);
      } finally {
        db.exec("PRAGMA query_only = OFF");
      }

      await prepared.machine.destroy();
    });
  });

  test("unhealthy snapshot failing validation on create is quarantined and never served", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, removedIds } = makeSnapshotProvider({
      failValidateOnBoot: (from) => from?.startsWith("snap-") ?? false,
    });
    const phoneConfig = makePhoneConfig(provider);

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      await expect(createNamedSnapshot(phoneConfig, ctx, prepared, "broken-state")).rejects.toThrow(/quarantined/i);

      const listed = listNamedSnapshots(phoneConfig, ctx, { name: "broken-state", includeQuarantined: true });
      expect(listed).toHaveLength(1);
      expect(listed[0]?.healthStatus).toBe("quarantined");
      expect(isSnapshotQuarantined(namedSnapshotHealthKey(listed[0]!))).toBe(true);
      expect(removedIds).toContain(listed[0]!.snapshotId);

      expect(() => resolveNamedSnapshot(phoneConfig, ctx, "broken-state")).toThrow(/quarantined/i);
      expect(() => resolveNamedSnapshot(phoneConfig, ctx, "broken-state@1")).toThrow(/quarantined/i);
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "broken-state")).rejects.toThrow(/quarantined/i);

      await prepared.machine.destroy();
    });
  });

  test("snapshot failing health check on restore is quarantined and refused on subsequent restores", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    let failHealth = false;
    const { provider } = makeSnapshotProvider({
      failHealthCheckOnId: () => failHealth,
    });
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const created = await createNamedSnapshot(phoneConfig, ctx, prepared, "flaky-state");

      failHealth = true;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "flaky-state@1")).rejects.toThrow(/health check/i);

      expect(isSnapshotQuarantined(namedSnapshotHealthKey(created.snapshot))).toBe(true);
      const listed = listNamedSnapshots(phoneConfig, ctx, { name: "flaky-state" });
      expect(listed[0]?.healthStatus).toBe("quarantined");

      failHealth = false;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "flaky-state")).rejects.toThrow(/quarantined/i);
      await expect(phoneUp(phoneConfig, ctx, { snapshot: "flaky-state@1" })).rejects.toThrow(/quarantined/i);

      await prepared.machine.destroy();
    });
  });

  test("phoneVerify restores named Quick Boot baseline on pool reuse and boots fresh for disk-only snapshots", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, createdFrom, execLog } = makeSnapshotProvider();
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });
    const config: AgenthaulConfig = { phone: phoneConfig };

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const snap = await createNamedSnapshot(phoneConfig, ctx, prepared, "logged-in");
      await prepared.machine.destroy();

      // First verify boots from the named snapshot into the pool.
      const run1 = await phoneVerify(config, ctx, {
        snapshot: "logged-in@1",
        reusePhone: true,
        steps: [{ action: "wait", ms: 0 }],
      });
      expect(run1.ok).toBe(true);
      expect(run1.pooled).toBe(true);
      expect(createdFrom.at(-1)?.from).toBe(snap.snapshot.snapshotId);

      // Second verify reuses the pooled phone AND reloads the saved Quick Boot baseline before verification.
      const logStart = execLog.length;
      const run2 = await phoneVerify(config, ctx, {
        snapshot: "logged-in@1",
        reusePhone: true,
        steps: [{ action: "wait", ms: 0 }],
      });
      expect(run2.ok).toBe(true);
      expect(run2.reused).toBe(true);
      expect(run2.machineId).toBe(run1.machineId);
      const run2Scripts = execLog.slice(logStart).map((e) => e.script);
      expect(run2Scripts.some((s) => s.includes("emu avd snapshot load ready"))).toBe(true);

      // Disk-only snapshot (quickBoot: false) never reuses a cleared pooled phone.
      const diskOnlyConfig = makePhoneConfig(provider, { quickBoot: false, snapshots: { validate: false } });
      const diskPrepared = await phoneUp(diskOnlyConfig, ctx);
      await createNamedSnapshot(diskOnlyConfig, ctx, diskPrepared, "disk-only");
      await diskPrepared.machine.destroy();

      const diskRun1 = await phoneVerify({ phone: diskOnlyConfig }, ctx, {
        snapshot: "disk-only@1",
        reusePhone: true,
        steps: [{ action: "wait", ms: 0 }],
      });
      expect(diskRun1.ok).toBe(true);
      expect(diskRun1.pooled).toBeUndefined();
      expect(diskRun1.reused).toBeUndefined();
    });
  });

  test("MCP agenthaul_phone_snapshot enforces maxPhones, restarts tracked phone, and blocks unowned phones", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    let failStage = false;
    const { provider, execLog } = makeSnapshotProvider({ failStage: () => failStage });
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: true } });
    const config: AgenthaulConfig = { phone: phoneConfig };

    await withUsageLedger(ledger, async () => {
      // maxPhones: 1 -> source phone occupies the only slot, so validated create is rejected without stopping source.
      const server = createMcpServer(config, makeCtx(dir), { maxPhones: 1 });
      const client = await connectMcp(server);
      try {
        const upRes = await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } });
        const upData = JSON.parse((upRes.content as Array<{ text: string }>)[0]!.text);
        expect(upData.ok).toBe(true);

        // Rejects foreign/unowned phone ID.
        const foreignRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "create", phoneId: "foreign-vm-999", name: "stolen", validate: false },
        });
        const foreignData = JSON.parse((foreignRes.content as Array<{ text: string }>)[0]!.text);
        expect(foreignData.ok).toBe(false);
        expect(foreignData.error).toMatch(/not owned|not an active session/i);

        // Rejects validated capture when maxPhones: 1 has no spare slot for validator VM.
        const blockedRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "create", phoneId: upData.id, name: "empty" },
        });
        const blockedData = JSON.parse((blockedRes.content as Array<{ text: string }>)[0]!.text);
        expect(blockedData.ok).toBe(false);
        expect(blockedData.error).toMatch(/Phone limit reached/i);

        // Capture with validate: false succeeds AND restarts the tracked source emulator.
        const beforeCapture = execLog.length;
        const createRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "create", phoneId: upData.id, name: "empty", validate: false },
        });
        const createData = JSON.parse((createRes.content as Array<{ text: string }>)[0]!.text);
        expect(createData.ok).toBe(true);
        expect(createData.snapshot.name).toBe("empty");
        expect(createData.snapshot.version).toBe(1);
        const captureScripts = execLog.slice(beforeCapture).filter((e) => e.id === upData.id).map((e) => e.script);
        const stopIdx = captureScripts.findIndex((s) => s.includes("pkill"));
        const restartIdx = captureScripts.findIndex((s, i) => i > stopIdx && s.includes("sys.boot_completed"));
        expect(stopIdx).toBeGreaterThan(-1);
        expect(restartIdx).toBeGreaterThan(stopIdx);

        // Capture failure after stopping emulator also restarts the tracked source emulator.
        failStage = true;
        const beforeFail = execLog.length;
        const failRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "create", phoneId: upData.id, name: "empty", validate: false },
        });
        expect(failRes.isError).toBe(true);
        const failScripts = execLog.slice(beforeFail).filter((e) => e.id === upData.id).map((e) => e.script);
        const failStopIdx = failScripts.findIndex((s) => s.includes("pkill"));
        const failRestartIdx = failScripts.findIndex((s, i) => i > failStopIdx && s.includes("sys.boot_completed"));
        expect(failStopIdx).toBeGreaterThan(-1);
        expect(failRestartIdx).toBeGreaterThan(failStopIdx);
        failStage = false;

        const listRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "list" },
        });
        const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text);
        expect(listData.ok).toBe(true);
        expect(listData.snapshots).toHaveLength(1);
        expect(listData.snapshots[0].sizeFormatted).toBe("1.50 GB");

        // Close source phone to free the single slot before restoring.
        await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "down", id: upData.id } });

        const restoreRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "restore", name: "empty@1" },
        });
        const restoreData = JSON.parse((restoreRes.content as Array<{ text: string }>)[0]!.text);
        expect(restoreData.ok).toBe(true);
        expect(restoreData.id).toBeTruthy();

        const delRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "delete", name: "empty@1" },
        });
        const delData = JSON.parse((delRes.content as Array<{ text: string }>)[0]!.text);
        expect(delData.ok).toBe(true);
        expect(delData.deleted).toEqual(["empty@1"]);
      } finally {
        await client.close();
      }
    });
  });

  test("CLI parses --no-validate, --no-quarantined, and --prepare as boolean flags", async () => {
    const dir = tempDir();
    // Without a config file, `main` still parses flags first; if any flag were missing from `booleans`,
    // `parseArgs` would throw "--<flag> needs a value" before loading config.
    for (const argv of [
      ["phone", "snapshot", "create", "vm-1", "snap-a", "--no-validate"],
      ["phone", "snapshot", "list", "--no-quarantined"],
      ["phone", "snapshot", "restore", "snap-a", "--prepare"],
    ]) {
      const prevCwd = process.cwd();
      process.chdir(dir);
      try {
        await expect(main(argv)).rejects.not.toThrow(/needs a value/);
      } finally {
        process.chdir(prevCwd);
      }
    }
  });
});
