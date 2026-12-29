import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDisposalDrain } from "../src/core/abort.js";
import {
  acquire,
  AGENTHAUL_LABEL,
  CREATE_ID_LABEL,
  CREATE_SUFFIX_LABEL,
  CREATED_AT_LABEL,
  createIdSuffix,
  DEFAULT_EPHEMERAL_LIFETIME_MINUTES,
  destroyEphemeral,
  ephemeralLabels,
  EXPIRES_AT_LABEL,
  LIFETIME_MINUTES_LABEL,
  Machine,
  matchesCreateId,
  reconcileOrphanCreate,
} from "../src/core/machine.js";
import { ProviderError, type CreateInput, type ListedMachine, type Provider } from "../src/core/provider.js";
import {
  formatDuration,
  formatReapTable,
  reap,
  reapSpecs,
  resolveExpiry,
  specsFromConfig,
  startPeriodicReap,
} from "../src/core/reaper.js";
import { listActiveSessions, markActiveSessionNeedsReap, registerActiveSession } from "../src/core/usage.js";
import { discoverKnownProviders } from "../src/providers/discover.js";
import { runCheck } from "../src/presets/check.js";
import { runRemote } from "../src/presets/run.js";
import { makeCtx } from "../src/config.js";
import { main, parseArgs } from "../src/cli.js";
import type { AgenthaulConfig } from "../src/config.js";
import { gitRepo, tempDir } from "./helpers.js";

function mockProvider(options: {
  name: string;
  machines?: ListedMachine[];
  listError?: Error;
  destroyError?: (id: string) => Error | undefined;
  lookupMap?: Record<string, string>;
  omitList?: boolean;
}) {
  const listed = [...(options.machines ?? [])];
  const calls = { list: 0, destroy: [] as string[], lookup: [] as { id?: string; name?: string }[], create: [] as CreateInput[] };
  const provider: Provider = {
    name: options.name,
    maxExecMs: 60_000,
    async create(input) {
      calls.create.push(input);
      return "created-1";
    },
    async lookup(ref) {
      calls.lookup.push(ref);
      const id = ref.id ?? (ref.name ? options.lookupMap?.[ref.name] : undefined);
      if (!id) throw new ProviderError(`Not found: ${ref.id ?? ref.name}`, "not_found", options.name);
      return { id, state: "running" };
    },
    async wake() {},
    async exec() {
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    async write() {},
    async read() {
      return new Uint8Array();
    },
    async destroy(id) {
      const err = options.destroyError?.(id);
      if (err) throw err;
      calls.destroy.push(id);
    },
    ...(options.omitList
      ? {}
      : {
          async list() {
            calls.list++;
            if (options.listError) throw options.listError;
            return listed;
          },
        }),
  };
  return { provider, calls };
}

describe("ephemeralLabels and acquire", () => {
  test("builds consistent labels within 63-char keys and values", () => {
    const now = new Date("2026-12-07T10:00:00.000Z");
    const labels = ephemeralLabels("phone", { lifetimeMinutes: 60, labels: { team: "mobile", agenthaul: "ignored" } }, now);
    expect(labels).toEqual({
      team: "mobile",
      [AGENTHAUL_LABEL]: "phone",
      [CREATED_AT_LABEL]: "2026-12-07T10:00:00.000Z",
      [LIFETIME_MINUTES_LABEL]: "60",
      [EXPIRES_AT_LABEL]: "2026-12-07T11:00:00.000Z",
    });
    for (const [k, v] of Object.entries(labels)) {
      expect(k.length).toBeLessThanOrEqual(63);
      expect(v.length).toBeLessThanOrEqual(63);
    }
  });

  test("acquire passes consistent labels for ephemeral specs with and without lifetime", async () => {
    const { provider, calls } = mockProvider({ name: "fake" });
    await acquire({ provider, lifetimeMinutes: 30, labels: { env: "ci" } }, "run");
    await acquire({ provider }, "check");

    expect(calls.create[0]!.labels[AGENTHAUL_LABEL]).toBe("run");
    expect(calls.create[0]!.labels.env).toBe("ci");
    expect(calls.create[0]!.labels[LIFETIME_MINUTES_LABEL]).toBe("30");
    expect(Number.isFinite(Date.parse(calls.create[0]!.labels[CREATED_AT_LABEL]!))).toBe(true);
    expect(Number.isFinite(Date.parse(calls.create[0]!.labels[EXPIRES_AT_LABEL]!))).toBe(true);

    expect(calls.create[1]!.labels[AGENTHAUL_LABEL]).toBe("check");
    expect(calls.create[1]!.lifetimeMinutes).toBe(DEFAULT_EPHEMERAL_LIFETIME_MINUTES);
    expect(calls.create[1]!.labels[LIFETIME_MINUTES_LABEL]).toBe(String(DEFAULT_EPHEMERAL_LIFETIME_MINUTES));
    expect(Number.isFinite(Date.parse(calls.create[1]!.labels[EXPIRES_AT_LABEL]!))).toBe(true);
  });

  test("acquire stamps CREATE_ID_LABEL and matching idempotencyKey that spec.labels cannot overwrite", async () => {
    const { provider, calls } = mockProvider({ name: "fake" });
    await acquire({ provider, labels: { [CREATE_ID_LABEL]: "spoofed", team: "ci" } }, "run");
    const input = calls.create[0]!;
    expect(input.idempotencyKey).toBeTruthy();
    expect(input.labels[CREATE_ID_LABEL]).toBe(input.idempotencyKey);
    expect(input.labels[CREATE_ID_LABEL]).not.toBe("spoofed");
    expect(input.labels.team).toBe("ci");
  });

  test("matchesCreateId matches full id, Codespaces suffix, rejects mismatches and empty ids", () => {
    const id = "sess-abc-123";
    const suffix = createIdSuffix(id);
    expect(matchesCreateId({ [CREATE_ID_LABEL]: id }, id)).toBe(true);
    expect(matchesCreateId({ [CREATE_ID_LABEL]: "other", [CREATE_SUFFIX_LABEL]: suffix }, id)).toBe(false);
    expect(matchesCreateId({ [CREATE_SUFFIX_LABEL]: suffix }, id)).toBe(true);
    expect(matchesCreateId({ [CREATE_SUFFIX_LABEL]: suffix.toUpperCase() }, id)).toBe(true);
    expect(matchesCreateId({ [CREATE_SUFFIX_LABEL]: "deadbeef" }, id)).toBe(false);
    expect(matchesCreateId({ [CREATE_ID_LABEL]: "" }, "")).toBe(false);
  });

  test("reconcileOrphanCreate destroys matches, handles not_found, marks needsReap on destroy failure, and handles missing/failing list", async () => {
    const ledgerPath = join(tempDir(), "reconcile.db");
    const createId = "reconcile-id-7";
    const suffix = createIdSuffix(createId);
    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const mixed = mockProvider({
        name: "fake",
        machines: [
          { id: "vm-full", state: "running", labels: { [CREATE_ID_LABEL]: createId } },
          { id: "vm-suffix", state: "running", labels: { [CREATE_SUFFIX_LABEL]: suffix } },
          { id: "vm-gone", state: "running", labels: { [CREATE_ID_LABEL]: createId } },
          { id: "vm-fail", state: "running", labels: { [CREATE_ID_LABEL]: createId } },
          { id: "vm-unrelated", state: "running", labels: { [CREATE_ID_LABEL]: "other" } },
        ],
        destroyError: (id) => {
          if (id === "vm-gone") return new ProviderError("gone", "not_found", "fake");
          if (id === "vm-fail") return new Error("destroy boom token=secretval");
          return undefined;
        },
      });
      const reconciled = await reconcileOrphanCreate(mixed.provider, createId, { ledgerPath });
      expect(reconciled).toEqual(["vm-full", "vm-suffix", "vm-gone"]);
      expect(mixed.calls.destroy).toEqual(["vm-full", "vm-suffix"]);
      const active = listActiveSessions(ledgerPath);
      expect(active.find((s) => s.machineId === "vm-fail")?.needsReap).toBe(true);
      expect(active.find((s) => s.machineId === "vm-fail")?.destroyError).not.toContain("secretval");
      expect(stderr.join("")).toContain("WARNING");
      expect(stderr.join("")).toContain("vm-fail");

      // Missing list() returns [].
      const noList = mockProvider({ name: "nolist", omitList: true });
      expect(await reconcileOrphanCreate(noList.provider, createId, { ledgerPath })).toEqual([]);

      // Failing list() logs WARNING and returns [].
      const failList = mockProvider({ name: "faillist", listError: new Error("list down") });
      expect(await reconcileOrphanCreate(failList.provider, createId, { ledgerPath })).toEqual([]);
      expect(stderr.join("")).toContain("list down");
    } finally {
      process.stderr.write = origErr;
    }
  });

  test("acquire reconciles orphans on ambiguous create failures and skips list on definitive errors", async () => {
    const ledgerPath = join(tempDir(), "acq-reconcile.db");
    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      for (const err of [
        new ProviderError("timed out", "timeout", "fake"),
        new ProviderError("unavailable", "unavailable", "fake"),
        new ProviderError("provider err", "provider", "fake"),
        new Error("plain disconnect"),
      ]) {
        const listed: ListedMachine[] = [];
        const destroyed: string[] = [];
        const provider: Provider = {
          name: "fake",
          maxExecMs: 60_000,
          async create(input) {
            listed.push({ id: "orphan-1", state: "running", labels: { ...input.labels } });
            throw err;
          },
          async lookup() { return { id: "x", state: "running" }; },
          async wake() {},
          async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
          async write() {},
          async read() { return new Uint8Array(); },
          async list() { return listed; },
          async destroy(id) { destroyed.push(id); },
        };
        await expect(acquire({ provider }, "run", { ledgerPath })).rejects.toBe(err);
        expect(destroyed).toEqual(["orphan-1"]);
      }

      // Orphan whose destroy fails is marked needsReap while original error is rethrown.
      const stuckListed: ListedMachine[] = [];
      const stuckErr = new ProviderError("lost response", "timeout", "stuckfake");
      const stuckProvider: Provider = {
        name: "stuckfake",
        maxExecMs: 60_000,
        async create(input) {
          stuckListed.push({ id: "orphan-stuck", state: "running", labels: { ...input.labels } });
          throw stuckErr;
        },
        async lookup() { return { id: "x", state: "running" }; },
        async wake() {},
        async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
        async write() {},
        async read() { return new Uint8Array(); },
        async list() { return stuckListed; },
        async destroy() { throw new Error("delete denied"); },
      };
      await expect(acquire({ provider: stuckProvider }, "check", { ledgerPath })).rejects.toBe(stuckErr);
      expect(listActiveSessions(ledgerPath).find((s) => s.machineId === "orphan-stuck")?.needsReap).toBe(true);
      expect(stderr.join("")).toContain("orphan-stuck");

      // Definitive errors (invalid, quota) do not call list().
      for (const code of ["invalid", "quota"] as const) {
        let listCalls = 0;
        const definitiveErr = new ProviderError(`fail ${code}`, code, "fake");
        const provider: Provider = {
          name: "fake",
          maxExecMs: 60_000,
          async create() { throw definitiveErr; },
          async lookup() { return { id: "x", state: "running" }; },
          async wake() {},
          async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
          async write() {},
          async read() { return new Uint8Array(); },
          async list() { listCalls += 1; return []; },
          async destroy() {},
        };
        await expect(acquire({ provider }, "run", { ledgerPath })).rejects.toBe(definitiveErr);
        expect(listCalls).toBe(0);
      }
    } finally {
      process.stderr.write = origErr;
    }
  });

  test("acquire signal aborts cleanly, reconciles already-listed orphans, and destroys late-created VMs", async () => {
    const ledgerPath = join(tempDir(), "acq-abort.db");

    // Pre-aborted signal never invokes provider.create().
    const preAborted = new AbortController();
    preAborted.abort(new Error("already stopped"));
    const unused = mockProvider({ name: "fake" });
    await expect(acquire({ provider: unused.provider }, "run", { ledgerPath, signal: preAborted.signal })).rejects.toThrow(/already stopped/);
    expect(unused.calls.create).toHaveLength(0);

    // Abort during pending create reconciles already-listed orphan immediately and destroys late-resolving VM inside withDisposalDrain.
    const ac = new AbortController();
    let resolveCreate!: (id: string) => void;
    const listed: ListedMachine[] = [];
    const destroyed: string[] = [];
    const lateProvider: Provider = {
      name: "abortfake",
      maxExecMs: 60_000,
      create(input) {
        listed.push({ id: "orphan-early", state: "running", labels: { ...input.labels } });
        return new Promise<string>((resolve) => {
          resolveCreate = resolve;
        });
      },
      async lookup() { return { id: "x", state: "running" }; },
      async wake() {},
      async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
      async write() {},
      async read() { return new Uint8Array(); },
      async list() { return listed; },
      async destroy(id) {
        destroyed.push(id);
        if (id === "late-vm") throw new Error("late destroy failed");
      },
    };
    await expect(
      withDisposalDrain(async () => {
        const pending = acquire({ provider: lateProvider }, "run", { ledgerPath, signal: ac.signal });
        ac.abort(new Error("user cancelled"));
        setTimeout(() => resolveCreate("late-vm"), 10);
        return pending;
      }),
    ).rejects.toThrow(/user cancelled/);
    expect(destroyed).toContain("orphan-early");
    expect(destroyed).toContain("late-vm");
    expect(listActiveSessions(ledgerPath).find((s) => s.machineId === "late-vm")?.needsReap).toBe(true);
  });
});

describe("resolveExpiry", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z");

  test("prefers provider expiresAt, then label expiresAt, then createdAt + lifetimeMinutes", () => {
    expect(
      resolveExpiry(
        {
          createdAt: "2026-12-07T10:00:00.000Z",
          expiresAt: "2026-12-07T11:00:00.000Z",
          labels: { [EXPIRES_AT_LABEL]: "2026-12-07T15:00:00.000Z" },
        },
        now,
      ),
    ).toEqual({
      createdAt: "2026-12-07T10:00:00.000Z",
      expiresAt: "2026-12-07T11:00:00.000Z",
      ageMs: 2 * 3600_000,
      expired: true,
    });

    expect(
      resolveExpiry(
        {
          labels: {
            [CREATED_AT_LABEL]: "2026-12-07T11:30:00.000Z",
            [EXPIRES_AT_LABEL]: "2026-12-07T12:30:00.000Z",
          },
        },
        now,
      ),
    ).toEqual({
      createdAt: "2026-12-07T11:30:00.000Z",
      expiresAt: "2026-12-07T12:30:00.000Z",
      ageMs: 30 * 60_000,
      expired: false,
    });

    expect(
      resolveExpiry(
        {
          createdAt: "2026-12-07T11:00:00.000Z",
          labels: { [LIFETIME_MINUTES_LABEL]: "45" },
        },
        now,
      ),
    ).toEqual({
      createdAt: "2026-12-07T11:00:00.000Z",
      expiresAt: "2026-12-07T11:45:00.000Z",
      ageMs: 60 * 60_000,
      expired: true,
    });
  });

  test("handles missing or malformed timestamps without marking expired", () => {
    expect(resolveExpiry({ labels: { [AGENTHAUL_LABEL]: "run" } }, now)).toEqual({ expired: false });
    expect(resolveExpiry({ createdAt: "not-a-date", expiresAt: "bad", labels: { [LIFETIME_MINUTES_LABEL]: "NaN" } }, now)).toEqual({
      expired: false,
    });
  });
});

describe("reaper", () => {
  const now = new Date("2026-12-07T12:00:00.000Z");

  test("reaps only expired agenthaul-labelled machines by default, ignores unlabelled and active", async () => {
    const { provider, calls } = mockProvider({
      name: "freestyle",
      machines: [
        {
          id: "vm-expired",
          state: "running",
          labels: { agenthaul: "phone" },
          createdAt: "2026-12-07T10:00:00.000Z",
          expiresAt: "2026-12-07T11:00:00.000Z",
        },
        {
          id: "vm-active",
          state: "running",
          labels: { agenthaul: "phone" },
          createdAt: "2026-12-07T11:30:00.000Z",
          expiresAt: "2026-12-07T12:30:00.000Z",
        },
        {
          id: "vm-no-ttl",
          state: "paused",
          labels: { agenthaul: "check" },
          createdAt: "2026-12-07T08:00:00.000Z",
        },
        {
          id: "vm-unrelated",
          state: "running",
          labels: { team: "prod" },
          createdAt: "2026-12-01T00:00:00.000Z",
          expiresAt: "2026-12-02T00:00:00.000Z",
        },
      ],
    });
    const config: AgenthaulConfig = { phone: { machine: { provider, lifetimeMinutes: 60 } } };
    const result = await reap(config, { now });

    expect(result.dryRun).toBe(false);
    expect(result.machines.map((m) => [m.id, m.expired, m.eligible])).toEqual([
      ["vm-expired", true, true],
      ["vm-active", false, false],
      ["vm-no-ttl", false, false],
    ]);
    expect(result.deleted.map((m) => m.id)).toEqual(["vm-expired"]);
    expect(calls.destroy).toEqual(["vm-expired"]);
  });

  test("dryRun lists eligible machines without deleting any", async () => {
    const { provider, calls } = mockProvider({
      name: "freestyle",
      machines: [
        {
          id: "vm-expired",
          state: "running",
          labels: { agenthaul: "phone" },
          createdAt: "2026-12-07T10:00:00.000Z",
          expiresAt: "2026-12-07T11:00:00.000Z",
        },
      ],
    });
    const result = await reap({ phone: { machine: { provider } } }, { dryRun: true, now });
    expect(result.dryRun).toBe(true);
    expect(result.machines.map((m) => [m.id, m.eligible])).toEqual([["vm-expired", true]]);
    expect(result.deleted).toEqual([]);
    expect(calls.destroy).toEqual([]);
  });

  test("--all deletes active and no-ttl agenthaul machines, but never unlabelled or persistent ones", async () => {
    const { provider, calls } = mockProvider({
      name: "instabox",
      machines: [
        {
          id: "m-persist-by-name",
          name: "ci-box",
          state: "running",
          labels: { agenthaul: "check" },
          createdAt: "2026-12-07T08:00:00.000Z",
          expiresAt: "2026-12-07T09:00:00.000Z",
        },
        {
          id: "m-persist-by-id",
          name: "other-box",
          state: "running",
          labels: { agenthaul: "run" },
          createdAt: "2026-12-07T08:00:00.000Z",
          expiresAt: "2026-12-07T09:00:00.000Z",
        },
        {
          id: "m-ephemeral-active",
          name: "agenthaul-123",
          state: "running",
          labels: { agenthaul: "run" },
          createdAt: "2026-12-07T11:50:00.000Z",
          expiresAt: "2026-12-07T12:50:00.000Z",
        },
        {
          id: "m-ephemeral-nottl",
          name: "agenthaul-456",
          state: "paused",
          labels: { agenthaul: "probe" },
        },
        {
          id: "m-unrelated",
          name: "user-vm",
          state: "running",
          labels: {},
        },
      ],
    });
    const config: AgenthaulConfig = {
      check: { machine: { provider, persistent: { name: "ci-box" } }, steps: { a: "true" } },
      run: { machine: { provider, persistent: { id: "m-persist-by-id" } } },
      phone: { machine: { provider } },
    };
    const result = await reap(config, { all: true, now });

    expect(calls.list).toBe(1); // deduplicated across check, run, phone
    expect(result.machines.map((m) => [m.id, m.persistent, m.eligible])).toEqual([
      ["m-persist-by-name", true, false],
      ["m-persist-by-id", true, false],
      ["m-ephemeral-active", false, true],
      ["m-ephemeral-nottl", false, true],
    ]);
    expect(result.deleted.map((m) => m.id)).toEqual(["m-ephemeral-active", "m-ephemeral-nottl"]);
    expect(calls.destroy).toEqual(["m-ephemeral-active", "m-ephemeral-nottl"]);
  });

  test("protects persistent machines referenced by alias via lookup and across separate provider instances", async () => {
    const p1 = mockProvider({
      name: "ssh",
      machines: [
        {
          id: "ubuntu@10.0.0.1:2222",
          name: "ubuntu@10.0.0.1",
          state: "running",
          labels: { agenthaul: "run" },
          expiresAt: "2026-12-07T10:00:00.000Z",
        },
      ],
      lookupMap: { "10.0.0.1": "ubuntu@10.0.0.1:2222" },
    });
    const p2 = mockProvider({
      name: "ssh",
      machines: [
        {
          id: "ubuntu@10.0.0.1:2222",
          name: "ubuntu@10.0.0.1",
          state: "running",
          labels: { agenthaul: "run" },
          expiresAt: "2026-12-07T10:00:00.000Z",
        },
        {
          id: "ubuntu@10.0.0.2:2222",
          name: "ubuntu@10.0.0.2",
          state: "running",
          labels: { agenthaul: "run" },
          expiresAt: "2026-12-07T10:00:00.000Z",
        },
      ],
    });
    const result = await reapSpecs(
      [
        { provider: p1.provider, persistent: { name: "10.0.0.1" } },
        { provider: p2.provider },
      ],
      { all: true, now },
    );

    expect(p1.calls.lookup).toEqual([{ name: "10.0.0.1" }]);
    // Overlapping machine id across p1 and p2 is deduplicated; 10.0.0.1 is protected, 10.0.0.2 is reaped.
    expect(result.machines.map((m) => [m.id, m.persistent, m.eligible])).toEqual([
      ["ubuntu@10.0.0.1:2222", true, false],
      ["ubuntu@10.0.0.2:2222", false, true],
    ]);
    expect(p1.calls.destroy).toEqual([]);
    expect(p2.calls.destroy).toEqual(["ubuntu@10.0.0.2:2222"]);

    // Reversed ordering (ephemeral provider before persistent provider) must still protect 10.0.0.1.
    const rp1 = mockProvider({
      name: "ssh",
      machines: [
        {
          id: "ubuntu@10.0.0.1:2222",
          name: "ubuntu@10.0.0.1",
          state: "running",
          labels: { agenthaul: "run" },
          expiresAt: "2026-12-07T10:00:00.000Z",
        },
      ],
      lookupMap: { "10.0.0.1": "ubuntu@10.0.0.1:2222" },
    });
    const rp2 = mockProvider({
      name: "ssh",
      machines: [
        {
          id: "ubuntu@10.0.0.1:2222",
          name: "ubuntu@10.0.0.1",
          state: "running",
          labels: { agenthaul: "run" },
          expiresAt: "2026-12-07T10:00:00.000Z",
        },
        {
          id: "ubuntu@10.0.0.2:2222",
          name: "ubuntu@10.0.0.2",
          state: "running",
          labels: { agenthaul: "run" },
          expiresAt: "2026-12-07T10:00:00.000Z",
        },
      ],
    });
    const reversed = await reapSpecs(
      [
        { provider: rp2.provider },
        { provider: rp1.provider, persistent: { name: "10.0.0.1" } },
      ],
      { all: true, now },
    );

    expect(rp1.calls.lookup).toEqual([{ name: "10.0.0.1" }]);
    expect(reversed.machines.map((m) => [m.id, m.persistent, m.eligible])).toEqual([
      ["ubuntu@10.0.0.1:2222", true, false],
      ["ubuntu@10.0.0.2:2222", false, true],
    ]);
    expect(rp1.calls.destroy).toEqual([]);
    expect(rp2.calls.destroy).toEqual(["ubuntu@10.0.0.2:2222"]);

    // Overlapping cloud inventories (e.g. two Instabox provider objects sharing credentials) must protect
    // persistent machines referenced by id or name even when the ephemeral spec appears first.
    const sharedInventory = [
      {
        id: "ib-persist-id",
        name: "dev-by-id",
        state: "running" as const,
        labels: { agenthaul: "check" },
        expiresAt: "2026-12-07T10:00:00.000Z",
      },
      {
        id: "ib-persist-name",
        name: "dev-by-name",
        state: "running" as const,
        labels: { agenthaul: "check" },
        expiresAt: "2026-12-07T10:00:00.000Z",
      },
      {
        id: "ib-ephemeral",
        name: "temp-box",
        state: "running" as const,
        labels: { agenthaul: "check" },
        expiresAt: "2026-12-07T10:00:00.000Z",
      },
    ];
    const ibEphemeral = mockProvider({ name: "instabox", machines: sharedInventory });
    const ibPersistById = mockProvider({ name: "instabox", machines: sharedInventory });
    const ibPersistByName = mockProvider({ name: "instabox", machines: sharedInventory });
    const overlapping = await reapSpecs(
      [
        { provider: ibEphemeral.provider, lifetimeMinutes: 30 },
        { provider: ibPersistById.provider, persistent: { id: "ib-persist-id" } },
        { provider: ibPersistByName.provider, persistent: { name: "dev-by-name" } },
      ],
      { all: true, now },
    );
    expect(overlapping.machines.map((m) => [m.id, m.persistent, m.eligible])).toEqual([
      ["ib-persist-id", true, false],
      ["ib-persist-name", true, false],
      ["ib-ephemeral", false, true],
    ]);
    expect(ibEphemeral.calls.destroy).toEqual(["ib-ephemeral"]);
    expect(ibPersistById.calls.destroy).toEqual([]);
    expect(ibPersistByName.calls.destroy).toEqual([]);
  });

  test("records unsupported providers and continues past list/destroy errors", async () => {
    const noList = mockProvider({ name: "custom", omitList: true });
    const brokenList = mockProvider({ name: "broken", listError: new Error("network down") });
    const partialDelete = mockProvider({
      name: "freestyle",
      machines: [
        { id: "vm-fail", state: "running", labels: { agenthaul: "phone" }, expiresAt: "2026-12-07T10:00:00.000Z" },
        { id: "vm-ok", state: "running", labels: { agenthaul: "phone" }, expiresAt: "2026-12-07T10:00:00.000Z" },
      ],
      destroyError: (id) => (id === "vm-fail" ? new Error("boom") : undefined),
    });

    const result = await reapSpecs([{ provider: noList.provider }, { provider: brokenList.provider }, { provider: partialDelete.provider }], { now });
    expect(result.unsupported).toEqual(["custom"]);
    expect(result.deleted.map((m) => m.id)).toEqual(["vm-ok"]);
    expect(result.errors).toEqual([
      { provider: "broken", message: "network down" },
      { provider: "freestyle", id: "vm-fail", message: "boom" },
    ]);
  });

  test("specsFromConfig collects check, run, and phone specs in order", () => {
    const a = mockProvider({ name: "a" }).provider;
    const b = mockProvider({ name: "b" }).provider;
    expect(specsFromConfig({})).toEqual([]);
    expect(
      specsFromConfig({
        check: { machine: { provider: a }, steps: { t: "true" } },
        phone: { machine: { provider: b } },
      }).map((s) => s.provider.name),
    ).toEqual(["a", "b"]);
  });
});

describe("reaper formatting", () => {
  test("formatDuration and formatReapTable", () => {
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(12 * 60_000)).toBe("12m");
    expect(formatDuration(90 * 60_000)).toBe("1h30m");
    expect(formatDuration(2 * 3600_000)).toBe("2h");
    expect(formatDuration(26 * 3600_000)).toBe("1d2h");

    const now = new Date("2026-12-07T12:00:00.000Z");
    const table = formatReapTable(
      [
        {
          provider: "freestyle",
          id: "vm-1",
          purpose: "phone",
          state: "running",
          labels: { agenthaul: "phone" },
          createdAt: "2026-12-07T10:00:00.000Z",
          expiresAt: "2026-12-07T11:55:00.000Z",
          ageMs: 2 * 3600_000,
          expired: true,
          persistent: false,
          eligible: true,
        },
        {
          provider: "instabox",
          id: "m-2",
          purpose: "run",
          state: "paused",
          labels: { agenthaul: "run" },
          createdAt: "2026-12-07T11:48:00.000Z",
          expiresAt: "2026-12-07T12:48:00.000Z",
          ageMs: 12 * 60_000,
          expired: false,
          persistent: false,
          eligible: false,
        },
      ],
      { now },
    );
    const lines = table.split("\n");
    expect(lines[0]).toContain("PROVIDER");
    expect(lines[1]).toContain("vm-1");
    expect(lines[1]).toContain("-5m");
    expect(lines[1]).toContain("expired");
    expect(lines[2]).toContain("m-2");
    expect(lines[2]).toContain("+48m");
    expect(lines[2]).toContain("active");
    expect(formatReapTable([])).toBe("");
  });
});

describe("cli reap", () => {
  test("parses reap boolean flags", () => {
    const p = parseArgs(["reap", "--dry-run", "--list", "--all", "--json"]);
    expect(p.positional).toEqual(["reap"]);
    expect(p.flags.get("dry-run")).toEqual(["true"]);
    expect(p.flags.get("list")).toEqual(["true"]);
    expect(p.flags.get("all")).toEqual(["true"]);
    expect(p.flags.get("json")).toEqual(["true"]);
  });

  test("executes reap --list, --dry-run --json, reap, and reap --all with stdout/stderr separation", async () => {
    const dir = gitRepo({ "README.md": "x" });
    const cfgPath = join(dir, "agenthaul.config.mjs");
    // Stateful fake provider loaded by the CLI via ESM config.
    writeFileSync(
      cfgPath,
      `
const machines = [
  { id: "vm-exp", state: "running", labels: { agenthaul: "phone" }, createdAt: "2020-01-01T00:00:00.000Z", expiresAt: "2020-01-01T01:00:00.000Z" },
  { id: "vm-live", state: "running", labels: { agenthaul: "phone" }, createdAt: "2099-01-01T00:00:00.000Z", expiresAt: "2099-01-01T01:00:00.000Z" },
  { id: "vm-persist", name: "keep-me", state: "running", labels: { agenthaul: "check" }, createdAt: "2020-01-01T00:00:00.000Z", expiresAt: "2020-01-01T01:00:00.000Z" },
];
const provider = {
  name: "fake",
  maxExecMs: 60000,
  async create() { return "x"; },
  async lookup() { return { id: "vm-persist", state: "running" }; },
  async wake() {},
  async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
  async write() {},
  async read() { return new Uint8Array(); },
  async list() { return [...machines]; },
  async destroy(id) {
    const i = machines.findIndex((m) => m.id === id);
    if (i >= 0) machines.splice(i, 1);
  },
};
export default {
  check: { machine: { provider, persistent: { name: "keep-me" } }, steps: { ok: "true" } },
  phone: { machine: { provider, lifetimeMinutes: 60 } },
};
`,
    );

    const runCli = async (argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stderr.write;
      try {
        const code = await main(["--config", cfgPath, ...argv]);
        return { code, stdout, stderr };
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    };

    const prevDiscover = process.env.AGENTHAUL_REAP_DISCOVER;
    process.env.AGENTHAUL_REAP_DISCOVER = "0";
    try {
      const listRes = await runCli(["reap", "--list"]);
      expect(listRes.code).toBe(0);
      expect(listRes.stdout).toContain("vm-exp");
      expect(listRes.stdout).toContain("vm-live");
      expect(listRes.stdout).toContain("persistent");
      expect(listRes.stderr).toContain("Found 3 agenthaul machine(s)");

      const dryJson = await runCli(["reap", "--dry-run", "--json"]);
      expect(dryJson.code).toBe(0);
      const parsedDry = JSON.parse(dryJson.stdout) as { dryRun: boolean; deleted: unknown[]; machines: { id: string }[] };
      expect(parsedDry.dryRun).toBe(true);
      expect(parsedDry.deleted).toEqual([]);
      expect(parsedDry.machines.map((m) => m.id)).toEqual(["vm-exp", "vm-live", "vm-persist"]);

      const reapRes = await runCli(["reap", "--json"]);
      expect(reapRes.code).toBe(0);
      const parsedReap = JSON.parse(reapRes.stdout) as { deleted: { id: string }[] };
      expect(parsedReap.deleted.map((m) => m.id)).toEqual(["vm-exp"]);
      expect(reapRes.stderr).toContain("Reaping fake vm-exp");

      const allRes = await runCli(["reap", "--all", "--json"]);
      expect(allRes.code).toBe(0);
      const parsedAll = JSON.parse(allRes.stdout) as { deleted: { id: string }[]; machines: { id: string; persistent: boolean }[] };
      expect(parsedAll.deleted.map((m) => m.id)).toEqual(["vm-live"]);
      expect(parsedAll.machines.find((m) => m.id === "vm-persist")?.persistent).toBe(true);
    } finally {
      if (prevDiscover === undefined) delete process.env.AGENTHAUL_REAP_DISCOVER;
      else process.env.AGENTHAUL_REAP_DISCOVER = prevDiscover;
    }
  });

  test("CLI reap --list reports stale local session markers and reap prunes them", async () => {
    const dir = gitRepo({ "README.md": "x" });
    const ledgerPath = join(tempDir(), "usage.jsonl");
    const cfgPath = join(dir, "agenthaul.config.mjs");
    writeFileSync(
      cfgPath,
      `
const provider = {
  name: "fake",
  maxExecMs: 60000,
  async create() { return "x"; },
  async lookup() { return { id: "x", state: "running" }; },
  async wake() {},
  async exec() { return { code: 0, stdout: "", stderr: "", timedOut: false }; },
  async write() {},
  async read() { return new Uint8Array(); },
  async list() { return []; },
  async destroy() {},
};
export default {
  phone: { machine: { provider, lifetimeMinutes: 60 } },
  usage: { ledgerPath: ${JSON.stringify(ledgerPath)} },
};
`,
    );

    registerActiveSession({
      sessionId: "stale-cli-1",
      provider: "fake",
      machineId: "vm-vanished",
      purpose: "phone",
      mode: "ephemeral",
      startedAt: "2026-12-10T10:00:00.000Z",
      expiresAt: "2026-12-10T11:00:00.000Z",
      ledgerPath,
    });

    const runCli = async (argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stderr.write;
      try {
        const code = await main(["--config", cfgPath, ...argv]);
        return { code, stdout, stderr };
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    };

    const prevDiscover = process.env.AGENTHAUL_REAP_DISCOVER;
    process.env.AGENTHAUL_REAP_DISCOVER = "0";
    try {
      const listRes = await runCli(["reap", "--list"]);
      expect(listRes.code).toBe(0);
      expect(listRes.stderr).toContain("Found 1 stale local session marker(s)");
      expect(listActiveSessions(ledgerPath)).toHaveLength(1);

      const pruneRes = await runCli(["reap"]);
      expect(pruneRes.code).toBe(0);
      expect(pruneRes.stderr).toContain("Pruned 1 stale local session marker(s)");
      expect(listActiveSessions(ledgerPath)).toHaveLength(0);
    } finally {
      if (prevDiscover === undefined) delete process.env.AGENTHAUL_REAP_DISCOVER;
      else process.env.AGENTHAUL_REAP_DISCOVER = prevDiscover;
    }
  });

  test("agenthaul reap runs outside any git repo or config and respects AGENTHAUL_REAP_DISCOVER=0", async () => {
    const outsideDir = tempDir("agenthaul-reap-norepo-");
    const prevCwd = process.cwd();
    const prevDiscover = process.env.AGENTHAUL_REAP_DISCOVER;
    let stderr = "";
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    process.env.AGENTHAUL_REAP_DISCOVER = "0";
    process.chdir(outsideDir);
    try {
      const code = await main(["reap"]);
      expect(code).toBe(0);
      expect(stderr).toContain("No expired agenthaul machines to reap.");
    } finally {
      process.chdir(prevCwd);
      process.stderr.write = origErr;
      if (prevDiscover === undefined) delete process.env.AGENTHAUL_REAP_DISCOVER;
      else process.env.AGENTHAUL_REAP_DISCOVER = prevDiscover;
    }
  });

  test("pre-flight autoReapIfNeeded makes 0 list calls when ledger is clean and reaps needsReap sessions before check/run", async () => {
    const dir = gitRepo({ "README.md": "x" });
    const ledgerPath = join(tempDir(), "auto-reap.db");
    const cfgPath = join(dir, "agenthaul.config.mjs");
    const statePath = join(tempDir(), "state.json");
    writeFileSync(statePath, JSON.stringify({ listCalls: 0, destroyed: [] }));
    writeFileSync(
      cfgPath,
      `
import { readFileSync, writeFileSync } from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const readState = () => JSON.parse(readFileSync(statePath, "utf8"));
const writeState = (s) => writeFileSync(statePath, JSON.stringify(s));
const provider = {
  name: "autofake",
  maxExecMs: 60000,
  async create() { return "vm-new"; },
  async lookup() { return { id: "vm-new", state: "running" }; },
  async wake() {},
  async exec(_id, script) {
    if (script.includes("AGENTHAUL-JOB")) {
      return { code: 0, stdout: "AGENTHAUL-JOB 0 0 0 0\\n\\n", stderr: "", timedOut: false };
    }
    if (script.includes('printf %s "$HOME"')) {
      return { code: 0, stdout: ${JSON.stringify(tempDir())}, stderr: "", timedOut: false };
    }
    return { code: 0, stdout: "0\\n", stderr: "", timedOut: false };
  },
  async write() {},
  async read() { return new Uint8Array(); },
  async list() {
    const s = readState();
    s.listCalls += 1;
    writeState(s);
    if (s.destroyed.includes("vm-stuck")) return [];
    return [{ id: "vm-stuck", state: "running", labels: { agenthaul: "check" }, expiresAt: "2099-01-01T00:00:00.000Z" }];
  },
  async destroy(id) {
    const s = readState();
    s.destroyed.push(id);
    writeState(s);
  },
};
export default {
  check: { machine: { provider }, steps: { ok: "true" } },
  run: { machine: { provider } },
  usage: { ledgerPath: ${JSON.stringify(ledgerPath)} },
};
`,
    );

    const prevCwd = process.cwd();
    const prevDiscover = process.env.AGENTHAUL_REAP_DISCOVER;
    const prevAuto = process.env.AGENTHAUL_AUTO_REAP;
    process.env.AGENTHAUL_REAP_DISCOVER = "0";
    delete process.env.AGENTHAUL_AUTO_REAP;
    process.chdir(dir);
    const readState = () => JSON.parse(readFileSync(statePath, "utf8")) as { listCalls: number; destroyed: string[] };
    try {
      // Clean ledger -> 0 list calls during pre-flight.
      const cleanCode = await main(["--config", cfgPath, "run", "--", "true"]);
      expect(cleanCode).toBe(0);
      expect(readState().listCalls).toBe(0);

      // Mark an unexpired session as needsReap -> pre-flight reaps vm-stuck before check.
      registerActiveSession({
        sessionId: "sess-stuck",
        provider: "autofake",
        machineId: "vm-stuck",
        purpose: "check",
        mode: "ephemeral",
        startedAt: "2026-12-10T10:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        ledgerPath,
      });
      markActiveSessionNeedsReap("autofake", "vm-stuck", "destroy timed out", ledgerPath);

      const reapCode = await main(["--config", cfgPath, "check"]);
      expect(reapCode).toBe(0);
      expect(readState().listCalls).toBe(1);
      expect(readState().destroyed).toContain("vm-stuck");
      expect(listActiveSessions(ledgerPath).some((s) => s.machineId === "vm-stuck")).toBe(false);
    } finally {
      process.chdir(prevCwd);
      if (prevDiscover === undefined) delete process.env.AGENTHAUL_REAP_DISCOVER;
      else process.env.AGENTHAUL_REAP_DISCOVER = prevDiscover;
      if (prevAuto === undefined) delete process.env.AGENTHAUL_AUTO_REAP;
      else process.env.AGENTHAUL_AUTO_REAP = prevAuto;
    }
  });
});

describe("destroyEphemeral, needsReap, discovery, and periodic reap", () => {
  test("destroyEphemeral handles ok, not_found, and marks needsReap with loud warning on real errors", async () => {
    const ledgerPath = join(tempDir(), "destroy-eph.db");
    const stderr: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const okProv = mockProvider({ name: "fake" }).provider;
      const mOk = await acquire({ provider: okProv }, "check", { ledgerPath });
      expect(await destroyEphemeral(mOk, "check")).toEqual({ ok: true });

      const goneProv = mockProvider({
        name: "fake",
        destroyError: () => new ProviderError("gone", "not_found", "fake"),
      }).provider;
      const mGone = new Machine(goneProv, "vm-gone", true, { ledgerPath });
      expect(await destroyEphemeral(mGone, "check")).toEqual({ ok: true });

      const failProv = mockProvider({
        name: "fake",
        destroyError: () => new Error("api down with token=supersecret"),
      }).provider;
      const mFail = await acquire({ provider: failProv }, "run", { ledgerPath });
      const res = await destroyEphemeral(mFail, "run", ledgerPath);
      expect(res.ok).toBe(false);
      const output = stderr.join("");
      expect(output).toContain("WARNING");
      expect(output).toContain("fake");
      expect(output).toContain(mFail.id);
      expect(output).toContain("agenthaul reap");
      const active = listActiveSessions(ledgerPath);
      expect(active).toHaveLength(1);
      expect(active[0]?.needsReap).toBe(true);
      expect(active[0]?.destroyError).not.toContain("supersecret");
    } finally {
      process.stderr.write = origErr;
    }
  });

  test("runCheck and runRemote derive ephemeral lifetime, fail on destroy error after success, and preserve primary error", async () => {
    const root = gitRepo({ "README.md": "x" });
    const home = tempDir();
    const ledgerPath = join(tempDir(), "preset-destroy.db");
    const makePresetProvider = (opts: { failExec?: boolean; failDestroy?: boolean }) => {
      const created: CreateInput[] = [];
      const provider: Provider = {
        name: "presetfake",
        maxExecMs: 60_000,
        async create(input) {
          created.push(input);
          return `vm-${created.length}`;
        },
        async lookup({ id }) {
          return { id: id ?? "vm-1", state: "running" };
        },
        async wake() {},
        async exec(_id, script) {
          if (opts.failExec && script.includes('mkdir -p "$HOME/.agenthaul/jobs"')) {
            return { code: 1, stdout: "", stderr: "primary exec boom", timedOut: false };
          }
          if (script.includes("AGENTHAUL-JOB")) {
            return { code: 0, stdout: "AGENTHAUL-JOB 0 0 0 0\n\n", stderr: "", timedOut: false };
          }
          if (script.includes('printf %s "$HOME"')) {
            return { code: 0, stdout: home, stderr: "", timedOut: false };
          }
          if (script.includes("tar -xzf")) {
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          }
          return { code: 0, stdout: "0\n", stderr: "", timedOut: false };
        },
        async write() {},
        async read() {
          return new Uint8Array();
        },
        async destroy() {
          if (opts.failDestroy) throw new Error("destroy boom");
        },
      };
      return { provider, created };
    };

    const { withUsageLedger } = await import("../src/core/usage.js");
    await withUsageLedger(ledgerPath, async () => {
      const okCheck = makePresetProvider({ failDestroy: true });
      await expect(
        runCheck({ machine: { provider: okCheck.provider }, steps: { a: "true" }, timeoutMinutes: 10 }, makeCtx(root), [], { logsDir: tempDir() }),
      ).rejects.toThrow(/destroy boom/);
      expect(okCheck.created[0]?.lifetimeMinutes).toBe(30); // max(10 + 15, 30)
      expect(listActiveSessions(ledgerPath).find((s) => s.machineId === "vm-1")?.needsReap).toBe(true);

      const okRun = makePresetProvider({ failDestroy: true });
      await expect(
        runRemote({ provider: okRun.provider }, makeCtx(root), { command: "true", timeoutMinutes: 25 }),
      ).rejects.toThrow(/destroy boom/);
      expect(okRun.created[0]?.lifetimeMinutes).toBe(40); // max(25 + 15, 30)

      const bothFailCheck = makePresetProvider({ failExec: true, failDestroy: true });
      await expect(
        runCheck({ machine: { provider: bothFailCheck.provider }, steps: { a: "true" } }, makeCtx(root), [], { logsDir: tempDir() }),
      ).rejects.toThrow(/primary exec boom/);

      const bothFailRun = makePresetProvider({ failExec: true, failDestroy: true });
      await expect(
        runRemote({ provider: bothFailRun.provider }, makeCtx(root), { command: "true" }),
      ).rejects.toThrow(/primary exec boom/);
    });
  });

  test("reapSpecs immediately reaps needsReap machines before expiry and sweeps extraProviders with deduplication and protect", async () => {
    const ledgerPath = join(tempDir(), "needs-reap.db");
    const now = new Date("2026-12-07T12:00:00.000Z");
    const primary = mockProvider({
      name: "freestyle",
      machines: [
        { id: "vm-needs", state: "running", labels: { agenthaul: "check" }, expiresAt: "2099-01-01T00:00:00.000Z" },
        { id: "vm-persist", state: "running", labels: { agenthaul: "check" }, expiresAt: "2099-01-01T00:00:00.000Z" },
        { id: "vm-unlabelled", state: "running", labels: { team: "prod" } },
      ],
    });
    const dupFreestyle = mockProvider({ name: "freestyle", machines: [] });
    const extraInstabox = mockProvider({
      name: "instabox",
      machines: [
        { id: "ib-exp", state: "running", labels: { agenthaul: "run" }, expiresAt: "2026-12-07T11:00:00.000Z" },
      ],
    });

    registerActiveSession({
      sessionId: "s-needs",
      provider: "freestyle",
      machineId: "vm-needs",
      purpose: "check",
      mode: "ephemeral",
      startedAt: "2026-12-07T11:55:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      ledgerPath,
    });
    markActiveSessionNeedsReap("freestyle", "vm-needs", "destroy failed", ledgerPath);
    markActiveSessionNeedsReap("freestyle", "vm-persist", "should stay protected", ledgerPath);

    const res = await reapSpecs(
      [{ provider: primary.provider, persistent: { id: "vm-persist" } }],
      { now, ledgerPath, extraProviders: [primary.provider, dupFreestyle.provider, extraInstabox.provider] },
    );
    expect(dupFreestyle.calls.list).toBe(0);
    expect(res.deleted.map((m) => `${m.provider}:${m.id}`)).toEqual(["freestyle:vm-needs", "instabox:ib-exp"]);
    expect(res.machines.find((m) => m.id === "vm-needs")?.needsReap).toBe(true);
    expect(res.machines.find((m) => m.id === "vm-persist")?.persistent).toBe(true);
    expect(formatReapTable(res.machines)).toContain("needs-reap");
  });

  test("discoverKnownProviders inspects env, existingNames, partial Modal creds, local profiles, and missing optional SDKs", async () => {
    const ledgerPath = join(tempDir(), "discover.db");
    const fakeHome = tempDir("agenthaul-home-");
    writeFileSync(join(fakeHome, ".modal.toml"), "[default]\n");
    const ghDir = join(fakeHome, ".config", "gh");
    mkdirSync(ghDir, { recursive: true });
    writeFileSync(join(ghDir, "hosts.yml"), "github.com:\n");

    const envMap: Record<string, string> = {
      INSTABOX_API_KEY: "ib-key",
      FREESTYLE_API_KEY: "fs-key",
      MODAL_TOKEN_ID: "only-id",
      GH_TOKEN: "gh-tok",
      HOME: fakeHome,
    };
    const missingSdkErr = Object.assign(new Error("Cannot find package 'freestyle'"), { code: "ERR_MODULE_NOT_FOUND" });
    const discovered = await discoverKnownProviders({
      existingNames: new Set(["instabox"]),
      env: (k) => envMap[k],
      ledgerPath,
      importers: {
        instabox: async () => mockProvider({ name: "instabox" }).provider,
        freestyle: async () => {
          throw missingSdkErr;
        },
        modal: async () => mockProvider({ name: "modal" }).provider,
        codespaces: async () => mockProvider({ name: "codespaces" }).provider,
      },
    });
    // instabox excluded via existingNames; freestyle skipped cleanly (missing SDK); modal ignored (partial creds + no active session).
    expect(discovered.map((p) => p.name)).toEqual(["codespaces"]);

    // With an active modal session and ~/.modal.toml present (no env tokens), modal is discovered.
    registerActiveSession({
      sessionId: "s-modal",
      provider: "modal",
      machineId: "sb-1",
      purpose: "check",
      mode: "ephemeral",
      startedAt: "2026-12-07T10:00:00.000Z",
      ledgerPath,
    });
    const withLedger = await discoverKnownProviders({
      env: (k) => (k === "HOME" ? fakeHome : undefined),
      ledgerPath,
      importers: {
        modal: async () => mockProvider({ name: "modal" }).provider,
        codespaces: async () => mockProvider({ name: "codespaces" }).provider,
      },
    });
    expect(withLedger.map((p) => p.name)).toEqual(["modal"]);
  });

  test("startPeriodicReap runs startup sweep asynchronously, guards overlap, stops cleanly, and no-ops for intervalMs <= 0", async () => {
    const emptyRes = { machines: [], deleted: [], staleSessions: [], prunedSessions: [], unsupported: [], errors: [], dryRun: false };
    let noopCalls = 0;
    const noop = startPeriodicReap(async () => {
      noopCalls += 1;
      return emptyRes;
    }, 0);
    await Bun.sleep(20);
    noop.stop();
    expect(noopCalls).toBe(0);

    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const handle = startPeriodicReap(async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(60);
      active -= 1;
      return emptyRes;
    }, 20);
    expect(calls).toBe(0); // non-blocking startup sweep
    await Bun.sleep(110);
    handle.stop();
    const callsAtStop = calls;
    expect(callsAtStop).toBeGreaterThanOrEqual(1);
    expect(maxActive).toBe(1);
    await Bun.sleep(100);
    expect(calls).toBe(callsAtStop);
  });
});
