import type { Machine } from "./machine.js";

/** What a machine actually offers, measured rather than taken from a provider's docs. */
export interface Capabilities {
  user: string;
  home: string;
  arch: string;
  cpus: number;
  memMiB: number;
  diskFreeGiB: number;
  kvm: "rw" | "present" | "absent";
  sudo: boolean;
  systemd: boolean;
  tools: Record<string, boolean>;
}

export const PROBE_TOOLS = ["bash", "tar", "git", "curl", "python3", "flock", "setsid", "bun", "node", "docker"] as const;

export const PROBE_SCRIPT = `
kvm=absent; [ -e /dev/kvm ] && kvm=present; [ -r /dev/kvm ] && [ -w /dev/kvm ] && kvm=rw
sudo=false; sudo -n true 2>/dev/null && sudo=true
systemd=false; [ -d /run/systemd/system ] && systemd=true
printf 'user=%s\\nhome=%s\\narch=%s\\ncpus=%s\\nmem=%s\\ndisk=%s\\nkvm=%s\\nsudo=%s\\nsystemd=%s\\n' \\
  "$(id -un)" "$HOME" "$(uname -m)" "$(nproc)" \\
  "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" \\
  "$(df -Pk "$HOME" | awk 'NR==2 {print int($4/1048576)}')" "$kvm" "$sudo" "$systemd"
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
    sudo: kv.get("sudo") === "true",
    systemd: kv.get("systemd") === "true",
    tools,
  };
}

export async function probe(machine: Machine): Promise<Capabilities> {
  return parseProbe(await machine.must(PROBE_SCRIPT));
}
