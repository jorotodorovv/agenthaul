import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  acquire,
  AGENTHAUL_LABEL,
  CREATED_AT_LABEL,
  ephemeralLabels,
  EXPIRES_AT_LABEL,
  LIFETIME_MINUTES_LABEL,
} from "../src/core/machine.js";
import { ProviderError, type CreateInput, type ListedMachine, type Provider } from "../src/core/provider.js";
import { formatDuration, formatReapTable, reap, reapSpecs, resolveExpiry, specsFromConfig } from "../src/core/reaper.js";
import { listActiveSessions, registerActiveSession } from "../src/core/usage.js";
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
    expect(calls.create[1]!.labels[EXPIRES_AT_LABEL]).toBeUndefined();
    expect(calls.create[1]!.labels[LIFETIME_MINUTES_LABEL]).toBeUndefined();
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
    const p = parseArgs(["reap", "--dry-run", "--list", "--all", "--json"], ["dry-run", "list", "all", "json"]);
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

    const listRes = await runCli(["reap", "--list"]);
    expect(listRes.code).toBe(0);
    expect(listRes.stderr).toContain("Found 1 stale local session marker(s)");
    expect(listActiveSessions(ledgerPath)).toHaveLength(1);

    const pruneRes = await runCli(["reap"]);
    expect(pruneRes.code).toBe(0);
    expect(pruneRes.stderr).toContain("Pruned 1 stale local session marker(s)");
    expect(listActiveSessions(ledgerPath)).toHaveLength(0);
  });
});
