import { acquire, DEFAULT_PROBE_LIFETIME_MINUTES, destroyEphemeral, isPersistent, type Machine } from "./machine.js";
import { normalizeMachineSpecs, type MachineSpecInput } from "./routing.js";

/** What a machine actually offers, measured rather than taken from a provider's docs. */
export interface Capabilities {
  user: string;
  home: string;
  arch: string;
  cpus: number;
  memMiB: number;
  diskFreeGiB: number;
  kvm: "rw" | "present" | "absent";
  gpu: boolean;
  sudo: boolean;
  systemd: boolean;
  tools: Record<string, boolean>;
}

export interface ProbeRequirementFailure {
  requirement: string;
  reason: string;
}

export interface ProbeRequirementResult {
  ok: boolean;
  required: string[];
  missing: ProbeRequirementFailure[];
}

const PROBE_TOOLS = ["bash", "tar", "git", "curl", "python3", "flock", "setsid", "bun", "node", "docker"] as const;

export const PROBE_SCRIPT = `
kvm=absent; [ -e /dev/kvm ] && kvm=present; [ -r /dev/kvm ] && [ -w /dev/kvm ] && kvm=rw
gpu=false; (command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1) || [ -e /dev/nvidia0 ] && gpu=true
sudo=false; sudo -n true 2>/dev/null && sudo=true
systemd=false; [ -d /run/systemd/system ] && systemd=true
printf 'user=%s\\nhome=%s\\narch=%s\\ncpus=%s\\nmem=%s\\ndisk=%s\\nkvm=%s\\ngpu=%s\\nsudo=%s\\nsystemd=%s\\n' \\
  "$(id -un)" "$HOME" "$(uname -m)" "$(nproc)" \\
  "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" \\
  "$(df -Pk "$HOME" | awk 'NR==2 {print int($4/1048576)}')" "$kvm" "$gpu" "$sudo" "$systemd"
for t in ${PROBE_TOOLS.join(" ")}; do if command -v "$t" >/dev/null 2>&1; then echo "tool:$t=1"; else echo "tool:$t=0"; fi; done
`;

export function parseProbe(text: string): Capabilities {
  const kv = new Map<string, string>();
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const tools = Object.fromEntries(PROBE_TOOLS.map((t) => [t, kv.get(`tool:${t}`) === "1"]));
  const kvm = kv.get("kvm");
  return {
    user: kv.get("user") ?? "",
    home: kv.get("home") ?? "",
    arch: kv.get("arch") ?? "",
    cpus: Number(kv.get("cpus") ?? 0),
    memMiB: Number(kv.get("mem") ?? 0),
    diskFreeGiB: Number(kv.get("disk") ?? 0),
    kvm: kvm === "rw" || kvm === "present" ? kvm : "absent",
    gpu: kv.get("gpu") === "true",
    sudo: kv.get("sudo") === "true",
    systemd: kv.get("systemd") === "true",
    tools,
  };
}

/**
 * Verify that probed machine capabilities satisfy all requested `--require` tokens.
 * Supported tokens: `kvm`, `gpu`, `sudo`, `systemd`, or any probed tool name (e.g. `docker`, `bun`, `tool:git`).
 */
export function checkProbeRequirements(caps: Capabilities, requirements: readonly string[]): ProbeRequirementResult {
  const required: string[] = [];
  const missing: ProbeRequirementFailure[] = [];

  for (const raw of requirements) {
    const tokens = raw
      .split(",")
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) {
      missing.push({
        requirement: raw,
        reason: `empty capability requirement (supported: kvm, gpu, sudo, systemd, ${PROBE_TOOLS.join(", ")})`,
      });
      continue;
    }
    required.push(...tokens);
  }

  for (const req of required) {
    if (req === "kvm") {
      if (caps.kvm !== "rw") {
        missing.push({
          requirement: req,
          reason: caps.kvm === "present" ? "/dev/kvm exists but is not read-write" : "/dev/kvm is absent",
        });
      }
      continue;
    }
    if (req === "gpu") {
      if (!caps.gpu) missing.push({ requirement: req, reason: "no GPU detected" });
      continue;
    }
    if (req === "sudo") {
      if (!caps.sudo) missing.push({ requirement: req, reason: "passwordless sudo is not available" });
      continue;
    }
    if (req === "systemd") {
      if (!caps.systemd) missing.push({ requirement: req, reason: "systemd is not running" });
      continue;
    }
    const toolName = req.startsWith("tool:") ? req.slice(5) : req;
    if (Object.hasOwn(caps.tools, toolName)) {
      if (!caps.tools[toolName]) missing.push({ requirement: req, reason: `tool "${toolName}" is not installed` });
      continue;
    }
    missing.push({
      requirement: req,
      reason: `unknown capability "${req}" (supported: kvm, gpu, sudo, systemd, ${PROBE_TOOLS.join(", ")})`,
    });
  }

  return { ok: missing.length === 0, required, missing };
}

export async function probe(machine: Machine): Promise<Capabilities> {
  return parseProbe(await machine.must(PROBE_SCRIPT));
}

export interface ProbeMachineResult extends Capabilities {
  provider: string;
  id: string;
  requirements?: ProbeRequirementResult;
}

/** Acquire a machine for probing, inspect its capabilities, check optional requirements, and clean up. */
export async function probeMachine(
  spec: MachineSpecInput,
  requirements: readonly string[] = [],
  options: { signal?: AbortSignal; onMachine?: (machine: Machine) => void } = {},
): Promise<ProbeMachineResult> {
  const probeSpec = normalizeMachineSpecs(spec).map((s) =>
    isPersistent(s) ? s : { ...s, lifetimeMinutes: s.lifetimeMinutes ?? DEFAULT_PROBE_LIFETIME_MINUTES },
  );
  const machine = await acquire(probeSpec, "probe", options.signal ? { signal: options.signal } : undefined);
  options.onMachine?.(machine);
  let result: ProbeMachineResult | undefined;
  let destroyError: Error | undefined;
  try {
    const caps = await probe(machine);
    const check = requirements.length > 0 ? checkProbeRequirements(caps, requirements) : undefined;
    result = {
      provider: machine.provider.name,
      id: machine.id,
      ...caps,
      ...(check ? { requirements: check } : {}),
    };
  } finally {
    if (machine.owned) {
      const cleanup = await destroyEphemeral(machine, "probe");
      if (!cleanup.ok) {
        destroyError = cleanup.error instanceof Error ? cleanup.error : new Error(String(cleanup.error));
      }
    } else {
      await machine.close();
    }
  }
  if (destroyError) throw destroyError;
  return result;
}
