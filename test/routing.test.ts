import { describe, expect, test } from "bun:test";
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
import { resolveSdk } from "../src/resolve-sdk.js";
import * as sdk from "../src/sdk.js";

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
        onFallback: (event) => events.push(event),
      });
      expect(machine.provider.name).toBe("tertiary");
      expect(machine.id).toBe("tertiary-vm-9");
      expect(machine.spec).toBe(tertiary);
      expect(calls).toEqual(["primary", "secondary", "tertiary"]);
      expect(events.map((e) => `${e.from.provider.name}->${e.to.provider.name}:${e.reason}`)).toEqual([
        "primary->secondary:quota",
        "secondary->tertiary:unavailable",
      ]);
      const stderr = stderrChunks.join("");
      expect(stderr).toContain("Fallback from primary (quota:");
      expect(stderr).toContain("Fallback from secondary (unavailable:");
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

      await expect(acquire([primary, secondary], "check")).rejects.toThrow(`boom ${code}`);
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
      queueName: "machine",
      onFallback: (event) => events.push(event),
    });

    expect(machine.provider.name).toBe("modal");
    expect(machine.owned).toBe(true);
    expect(machine.spec).toBe(fallback);
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe("queue_depth");
    expect(events[0]?.queueDepth).toBe(3);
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

    const m1 = await acquire([primary, fallback], "check", { queueName: "machine" });
    expect(m1.provider.name).toBe("instabox");
    expect(m1.owned).toBe(false);
    expect(m1.spec).toBe(primary);

    // Even if depth exceeds maxQueueDepth, the last candidate is kept rather than failing.
    const busyOnly: MachineSpec = {
      provider: makeProvider("instabox", {
        exec: async () => ({ code: 0, stdout: "5\n", stderr: "", timedOut: false }),
      }),
      persistent: { name: "shared-box" },
      maxQueueDepth: 0,
    };
    const m2 = await acquire([busyOnly], "check", { queueName: "machine" });
    expect(m2.provider.name).toBe("instabox");
  });

  test("queueDepthScript quotes the queue name safely", () => {
    const script = queueDepthScript("machine");
    expect(script).toContain("$HOME/.agenthaul/lease/");
    expect(script).toContain("flock 9");
    expect(script).toContain("echo $((held + waiting))");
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

    const result = await reap(config, { now });
    expect(destroyed).toEqual(["instabox:ib-expired-1", "codespaces:fb-expired-2"]);
    expect(result.machines.find((m) => m.id === "ib-persistent-1")?.persistent).toBe(true);
    expect(result.machines.find((m) => m.id === "fb-persistent-2")?.persistent).toBe(true);
  });
});
