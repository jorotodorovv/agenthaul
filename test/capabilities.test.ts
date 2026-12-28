import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getProviderCapabilities,
  PROVIDER_CAPABILITIES,
  RUNNER_CAPABILITIES,
  validateConfigCapabilities,
  validateGpuOption,
} from "../src/capabilities.js";
import { makeCtx, validateConfig } from "../src/config.js";
import type { Provider } from "../src/core/provider.js";
import { iosRun } from "../src/presets/ios.js";
import { resolveSdk } from "../src/resolve-sdk.js";
import * as sdk from "../src/sdk.js";
import { fakePhoneProvider, gitRepo, localProvider, tempDir } from "./helpers.js";

function namedProvider(name: string, overrides: Partial<Provider> = {}): Provider {
  const base = localProvider(tempDir());
  return { ...base, name, ...overrides };
}

function fakeRunner(name: string) {
  return {
    name,
    async trigger() {
      return { id: "r1" };
    },
    async status() {
      return { id: "r1", status: "succeeded" as const };
    },
    async cancel() {},
    async artifacts() {
      return [];
    },
    async downloadArtifact() {
      return new Uint8Array();
    },
  };
}

describe("provider capability metadata", () => {
  test("declares static metadata for all built-in providers and runners", () => {
    expect(PROVIDER_CAPABILITIES.freestyle).toEqual({
      kvm: true,
      gpu: false,
      macos: false,
      persistent: "unknown",
      snapshots: true,
      os: "linux",
    });
    expect(PROVIDER_CAPABILITIES.instabox).toEqual({
      kvm: false,
      gpu: false,
      macos: "unknown",
      persistent: true,
      snapshots: true,
      os: "linux",
    });
    expect(PROVIDER_CAPABILITIES.codespaces).toEqual({
      kvm: false,
      gpu: false,
      macos: false,
      persistent: true,
      snapshots: false,
      os: "linux",
    });
    expect(PROVIDER_CAPABILITIES.modal).toEqual({
      kvm: false,
      gpu: true,
      macos: false,
      persistent: false,
      snapshots: false,
      os: "linux",
    });
    expect(PROVIDER_CAPABILITIES.ssh).toEqual({
      kvm: "unknown",
      gpu: "unknown",
      macos: false,
      persistent: true,
      snapshots: false,
      os: "linux",
    });

    expect(RUNNER_CAPABILITIES["github-actions"]).toEqual({ macos: true, linux: true });
    expect(RUNNER_CAPABILITIES.codemagic).toEqual({ macos: true, linux: true });
  });

  test("getProviderCapabilities honors explicit declaration and unknown fallbacks", () => {
    const customCaps = { kvm: true, gpu: true, macos: false, persistent: false, snapshots: false, os: "linux" as const };
    expect(getProviderCapabilities(namedProvider("custom", { capabilities: customCaps }))).toEqual(customCaps);
    expect(getProviderCapabilities(namedProvider("modal"))).toEqual(PROVIDER_CAPABILITIES.modal!);
    expect(getProviderCapabilities(namedProvider("unknown-cloud"))).toEqual({
      kvm: "unknown",
      gpu: "unknown",
      macos: "unknown",
      persistent: "unknown",
      snapshots: "unknown",
      os: "unknown",
    });
    const withImages = namedProvider("unknown-cloud", {
      images: {
        async get() {
          return undefined;
        },
        async save() {},
        async remove() {},
      },
    });
    expect(getProviderCapabilities(withImages).snapshots).toBe(true);
  });
});

describe("validateConfigCapabilities", () => {
  test("rejects phone on non-KVM providers before boot with actionable fix", () => {
    for (const name of ["instabox", "modal", "codespaces"] as const) {
      const provider = namedProvider(name);
      expect(() =>
        validateConfig({ phone: { machine: { provider, lifetimeMinutes: 30 } } }, "test.ts", { silent: true }),
      ).toThrow(/does not support KVM[\s\S]*Freestyle/);
    }
  });

  test("warns (does not block) on phone with SSH and rejects phone.image on SSH", () => {
    const sshProvider = namedProvider("ssh");
    const res = validateConfigCapabilities({
      phone: { machine: { provider: sshProvider, lifetimeMinutes: 60 } },
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]?.message).toContain("host-dependent KVM");
    expect(res.warnings[0]?.suggestion).toContain("agenthaul probe phone");

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: sshProvider, lifetimeMinutes: 60 },
            image: { snapshot: "android", label: () => "v1" },
          },
        },
        "test.ts",
        { silent: true },
      ),
    ).toThrow(/does not support named machine snapshots/);
  });

  test("rejects persistent machine on phone and warns on modal persistent references", () => {
    const freestyle = namedProvider("freestyle");
    expect(() =>
      validateConfig(
        { phone: { machine: { provider: freestyle, persistent: { name: "box" } } } },
        "test.ts",
        { silent: true },
      ),
    ).toThrow(/ephemeral machine spec/);

    const modal = namedProvider("modal");
    const res = validateConfigCapabilities({
      check: { machine: { provider: modal, persistent: { name: "running-sb" } }, steps: { t: "true" } },
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]?.message).toContain("does not support persistent machines");
  });

  test("warns on persistent machine on freestyle (paid plans only)", () => {
    const freestyle = namedProvider("freestyle");
    const res = validateConfigCapabilities({
      check: { machine: { provider: freestyle, persistent: { name: "ci" } }, steps: { t: "true" } },
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]?.message).toContain("paid plans");
  });

  test("warns on Linux ios.machine at config load and enforces effective machine in iosRun", async () => {
    const triggered: Array<{ machine?: string | undefined }> = [];
    const runner = {
      ...fakeRunner("github-actions"),
      async trigger(input: { machine?: string }) {
        triggered.push({ machine: input.machine });
        return { id: "r1" };
      },
    };
    const root = gitRepo({ "README.md": "hi\n" });
    const ctx = makeCtx(root);

    // Simulator-only on Linux warns at config load so --machine macos-latest overrides still work.
    const simOnly = validateConfigCapabilities({
      ios: { runner, machine: "ubuntu-latest", device: "iPhone 16" },
    });
    expect(simOnly.errors).toEqual([]);
    expect(simOnly.warnings).toHaveLength(1);
    expect(simOnly.warnings[0]?.path).toBe("ios.machine");

    // iosRun rejects effective Linux machine before triggering CI.
    await expect(
      iosRun({ runner, machine: "ubuntu-latest", device: "iPhone 16" }, ctx, { ref: "main", pollMs: 1 }),
    ).rejects.toThrow(/iOS Simulator requires a macOS runner/);
    expect(triggered).toHaveLength(0);

    // Explicit macOS override succeeds.
    const ok = await iosRun(
      { runner, machine: "ubuntu-latest", device: "iPhone 16" },
      ctx,
      { ref: "main", machine: "macos-latest", pollMs: 1 },
    );
    expect(ok.ok).toBe(true);
    expect(triggered).toEqual([{ machine: "macos-latest" }]);

    // Checks-only on Linux -> clean.
    const checksOnly = validateConfigCapabilities({
      ios: { runner, machine: "ubuntu-latest", checks: { test: "bun test" } },
    });
    expect(checksOnly.errors).toEqual([]);
    expect(checksOnly.warnings).toEqual([]);
  });

  test("resolveSdk preserves exported GH_TOKEN precedence over .env.local GITHUB_TOKEN", async () => {
    const root = gitRepo({ "README.md": "hi\n" });
    writeFileSync(join(root, ".env.local"), "GITHUB_TOKEN=dotenv-gh-token\n");
    const prevGh = process.env.GH_TOKEN;
    const prevGithub = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = "exported-gh-token";
    const originalFetch = globalThis.fetch;
    let seenAuth = "";
    globalThis.fetch = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }) as typeof fetch;
    try {
      const resolved = (await resolveSdk(
        sdk.defineConfig({
          ios: {
            runner: sdk.githubActions({ repo: "acme/app" }),
            checks: { test: "true" },
          },
        }),
        root,
      )) as { ios: { runner: { status: (id: string) => Promise<unknown> } } };
      await resolved.ios.runner.status("123").catch(() => undefined);
      expect(seenAuth).toBe("Bearer exported-gh-token");
    } finally {
      globalThis.fetch = originalFetch;
      if (prevGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGh;
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGithub;
    }
  });

  test("validateGpuOption and resolveSdk reject gpu on non-GPU providers", async () => {
    expect(validateGpuOption("instabox", "T4")?.level).toBe("error");
    expect(validateGpuOption("freestyle", "A10G")?.level).toBe("error");
    expect(validateGpuOption("codespaces", "T4")?.level).toBe("error");
    expect(validateGpuOption("ssh", "T4")?.level).toBe("warning");
    expect(validateGpuOption("modal", "T4")).toBeUndefined();
    expect(validateGpuOption("instabox", undefined)).toBeUndefined();

    await expect(
      resolveSdk(
        sdk.defineConfig({
          check: {
            machine: {
              provider: { kind: "instabox", options: { gpu: "T4" } } as unknown as sdk.Provider,
            },
            steps: { test: "true" },
          },
        }),
      ),
    ).rejects.toThrow(/does not support GPUs/);
  });

  test("accepts valid configs and unknown custom providers silently", () => {
    const fake = fakePhoneProvider();
    const unknownRes = validateConfigCapabilities({
      phone: { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 } },
    });
    expect(unknownRes.errors).toEqual([]);
    expect(unknownRes.warnings).toEqual([]);

    const validRes = validateConfigCapabilities({
      workspace: { machine: { provider: namedProvider("instabox"), persistent: { name: "dev" } } },
      check: { machine: { provider: namedProvider("modal"), lifetimeMinutes: 30 }, steps: { test: "bun test" } },
      run: { machine: { provider: namedProvider("codespaces"), lifetimeMinutes: 30 } },
      phone: {
        machine: { provider: namedProvider("freestyle"), lifetimeMinutes: 60 },
        image: { snapshot: "android", label: () => "v1" },
      },
      ios: { runner: fakeRunner("codemagic"), machine: "mac_mini_m2", device: "iPhone 16" },
    });
    expect(validRes.errors).toEqual([]);
    expect(validRes.warnings).toEqual([]);
  });
});
