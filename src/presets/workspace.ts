import { sleepAbortable, throwIfAborted } from "../core/abort.js";
import type { PersistentSpec } from "../core/machine.js";
import type { MachineInfo } from "../core/provider.js";
import { queueBusyScript } from "../core/lease.js";
import { MACHINE_QUEUE } from "./check.js";

export interface WorkspaceConfig {
  machine: PersistentSpec;
  /** Required for watch. Omit when the caller confirms external work has finished before suspend. */
  idleCheck?: string;
  /** Continuous idle time before watch suspends. Default 120 seconds. */
  idleSeconds?: number;
  /** Stop watching without suspending after this many minutes. Default 120. */
  timeoutMinutes?: number;
}

export const workspaceActions = ["status", "up", "suspend", "watch"] as const;
type Action = (typeof workspaceActions)[number];

/** Control an existing workspace. Only up may wake it, and no action deletes or syncs it. */
export async function workspace(
  config: WorkspaceConfig,
  action: Action,
  signal?: AbortSignal,
  progress?: (message: string) => void,
): Promise<MachineInfo> {
  const { provider, persistent } = config.machine;
  throwIfAborted(signal);
  if (action === "watch" && !config.idleCheck?.trim()) {
    throw new Error("workspace watch requires workspace.idleCheck. Use suspend after confirming external work is finished.");
  }
  const info = await provider.lookup(persistent);
  const { id } = info;
  if (action === "status") return info;
  if (action === "up") {
    if (info.state === "running") return info;
    throwIfAborted(signal);
    await provider.wake(id);
    return provider.lookup({ id });
  }
  if (action !== "watch" && action !== "suspend") throw new Error("Invalid workspace action.");
  if (info.state === "paused" || info.state === "stopped") return info;
  if (!provider.suspend) throw new Error(`${provider.name} does not support workspace suspension.`);

  const deadline = performance.now() + (config.timeoutMinutes ?? 120) * 60_000;
  const grace = (config.idleSeconds ?? 120) * 1000;
  let idleSince: number | undefined;
  const script = `${queueBusyScript(MACHINE_QUEUE)}
set -eo pipefail
${config.idleCheck ?? "echo idle"}`;
  let current = info;
  for (;;) {
    throwIfAborted(signal);
    if (current.state !== "running") {
      if (current.state === "starting") throw new Error("Workspace is still starting.");
      return current;
    }
    if (performance.now() >= deadline) throw new Error("Workspace watch timed out.");
    const result = await provider.exec(id, script, { timeoutMs: 30_000 });
    const status = result.stdout.trim();
    if (result.timedOut || result.code !== 0 || (status !== "busy" && status !== "idle")) {
      throw new Error("Workspace idle check failed or did not return idle or busy. Refusing to suspend.");
    }
    throwIfAborted(signal);
    const now = performance.now();
    if (now >= deadline) throw new Error("Workspace watch timed out.");
    if (status === "busy") idleSince = undefined;
    else idleSince ??= now;
    if (action === "suspend" || (idleSince !== undefined && now - idleSince >= grace)) {
      if (status === "busy") throw new Error("Workspace is busy. Refusing to suspend.");
      await provider.suspend(id);
      return provider.lookup({ id });
    }
    progress?.(`Workspace ${id} is ${status}. Waiting for ${grace / 1000}s of idle time.`);
    const remaining = idleSince === undefined ? grace : grace - (now - idleSince);
    await sleepAbortable(Math.min(30_000, deadline - now, remaining), signal);
    current = await provider.lookup({ id });
  }
}
