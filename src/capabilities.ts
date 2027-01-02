import type { AgenthaulConfig } from "./config.js";
import type { MachineSpec, PersistentSpec } from "./core/machine.js";
import type { MachineSpecInput } from "./core/routing.js";
import type { CapabilitySupport, Provider, ProviderCapabilities } from "./core/provider.js";

const isPersistentSpec = (spec: MachineSpec): spec is PersistentSpec => "persistent" in spec;

export interface RunnerCapabilities {
  macos: CapabilitySupport;
  linux: CapabilitySupport;
}

export const PROVIDER_CAPABILITIES: Readonly<Record<string, ProviderCapabilities>> = {
  freestyle: { kvm: true, gpu: false, macos: false, persistent: "unknown", snapshots: true, regions: false, pause: "auto", os: "linux" },
  instabox: { kvm: false, gpu: false, macos: "unknown", persistent: true, snapshots: false, regions: false, pause: "suspend", os: "linux" },
  codespaces: { kvm: false, gpu: false, macos: false, persistent: true, snapshots: false, regions: true, pause: "stop", os: "linux" },
  modal: { kvm: false, gpu: true, macos: false, persistent: false, snapshots: false, regions: false, pause: "none", os: "linux" },
  boat: { kvm: true, gpu: false, macos: false, persistent: true, snapshots: true, regions: false, pause: "stop", os: "linux" },
  ssh: { kvm: "unknown", gpu: "unknown", macos: false, persistent: true, snapshots: false, regions: false, pause: "none", os: "linux" },
};

export const RUNNER_CAPABILITIES: Readonly<Record<string, RunnerCapabilities>> = {
  "github-actions": { macos: true, linux: true },
  codemagic: { macos: true, linux: true },
};

export interface CapabilityDiagnostic {
  level: "error" | "warning";
  path: string;
  message: string;
  suggestion?: string;
}

/** Resolve declared capabilities for a provider, falling back to static metadata or `"unknown"`. */
export function getProviderCapabilities(
  provider: Pick<Provider, "name" | "capabilities" | "images">,
): ProviderCapabilities {
  if (provider.capabilities) return provider.capabilities;
  const known = PROVIDER_CAPABILITIES[provider.name];
  if (known) return known;
  return {
    kvm: "unknown",
    gpu: "unknown",
    macos: "unknown",
    persistent: "unknown",
    snapshots: provider.images ? true : "unknown",
    regions: "unknown",
    pause: "unknown",
    os: "unknown",
  };
}

function fmtCap(value: CapabilitySupport | undefined): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "host / plan";
}

/** Render the Markdown capability matrix table from `PROVIDER_CAPABILITIES` (single source for README). */
export function formatCapabilityMatrix(
  entries: Readonly<Record<string, ProviderCapabilities>> = PROVIDER_CAPABILITIES,
): string {
  const header = "| Provider | OS | KVM | GPU | macOS | Persistent | Snapshots | Regions | Pause |";
  const sep = "|---|---|---|---|---|---|---|---|---|";
  const rows = Object.entries(entries).map(
    ([name, c]) =>
      `| ${name} | ${c.os} | ${fmtCap(c.kvm)} | ${fmtCap(c.gpu)} | ${fmtCap(c.macos)} | ${fmtCap(c.persistent)} | ${fmtCap(c.snapshots)} | ${fmtCap(c.regions)} | ${c.pause ?? "unknown"} |`,
  );
  return [header, sep, ...rows].join("\n");
}

/** Validate a `gpu` option passed to a provider against its known or explicit capabilities. */
export function validateGpuOption(
  providerName: string,
  gpu: unknown,
  explicitCapabilities?: ProviderCapabilities,
): CapabilityDiagnostic | undefined {
  if (gpu === undefined) return undefined;
  const caps = explicitCapabilities ?? PROVIDER_CAPABILITIES[providerName];
  if (!caps) return undefined;
  if (caps.gpu === false) {
    return {
      level: "error",
      path: "gpu",
      message: `Provider "${providerName}" does not support GPUs.`,
      suggestion: "Use Modal (agenthaul/modal) or an SSH host with a GPU.",
    };
  }
  if (caps.gpu === "unknown" && (providerName in PROVIDER_CAPABILITIES || explicitCapabilities !== undefined)) {
    return {
      level: "warning",
      path: "gpu",
      message: `Provider "${providerName}" has host-dependent GPU support.`,
      suggestion: "Run `agenthaul probe` to verify the host has the expected GPU before running workloads.",
    };
  }
  return undefined;
}

const LINUX_RUNNER_RE = /^(ubuntu-|linux)/i;

/** True when a CI runner machine label targets Linux rather than macOS. */
export function isLinuxRunnerMachine(machine: string): boolean {
  return LINUX_RUNNER_RE.test(machine);
}

/** Cross-check config bindings against provider and runner capability metadata before boot. */
export function validateConfigCapabilities(config: AgenthaulConfig): {
  errors: CapabilityDiagnostic[];
  warnings: CapabilityDiagnostic[];
} {
  const errors: CapabilityDiagnostic[] = [];
  const warnings: CapabilityDiagnostic[] = [];
  const add = (diag: CapabilityDiagnostic) => {
    if (diag.level === "error") errors.push(diag);
    else warnings.push(diag);
  };

  if (config.phone) {
    const spec = config.phone.machine;
    const provider = spec.provider;
    const caps = getProviderCapabilities(provider);
    const knownOrExplicit = provider.capabilities !== undefined || provider.name in PROVIDER_CAPABILITIES;

    if (isPersistentSpec(spec) && spec.persistent) {
      add({
        level: "error",
        path: "phone.machine",
        message: "Phone requires an ephemeral machine spec (omit `persistent`), because each phone boots an isolated emulator and cleans up after its lifetime.",
        suggestion: "Replace `persistent` with `lifetimeMinutes: 60`.",
      });
    }

    if (caps.kvm === false) {
      add({
        level: "error",
        path: "phone.machine.provider",
        message: `Provider "${provider.name}" does not support KVM (/dev/kvm), which is required for the Android emulator.`,
        suggestion: "Use Freestyle (agenthaul/freestyle) or an SSH host with /dev/kvm.",
      });
    } else if (caps.kvm === "unknown" && knownOrExplicit) {
      add({
        level: "warning",
        path: "phone.machine.provider",
        message: `Provider "${provider.name}" has host-dependent KVM support; the Android emulator requires /dev/kvm.`,
        suggestion: "Run `agenthaul probe phone` to verify KVM before booting a phone.",
      });
    }

    if (config.phone.image && caps.snapshots === false) {
      add({
        level: "error",
        path: "phone.image",
        message: `Provider "${provider.name}" does not support named machine snapshots required by phone.image.`,
        suggestion: "Remove phone.image (pre-install the Android SDK/AVD on the host using assets/phone-image.sh) or use Freestyle.",
      });
    }
  }

  const persistentSections: ReadonlyArray<readonly [string, MachineSpecInput | undefined]> = [
    ["check", config.check?.machine],
    ["run", config.run?.machine],
    ["workspace", config.workspace?.machine],
  ];

  for (const [section, specInput] of persistentSections) {
    if (!specInput) continue;
    const isList = Array.isArray(specInput);
    const specs = Array.isArray(specInput) ? specInput : [specInput];
    for (const [i, spec] of specs.entries()) {
      if (!isPersistentSpec(spec) || !spec.persistent) continue;
      const provider = spec.provider;
      const caps = getProviderCapabilities(provider);
      const knownOrExplicit = provider.capabilities !== undefined || provider.name in PROVIDER_CAPABILITIES;
      const path = isList ? `${section}.machine[${i}].persistent` : `${section}.machine.persistent`;

      if (caps.persistent === false) {
        add({
          level: "warning",
          path,
          message: `Provider "${provider.name}" does not support persistent machines (terminated sandboxes cannot be restarted).`,
          suggestion: "Use an ephemeral machine spec (omit `persistent`) and mount Modal Volumes for persistent caches, or use Instabox, Codespaces, or SSH.",
        });
      } else if (caps.persistent === "unknown" && knownOrExplicit) {
        add({
          level: "warning",
          path,
          message: `Provider "${provider.name}" only supports persistent VMs on paid plans (free tier is ephemeral only).`,
          suggestion: "Use an ephemeral machine spec with `lifetimeMinutes` on the free tier.",
        });
      }
    }
  }

  if (config.workspace && !config.workspace.machine.provider.suspend && config.workspace.idleCheck) {
    add({
      level: "warning",
      path: "workspace.machine.provider",
      message: `Provider "${config.workspace.machine.provider.name}" does not implement suspend(); \`workspace suspend\` and \`workspace watch\` will fail.`,
      suggestion: "Use a provider with suspend support (such as Instabox) or remove `workspace.idleCheck`.",
    });
  }

  if (config.ios?.machine && isLinuxRunnerMachine(config.ios.machine)) {
    const hasSimulatorOptions = Boolean(
      config.ios.device ||
        config.ios.expoGo ||
        config.ios.appPath ||
        config.ios.appUrl ||
        config.ios.buildCommand ||
        config.ios.maestro,
    );
    if (hasSimulatorOptions) {
      add({
        level: "warning",
        path: "ios.machine",
        message: `iOS Simulator requires a macOS runner, not "${config.ios.machine}".`,
        suggestion: "Use \"macos-latest\" (GitHub Actions) or \"mac_mini_m2\" (Codemagic), and pass --machine ubuntu-latest or linux_x2 only for `agenthaul ios check`.",
      });
    }
  }

  return { errors, warnings };
}
