import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeCtx, type AgenthaulConfig, type PhoneConfig } from "../src/config.js";
import type { ImageStore, Provider } from "../src/core/provider.js";
import { withUsageLedger } from "../src/core/usage.js";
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
} = {}) {
  const base = fakePhoneProvider();
  let snapSeq = 0;
  const stagedSnapshots = new Map<string, { id: string; label: string; machineId: string }>();
  const removedIds: string[] = [];
  const createdFrom: Array<{ id: string; from?: string }> = [];

  const images: ImageStore = {
    async get(name: string) {
      for (const s of stagedSnapshots.values()) {
        if (s.label === name) return { id: s.id, label: s.label };
      }
      return undefined;
    },
    async save(machineId: string, _name: string, label: string) {
      const id = `snap-${++snapSeq}`;
      stagedSnapshots.set(id, { id, label, machineId });
    },
    async stage(machineId: string, label: string) {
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
    async exec(id, script, opts) {
      const from = machineFrom.get(id);
      if (script.includes("ro.build.version.sdk")) {
        return {
          code: 0,
          stdout: "api=35\nmodel=Pixel_8_Pro\nlocale=bg-BG\nsize=1610612736\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (script.includes("snapshot.pb")) {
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

  return { provider, base, stagedSnapshots, removedIds, createdFrom };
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

  test("retention policy automatically prunes older versions beyond maxVersions", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, stagedSnapshots, removedIds } = makeSnapshotProvider();
    const phoneConfig = makePhoneConfig(provider, { snapshots: { maxVersions: 2, validate: false } });

    await withUsageLedger(ledger, async () => {
      const prepared = await phoneUp(phoneConfig, ctx);
      const v1 = await createNamedSnapshot(phoneConfig, ctx, prepared, "seeded");
      const v2 = await createNamedSnapshot(phoneConfig, ctx, prepared, "seeded");
      const v3 = await createNamedSnapshot(phoneConfig, ctx, prepared, "seeded");

      expect(v1.pruned).toHaveLength(0);
      expect(v2.pruned).toHaveLength(0);
      expect(v3.pruned.map((p) => p.version)).toEqual([1]);
      expect(removedIds).toContain(v1.snapshot.snapshotId);
      expect(stagedSnapshots.has(v1.snapshot.snapshotId)).toBe(false);
      expect(listNamedSnapshots(phoneConfig, ctx).map((s) => s.version)).toEqual([3, 2]);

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
      // Provider storage was freed for the rejected snapshot.
      expect(removedIds).toContain(listed[0]!.snapshotId);

      // Resolving or restoring the quarantined snapshot refuses immediately.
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

      // Simulate unhealthy state on restore.
      failHealth = true;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "flaky-state@1")).rejects.toThrow(/health check/i);

      // Snapshot is now quarantined in both snapshot_health and the library ledger.
      expect(isSnapshotQuarantined(namedSnapshotHealthKey(created.snapshot))).toBe(true);
      const listed = listNamedSnapshots(phoneConfig, ctx, { name: "flaky-state" });
      expect(listed[0]?.healthStatus).toBe("quarantined");

      // Even if health would succeed later, the quarantined snapshot is never silently served.
      failHealth = false;
      await expect(restoreNamedSnapshot(phoneConfig, ctx, "flaky-state")).rejects.toThrow(/quarantined/i);
      await expect(phoneUp(phoneConfig, ctx, { snapshot: "flaky-state@1" })).rejects.toThrow(/quarantined/i);

      await prepared.machine.destroy();
    });
  });

  test("phoneVerify integrates named snapshots with the reusable pool", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const ctx = makeCtx(dir);
    const { provider, createdFrom } = makeSnapshotProvider();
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

      // Second verify requesting the same snapshot version reuses that pooled phone.
      const run2 = await phoneVerify(config, ctx, {
        snapshot: "logged-in@1",
        reusePhone: true,
        steps: [{ action: "wait", ms: 0 }],
      });
      expect(run2.ok).toBe(true);
      expect(run2.reused).toBe(true);
      expect(run2.machineId).toBe(run1.machineId);
    });
  });

  test("MCP agenthaul_phone_snapshot tool supports create, list, restore, and delete", async () => {
    const dir = tempDir();
    const ledger = join(dir, "usage.db");
    const { provider } = makeSnapshotProvider();
    const phoneConfig = makePhoneConfig(provider, { snapshots: { validate: false } });
    const config: AgenthaulConfig = { phone: phoneConfig };

    await withUsageLedger(ledger, async () => {
      const server = createMcpServer(config, makeCtx(dir));
      const client = await connectMcp(server);
      try {
        const upRes = await client.callTool({ name: "agenthaul_phone_session", arguments: { action: "up" } });
        const upData = JSON.parse((upRes.content as Array<{ text: string }>)[0]!.text);
        expect(upData.ok).toBe(true);

        const createRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "create", phoneId: upData.id, name: "empty" },
        });
        const createData = JSON.parse((createRes.content as Array<{ text: string }>)[0]!.text);
        expect(createData.ok).toBe(true);
        expect(createData.snapshot.name).toBe("empty");
        expect(createData.snapshot.version).toBe(1);

        const listRes = await client.callTool({
          name: "agenthaul_phone_snapshot",
          arguments: { action: "list" },
        });
        const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text);
        expect(listData.ok).toBe(true);
        expect(listData.snapshots).toHaveLength(1);
        expect(listData.snapshots[0].sizeFormatted).toBe("1.50 GB");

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
});
