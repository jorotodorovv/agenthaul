import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { validateConfig, validateConfigCapabilities } from "../src/index.js";
import { queueDepthScript } from "../src/core/lease.js";
import { acquire, AGENTHAUL_LABEL, CREATED_AT_LABEL, EXPIRES_AT_LABEL, type MachineSpec } from "../src/core/machine.js";
import { ProviderError, type ListedMachine, type Provider, type ProviderCapabilities, type ProviderErrorCode } from "../src/core/provider.js";
import { reap, specsFromConfig } from "../src/core/reaper.js";
import {
  isFallbackError,
  matchesCapabilities,
  normalizeMachineSpecs,
  routeSpecs,
  type FallbackEvent,
} from "../src/core/routing.js";
import { observer } from "../src/core/telemetry.js";
import { resolveSdk } from "../src/resolve-sdk.js";
import * as sdk from "../src/shared/sdk/index.js";
import { tempDir } from "./helpers.js";

const testLedger = () => join(tempDir(), "usage.db");

function makeProvider(
  name: string,
  options: {
    capabilities?: ProviderCapabilities;
    create?: Provider["create"];
    lookup?: Provider["lookup"];
    wake?: Provider["wake"];
    exec?: Provider["exec"];
    list?: Provider["list"];
    destroy?: Provider["destroy"];
  } = {},
): Provider {
  return {
    name,
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    maxExecMs: 60_000,
    create: options.create ?? (async () => `${name}-vm-1`),
    lookup: options.lookup ?? (async (ref) => ({ id: ref.id ?? ref.name ?? `${name}-box`, state: "running" })),
    wake: options.wake ?? (async () => {}),
    exec: options.exec ?? (async () => ({ code: 0, stdout: "", stderr: "", timedOut: false })),
    write: async () => {},
    read: async () => new Uint8Array(),
    destroy: options.destroy ?? (async () => {}),
    ...(options.list ? { list: options.list } : {}),
  };
}

describe("capability routing", () => {
  const freestyleSpec: MachineSpec = { provider: makeProvider("freestyle"), lifetimeMinutes: 30 };
  const instaboxSpec: MachineSpec = { provider: makeProvider("instabox"), persistent: { name: "dev" } };
  const modalSpec: MachineSpec = { provider: makeProvider("modal"), lifetimeMinutes: 30 };
  const sshSpec: MachineSpec = { provider: makeProvider("ssh"), persistent: { name: "box" } };
  const boatLikeSpec: MachineSpec = {
    provider: makeProvider("boat", {
      capabilities: {
        kvm: true,
        gpu: false,
        macos: false,
        persistent: true,
        snapshots: true,
        regions: false,
        pause: "stop",
        os: "linux",
      },
    }),
    lifetimeMinutes: 30,
  };

  test("matchesCapabilities filters on explicit provider capabilities and unknown policy", () => {
    expect(matchesCapabilities(freestyleSpec.provider, { kvm: true, snapshots: true })).toBe(true);
    expect(matchesCapabilities(instaboxSpec.provider, { kvm: true })).toBe(false);
    expect(matchesCapabilities(modalSpec.provider, { gpu: true })).toBe(true);
    expect(matchesCapabilities(boatLikeSpec.provider, { kvm: true, snapshots: true, os: "linux" })).toBe(true);
    expect(matchesCapabilities(boatLikeSpec.provider, { pause: ["suspend", "stop"] })).toBe(true);
    expect(matchesCapabilities(boatLikeSpec.provider, { pause: "suspend" })).toBe(false);

    // SSH has host-dependent ("unknown") KVM: allowed by default, excluded with unknown: "exclude".
    expect(matchesCapabilities(sshSpec.provider, { kvm: true })).toBe(true);
    expect(matchesCapabilities(sshSpec.provider, { kvm: true, unknown: "exclude" })).toBe(false);
  });

  test("routeSpecs filters by capability requirements without mutating input", () => {
    const input = [instaboxSpec, modalSpec, freestyleSpec, boatLikeSpec, sshSpec];
    const snapshot = [...input];

    const kvmStrict = routeSpecs(input, { require: { kvm: true, unknown: "exclude" } });
    expect(kvmStrict.map((s) => s.provider.name)).toEqual(["freestyle", "boat"]);
    expect(input).toEqual(snapshot);
  });

  test("routeSpecs stably prefers persistent specs and supports custom rank", () => {
    const input = [modalSpec, instaboxSpec, freestyleSpec, sshSpec];
    const persistentFirst = routeSpecs(input, { preferPersistent: true });
    expect(persistentFirst.map((s) => s.provider.name)).toEqual(["instabox", "ssh", "modal", "freestyle"]);

    const customRanked = routeSpecs(input, {
      rank: (a, b) => a.provider.name.localeCompare(b.provider.name),
    });
    expect(customRanked.map((s) => s.provider.name)).toEqual(["freestyle", "instabox", "modal", "ssh"]);
  });

  test("normalizeMachineSpecs wraps single spec and rejects empty array", () => {
    expect(normalizeMachineSpecs(freestyleSpec)).toEqual([freestyleSpec]);
    expect(normalizeMachineSpecs([instaboxSpec, freestyleSpec])).toEqual([instaboxSpec, freestyleSpec]);
    expect(() => normalizeMachineSpecs([])).toThrow("at least one spec");
  });
});

describe("provider fallback acquisition", () => {
  test("falls back in order on quota and unavailable errors and logs to stderr", async () => {
    const calls: string[] = [];
    const events: FallbackEvent[] = [];
    const primary: MachineSpec = {
      provider: makeProvider("primary", {
        create: async () => {
          calls.push("primary");
          throw new ProviderError("Monthly free quota exhausted", "quota", "primary");
        },
      }),
      lifetimeMinutes: 30,
    };
    const secondary: MachineSpec = {
      provider: makeProvider("secondary", {
        create: async () => {
          calls.push("secondary");
          throw new ProviderError("Control plane 503", "unavailable", "secondary");
        },
      }),
      lifetimeMinutes: 30,
    };
    const tertiary: MachineSpec = {
      provider: makeProvider("tertiary", {
        create: async () => {
          calls.push("tertiary");
          return "tertiary-vm-9";
        },
      }),
      lifetimeMinutes: 30,
    };

    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const machine = await acquire([primary, secondary, tertiary], "check", {
        ledgerPath: testLedger(),
        onFallback: (event) => events.push(event),
      });
      try {
        expect(machine.provider.name).toBe("tertiary");
        expect(machine.id).toBe("tertiary-vm-9");
        expect(machine.spec).toBe(tertiary);
        expect(calls).toEqual(["primary", "secondary", "tertiary"]);
        expect(events.map((e) => `${e.from.provider.name}->${e.to.provider.name}:${e.reason}`)).toEqual([
          "primary->secondary:quota",
          "secondary->tertiary:unavailable",
        ]);
        const stderr = stderrChunks.join("");
        expect(stderr).toContain("Fallback from primary (quota); trying secondary");
        expect(stderr).toContain("Fallback from secondary (unavailable); trying tertiary");
        // Raw provider response text must not be copied into default stderr diagnostics.
        expect(stderr).not.toContain("Monthly free quota exhausted");
        expect(stderr).not.toContain("Control plane 503");
      } finally {
        await machine.destroy();
      }
    } finally {
      process.stderr.write = origWrite;
    }
  });

  test("fails fast on non-fallback errors (invalid, unsupported, not_found, plain Error)", async () => {
    const nonFallbackCodes: ProviderErrorCode[] = ["invalid", "unsupported", "not_found", "timeout", "provider"];
    for (const code of nonFallbackCodes) {
      let secondaryCalled = false;
      const primary: MachineSpec = {
        provider: makeProvider("primary", {
          create: async () => {
            throw new ProviderError(`boom ${code}`, code, "primary");
          },
        }),
      };
      const secondary: MachineSpec = {
        provider: makeProvider("secondary", {
          create: async () => {
            secondaryCalled = true;
            return "sec-1";
          },
        }),
      };

      await expect(acquire([primary, secondary], "check", { ledgerPath: testLedger() })).rejects.toThrow(`boom ${code}`);
      expect(secondaryCalled).toBe(false);
    }

    expect(isFallbackError(new ProviderError("limit", "quota", "p"))).toBe(true);
    expect(isFallbackError(new ProviderError("down", "unavailable", "p"))).toBe(true);
    expect(isFallbackError(new ProviderError("bad", "invalid", "p"))).toBe(false);
    expect(isFallbackError(new Error("generic"))).toBe(false);
  });

  test("spills over when persistent machine queue depth exceeds maxQueueDepth", async () => {
    const events: FallbackEvent[] = [];
    const primary: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async () => ({ code: 0, stdout: "3\n", stderr: "", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 1,
    };
    const fallback: MachineSpec = {
      provider: makeProvider("modal", {
        create: async () => "modal-ephemeral-1",
      }),
      lifetimeMinutes: 20,
    };

    const machine = await acquire([primary, fallback], "check", {
      ledgerPath: testLedger(),
      queueName: "machine",
      onFallback: (event) => events.push(event),
    });
    try {
      expect(machine.provider.name).toBe("modal");
      expect(machine.owned).toBe(true);
      expect(machine.spec).toBe(fallback);
      expect(events).toHaveLength(1);
      expect(events[0]?.reason).toBe("queue_depth");
      expect(events[0]?.queueDepth).toBe(3);
    } finally {
      await machine.destroy();
    }

    // Direct acquire() callers omitting queueName default to MACHINE_QUEUE ("machine") when maxQueueDepth is set.
    const defaultQueueEvents: FallbackEvent[] = [];
    let inspectedScript = "";
    const defaultPrimary: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async (_id, script) => {
          inspectedScript = script;
          return { code: 0, stdout: "4\n", stderr: "", timedOut: false };
        },
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 1,
    };
    const defaultMachine = await acquire([defaultPrimary, fallback], "check", {
      ledgerPath: testLedger(),
      onFallback: (event) => defaultQueueEvents.push(event),
    });
    try {
      expect(defaultMachine.provider.name).toBe("modal");
      expect(inspectedScript).toContain(queueDepthScript("machine"));
      expect(defaultQueueEvents).toHaveLength(1);
      expect(defaultQueueEvents[0]?.reason).toBe("queue_depth");
      expect(defaultQueueEvents[0]?.queueDepth).toBe(4);
    } finally {
      await defaultMachine.destroy();
    }
  });

  test("keeps persistent machine when queue depth is within maxQueueDepth or no fallback exists", async () => {
    const primary: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async () => ({ code: 0, stdout: "1\n", stderr: "", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 1,
    };
    const fallback: MachineSpec = {
      provider: makeProvider("modal"),
      lifetimeMinutes: 20,
    };

    const ledgerPath = testLedger();
    const m1 = await acquire([primary, fallback], "check", { ledgerPath, queueName: "machine" });
    try {
      expect(m1.provider.name).toBe("instabox");
      expect(m1.owned).toBe(false);
      expect(m1.spec).toBe(primary);
    } finally {
      await m1.close();
    }

    // Even if depth exceeds maxQueueDepth, the last candidate is kept rather than failing.
    const busyOnly: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async () => ({ code: 0, stdout: "5\n", stderr: "", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 0,
    };
    const m2 = await acquire([busyOnly], "check", { ledgerPath, queueName: "machine" });
    try {
      expect(m2.provider.name).toBe("instabox");
    } finally {
      await m2.close();
    }
  });

  test("queueDepthScript quotes the queue name safely", () => {
    const script = queueDepthScript("machine");
    expect(script).toContain("$HOME/.agenthaul/lease/");
    expect(script).toContain("flock 9");
    expect(script).toContain("echo $((held + waiting))");
  });

  test("falls back when queueDepth throws an eligible ProviderError and fails fast on non-eligible errors", async () => {
    const events: FallbackEvent[] = [];
    const primary: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async () => {
          throw new ProviderError("503 upstream", "unavailable", "instabox");
        },
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 1,
    };
    const fallback: MachineSpec = {
      provider: makeProvider("modal", {
        create: async () => "modal-fb-1",
      }),
      lifetimeMinutes: 20,
    };

    const ledgerPath = testLedger();
    const machine = await acquire([primary, fallback], "check", {
      ledgerPath,
      queueName: "machine",
      onFallback: (e) => events.push(e),
    });
    try {
      expect(machine.provider.name).toBe("modal");
      expect(machine.id).toBe("modal-fb-1");
      expect(events).toHaveLength(1);
      expect(events[0]?.reason).toBe("unavailable");
    } finally {
      await machine.destroy();
    }

    // Non-eligible error from queueDepth fails fast without touching fallback.
    let fallbackCalled = false;
    const badPrimary: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async () => ({ code: 1, stdout: "", stderr: "permission denied", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 1,
    };
    const untouchedFallback: MachineSpec = {
      provider: makeProvider("modal", {
        create: async () => {
          fallbackCalled = true;
          return "should-not-run";
        },
      }),
    };
    await expect(acquire([badPrimary, untouchedFallback], "check", { ledgerPath, queueName: "machine" })).rejects.toThrow(
      "Could not inspect queue depth",
    );
    expect(fallbackCalled).toBe(false);
  });

  test("does not publish discarded primary machine to observer before secondary is acquired", async () => {
    const observed: Array<{ event: string; provider: string; id?: string }> = [];
    const ac = new AbortController();

    const primary: MachineSpec = {
      provider: makeProvider("instabox", {
        lookup: async () => ({ id: "ib-primary-1", state: "running" }),
        exec: async () => ({ code: 0, stdout: "4\n", stderr: "", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 1,
    };
    const failingSecondary: MachineSpec = {
      provider: makeProvider("modal", {
        create: async () => {
          throw new ProviderError("bad config", "invalid", "modal");
        },
      }),
    };

    await expect(
      observer.run(
        {
          signal: ac.signal,
          admit: (provider) => observed.push({ event: "admit", provider }),
          machine: (provider, id) => observed.push({ event: "machine", provider, id }),
          lease: () => {},
          sync: () => {},
        },
        () => acquire([primary, failingSecondary], "check", { ledgerPath: testLedger(), queueName: "machine" }),
      ),
    ).rejects.toThrow("bad config");

    // Primary's machine ID must never have been published to observer when discarded on maxQueueDepth.
    expect(observed.filter((o) => o.event === "machine")).toEqual([]);
  });

  test("honors explicit deferObserve: true when accepting a persistent candidate with queue inspection", async () => {
    const observed: Array<{ event: string; provider: string; id?: string }> = [];
    const ac = new AbortController();

    const primary: MachineSpec = {
      provider: makeProvider("instabox", {
        lookup: async () => ({ id: "ib-primary-1", state: "running" }),
        exec: async () => ({ code: 0, stdout: "0\n", stderr: "", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 2,
    };
    const fallback: MachineSpec = {
      provider: makeProvider("modal"),
      lifetimeMinutes: 20,
    };

    const machine = await observer.run(
      {
        signal: ac.signal,
        admit: (provider) => observed.push({ event: "admit", provider }),
        machine: (provider, id) => observed.push({ event: "machine", provider, id }),
        lease: () => {},
        sync: () => {},
      },
      () =>
        acquire([primary, fallback], "check", {
          ledgerPath: testLedger(),
          deferObserve: true,
        }),
    );
    try {
      expect(machine.provider.name).toBe("instabox");
      expect(machine.id).toBe("ib-primary-1");
      expect(observed.filter((o) => o.event === "machine")).toEqual([]);
    } finally {
      await machine.close();
    }
  });

  test("checks cancellation before starting a fallback candidate", async () => {
    const ac = new AbortController();
    let secondaryCalled = false;
    const primary: MachineSpec = {
      provider: makeProvider("primary", {
        create: async () => {
          ac.abort(new Error("cancelled"));
          throw new ProviderError("quota hit", "quota", "primary");
        },
      }),
    };
    const secondary: MachineSpec = {
      provider: makeProvider("secondary", {
        create: async () => {
          secondaryCalled = true;
          return "sec-1";
        },
      }),
    };

    await expect(acquire([primary, secondary], "check", { ledgerPath: testLedger(), signal: ac.signal })).rejects.toThrow("cancelled");
    expect(secondaryCalled).toBe(false);
  });

  test("does not spill over from a persistent machine that was just woken from sleep", async () => {
    let execCalled = false;
    let fallbackCalled = false;
    const primary: MachineSpec = {
      provider: makeProvider("instabox", {
        lookup: async () => ({ id: "ib-sleeping", state: "paused" }),
        wake: async () => {},
        exec: async () => {
          execCalled = true;
          return { code: 0, stdout: "5\n", stderr: "", timedOut: false };
        },
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 0,
    };
    const fallback: MachineSpec = {
      provider: makeProvider("modal", {
        create: async () => {
          fallbackCalled = true;
          return "modal-1";
        },
      }),
    };

    const machine = await acquire([primary, fallback], "check", { ledgerPath: testLedger(), queueName: "machine" });
    try {
      expect(machine.provider.name).toBe("instabox");
      expect(machine.woke).toBe(true);
      expect(execCalled).toBe(false);
      expect(fallbackCalled).toBe(false);
    } finally {
      await machine.close();
    }
  });
});

describe("config validation, SDK resolution, and reap compatibility", () => {
  test("validateConfig accepts ordered fallback specs and maxQueueDepth, and rejects empty list", () => {
    const p1 = makeProvider("instabox");
    const p2 = makeProvider("modal");

    const cfg = validateConfig({
      check: {
        machine: [
          { provider: p1, persistent: { name: "dev" }, maxQueueDepth: 2 },
          { provider: p2, lifetimeMinutes: 30 },
        ],
        steps: { test: "bun test" },
      },
    });
    expect(Array.isArray(cfg.check?.machine)).toBe(true);

    expect(() =>
      validateConfig({
        check: {
          machine: [],
          steps: { test: "bun test" },
        },
      }),
    ).toThrow();

    expect(() =>
      validateConfig({
        check: {
          machine: { provider: p1, persistent: { name: "dev" }, maxQueueDepth: -1 },
          steps: { test: "bun test" },
        },
      }),
    ).toThrow();
  });

  test("validateConfigCapabilities reports indexed paths for fallback specs", () => {
    const p1 = makeProvider("instabox");
    const p2 = makeProvider("modal");
    const { warnings } = validateConfigCapabilities({
      check: {
        machine: [
          { provider: p1, persistent: { name: "dev" } },
          { provider: p2, persistent: { name: "bad-persistent-modal" } },
        ],
        steps: { test: "bun test" },
      },
    });
    expect(warnings.some((w) => w.path === "check.machine[1].persistent")).toBe(true);
  });

  test("resolveSdk resolves ordered fallback machine specs", async () => {
    const def = sdk.defineConfig({
      check: {
        machine: [
          { provider: sdk.instabox({ apiKey: "ib-key" }), persistent: { name: "dev" }, maxQueueDepth: 1 },
          { provider: sdk.modal({ tokenId: "m-id", tokenSecret: "m-sec" }), lifetimeMinutes: 30 },
        ],
        steps: { test: "bun test" },
      },
    });
    const resolved = validateConfig(await resolveSdk(def));
    const list = normalizeMachineSpecs(resolved.check!.machine);
    expect(list.map((s) => s.provider.name)).toEqual(["instabox", "modal"]);
  });

  test("reap inspects and protects machines across primary and fallback specs", async () => {
    const now = new Date("2026-12-28T12:00:00.000Z");
    const destroyed: string[] = [];

    const primaryListed: ListedMachine[] = [
      {
        id: "ib-persistent-1",
        name: "dev-box",
        state: "running",
        labels: { [AGENTHAUL_LABEL]: "check" },
      },
      {
        id: "ib-expired-1",
        state: "running",
        labels: {
          [AGENTHAUL_LABEL]: "check",
          [CREATED_AT_LABEL]: "2026-12-28T10:00:00.000Z",
          [EXPIRES_AT_LABEL]: "2026-12-28T11:00:00.000Z",
        },
      },
    ];
    const fallbackListed: ListedMachine[] = [
      {
        id: "fb-persistent-2",
        name: "backup-box",
        state: "running",
        labels: { [AGENTHAUL_LABEL]: "check" },
      },
      {
        id: "fb-expired-2",
        state: "running",
        labels: {
          [AGENTHAUL_LABEL]: "check",
          [CREATED_AT_LABEL]: "2026-12-28T10:00:00.000Z",
          [EXPIRES_AT_LABEL]: "2026-12-28T11:00:00.000Z",
        },
      },
    ];

    const p1 = makeProvider("instabox", {
      list: async () => primaryListed,
      destroy: async (id) => {
        destroyed.push(`instabox:${id}`);
      },
    });
    const p2 = makeProvider("codespaces", {
      list: async () => fallbackListed,
      destroy: async (id) => {
        destroyed.push(`codespaces:${id}`);
      },
    });

    const config = {
      check: {
        machine: [
          { provider: p1, persistent: { name: "dev-box" } },
          { provider: p2, persistent: { name: "backup-box" } },
        ],
        steps: { test: "bun test" },
      },
    };

    expect(specsFromConfig(config)).toHaveLength(2);

    const result = await reap(config, { now, ledgerPath: testLedger() });
    expect(destroyed).toEqual(["instabox:ib-expired-1", "codespaces:fb-expired-2"]);
    expect(result.machines.find((m) => m.id === "ib-persistent-1")?.persistent).toBe(true);
    expect(result.machines.find((m) => m.id === "fb-persistent-2")?.persistent).toBe(true);
  });

  test("reap scopes persistent alias resolution to the owning provider instance across same-name pools", async () => {
    const now = new Date("2026-12-28T12:00:00.000Z");
    const destroyed: string[] = [];

    const persistentPool = makeProvider("ssh", {
      lookup: async ({ name }) => ({ id: `ubuntu@${name}:22`, state: "running" }),
      list: async () => [
        {
          id: "ubuntu@build-box:22",
          name: "ubuntu@build-box",
          state: "running",
          labels: {
            [AGENTHAUL_LABEL]: "check",
            [CREATED_AT_LABEL]: "2026-12-28T10:00:00.000Z",
            [EXPIRES_AT_LABEL]: "2026-12-28T11:00:00.000Z",
          },
        },
      ],
      destroy: async (id) => {
        destroyed.push(`persistentPool:${id}`);
      },
    });

    const fallbackPool = makeProvider("ssh", {
      list: async () => [
        {
          id: "build-box",
          name: "build-box",
          state: "running",
          labels: {
            [AGENTHAUL_LABEL]: "check",
            [CREATED_AT_LABEL]: "2026-12-28T10:00:00.000Z",
            [EXPIRES_AT_LABEL]: "2026-12-28T11:00:00.000Z",
          },
        },
      ],
      destroy: async (id) => {
        destroyed.push(`fallbackPool:${id}`);
      },
    });

    const result = await reap(
      {
        check: {
          machine: [
            { provider: persistentPool, persistent: { name: "build-box" } },
            { provider: fallbackPool, lifetimeMinutes: 30 },
          ],
          steps: { test: "bun test" },
        },
      },
      { now, ledgerPath: testLedger() },
    );

    // fallbackPool's bare "build-box" listing must NOT suppress persistentPool.lookup({ name: "build-box" }),
    // so persistentPool's canonical "ubuntu@build-box:22" stays protected while fallbackPool's expired claim is reaped.
    expect(destroyed).toEqual(["fallbackPool:build-box"]);
    expect(result.machines.find((m) => m.id === "ubuntu@build-box:22")?.persistent).toBe(true);
    expect(result.machines.find((m) => m.id === "build-box")?.persistent).toBe(false);

    // Reversed ordering (fallbackPool first) must produce the same result.
    destroyed.length = 0;
    const reversed = await reap(
      {
        check: {
          machine: [
            { provider: fallbackPool, lifetimeMinutes: 30 },
            { provider: persistentPool, persistent: { name: "build-box" } },
          ],
          steps: { test: "bun test" },
        },
      },
      { now, ledgerPath: testLedger() },
    );
    expect(destroyed).toEqual(["fallbackPool:build-box"]);
    expect(reversed.machines.find((m) => m.id === "ubuntu@build-box:22")?.persistent).toBe(true);
    expect(reversed.machines.find((m) => m.id === "build-box")?.persistent).toBe(false);
  });
});
