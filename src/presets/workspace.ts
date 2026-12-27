import { randomUUID } from "node:crypto";
import { sleepAbortable, throwIfAborted } from "../core/abort.js";
import type { PersistentSpec } from "../core/machine.js";
import type { MachineInfo, MachineState, Provider } from "../core/provider.js";
import {
  SUSPEND_RESERVATION_SECONDS,
  clearSuspendScript,
  isSuspendCompleted,
  markSuspendCompleted,
  queueBusyScript,
  renewSuspendScript,
  reserveSuspendScript,
  suspendStateScript,
} from "../core/lease.js";
import { quote } from "../core/shell.js";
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

export interface WorkspaceOptions {
  /** Called immediately before submitting `provider.suspend(id)`. */
  onSuspendSubmitted?: (machineId: string) => void;
  /** Override the suspension reservation heartbeat TTL in seconds (default `SUSPEND_RESERVATION_SECONDS`). */
  reservationSeconds?: number;
}

const PROBE_TIMEOUT_MS = 30_000;
const WAKE_POLL_MS = 1_000;
const WAKE_WAIT_MS = 15 * 60_000;

async function clearReservationIfRunning(provider: Provider, id: string, token?: string): Promise<void> {
  const state = await provider.lookup({ id }).then(info => info.state, () => undefined);
  if (state !== "running") return;
  await provider.exec(id, clearSuspendScript(MACHINE_QUEUE, token), { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined);
}

async function ensureRunning(provider: Provider, initial: MachineInfo, signal?: AbortSignal): Promise<MachineInfo> {
  let current = initial;
  let wokeOnce = false;
  const deadline = performance.now() + WAKE_WAIT_MS;
  for (;;) {
    throwIfAborted(signal);
    if (current.state !== "running") {
      await provider.wake(current.id);
      wokeOnce = true;
      current = await provider.lookup({ id: current.id });
      if (current.state !== "running") continue;
    }
    const probe = await provider.exec(current.id, suspendStateScript(MACHINE_QUEUE), { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined);
    const out = probe && probe.code === 0 && !probe.timedOut ? probe.stdout.trim() : "";
    if (!out.startsWith("suspending")) {
      // If exec failed because suspension froze the VM mid-call, check lookup and wake it.
      if (!probe || probe.code !== 0 || probe.timedOut) {
        const after = await provider.lookup({ id: current.id });
        if (after.state !== "running") {
          current = after;
          continue;
        }
      }
      return current;
    }
    const token = out.split(/\s+/)[1];
    if (wokeOnce) {
      wokeOnce = false;
      if (token && isSuspendCompleted(token)) {
        await provider.exec(current.id, clearSuspendScript(MACHINE_QUEUE, token), { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined);
        return current;
      }
    }
    if (performance.now() >= deadline) {
      throw new Error(`Workspace ${current.id} remained reserved for suspension.`);
    }
    await sleepAbortable(Math.min(WAKE_POLL_MS, deadline - performance.now()), signal);
    current = await provider.lookup({ id: current.id });
    if (current.state === "paused" || current.state === "stopped") {
      throwIfAborted(signal);
      await provider.wake(current.id);
      if (token) {
        await provider.exec(current.id, clearSuspendScript(MACHINE_QUEUE, token), { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined);
      } else {
        wokeOnce = true;
      }
      current = await provider.lookup({ id: current.id });
      continue;
    }
  }
}

/** Control an existing workspace. Only up may wake it, and no action deletes or syncs it. */
export async function workspace(
  config: WorkspaceConfig,
  action: Action,
  signal?: AbortSignal,
  progress?: (message: string) => void,
  options?: WorkspaceOptions,
): Promise<MachineInfo> {
  const { provider, persistent } = config.machine;
  throwIfAborted(signal);
  if (action === "watch" && !config.idleCheck?.trim()) {
    throw new Error("workspace watch requires workspace.idleCheck. Use suspend after confirming external work is finished.");
  }
  const info = await provider.lookup(persistent);
  const { id } = info;
  if (action === "status") return info;
  if (action === "up") return ensureRunning(provider, info, signal);
  if (action !== "watch" && action !== "suspend") throw new Error("Invalid workspace action.");
  if (info.state === "paused" || info.state === "stopped") return info;
  if (!provider.suspend) throw new Error(`${provider.name} does not support workspace suspension.`);

  const deadline = performance.now() + (config.timeoutMinutes ?? 120) * 60_000;
  const grace = (config.idleSeconds ?? 120) * 1000;
  const reservationSeconds = Math.max(2, Math.round(options?.reservationSeconds ?? SUSPEND_RESERVATION_SECONDS));
  let idleSince: number | undefined;
  const readOnlyScript = `${queueBusyScript(MACHINE_QUEUE)}
bash -eo pipefail -c ${quote(config.idleCheck ?? "echo idle")}`;
  let current = info;
  for (;;) {
    throwIfAborted(signal);
    if (current.state !== "running") {
      if (current.state === "starting") throw new Error("Workspace is still starting.");
      return current;
    }
    const beforeExec = performance.now();
    if (beforeExec >= deadline) throw new Error("Workspace watch timed out.");
    const reserving =
      action === "suspend" || grace === 0 || (idleSince !== undefined && beforeExec - idleSince >= grace);
    const token = reserving ? randomUUID().slice(0, 12) : undefined;
    const script =
      token !== undefined
        ? reserveSuspendScript(MACHINE_QUEUE, token, reservationSeconds, config.idleCheck)
        : readOnlyScript;

    let result;
    try {
      result = await provider.exec(id, script, { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (error) {
      if (token) await clearReservationIfRunning(provider, id, token);
      throw error;
    }
    const status = result.stdout.trim();
    if (result.timedOut || result.code !== 0 || (status !== "busy" && status !== "idle")) {
      if (token) await clearReservationIfRunning(provider, id, token);
      throw new Error("Workspace idle check failed or did not return idle or busy. Refusing to suspend.");
    }
    if (signal?.aborted) {
      if (token && status === "idle") await clearReservationIfRunning(provider, id, token);
      throwIfAborted(signal);
    }
    const now = performance.now();
    if (now >= deadline) {
      if (token && status === "idle") await clearReservationIfRunning(provider, id, token);
      throw new Error("Workspace watch timed out.");
    }
    if (status === "busy") idleSince = undefined;
    else idleSince ??= now;

    if (reserving) {
      if (status === "idle" && token !== undefined) {
        options?.onSuspendSubmitted?.(id);
        const heartbeatController = new AbortController();
        let heartbeatStopped = false;
        let inflightTick: Promise<void> | undefined;
        let lookupInflight: Promise<MachineState | undefined> | undefined;
        let lookupStalled = false;
        const minLifetimeMs = (reservationSeconds - 1) * 1000;
        const renewIntervalMs = Math.max(200, Math.floor(minLifetimeMs / 4));
        const lookupTimeoutMs = Math.min(5_000, Math.max(100, Math.floor(minLifetimeMs / 4)));
        const renewTimeoutMs = Math.min(10_000, Math.max(1_000, Math.floor(minLifetimeMs / 2)));
        const renewScript = renewSuspendScript(MACHINE_QUEUE, token, reservationSeconds);
        let timer: ReturnType<typeof setInterval> | undefined;
        const cancelHeartbeat = () => {
          heartbeatStopped = true;
          if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
          }
          if (!heartbeatController.signal.aborted) heartbeatController.abort();
        };
        timer = setInterval(() => {
          if (heartbeatStopped || inflightTick) return;
          inflightTick = (async () => {
            if (!lookupInflight) {
              lookupStalled = false;
              const pending = provider
                .lookup({ id })
                .then(
                  m => {
                    if (m.state !== "running") cancelHeartbeat();
                    return m.state;
                  },
                  () => undefined,
                )
                .finally(() => {
                  if (lookupInflight === pending) {
                    lookupInflight = undefined;
                    lookupStalled = false;
                  }
                });
              lookupInflight = pending;
            }
            if (!lookupStalled && lookupInflight) {
              const timedOut = Symbol("timeout");
              let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
              let finishTimeout!: () => void;
              const timeoutPromise = new Promise<typeof timedOut>(resolve => {
                finishTimeout = () => resolve(timedOut);
                timeoutTimer = setTimeout(finishTimeout, lookupTimeoutMs);
                timeoutTimer.unref();
                heartbeatController.signal.addEventListener("abort", finishTimeout, { once: true });
              });
              let state: MachineState | undefined | typeof timedOut;
              try {
                state = await Promise.race([lookupInflight, timeoutPromise]);
              } finally {
                if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
                heartbeatController.signal.removeEventListener("abort", finishTimeout);
              }
              if (heartbeatStopped) return;
              if (state === timedOut) {
                lookupStalled = true;
              } else if (state !== undefined && state !== "running") {
                cancelHeartbeat();
                return;
              }
            }
            if (heartbeatStopped) return;
            const r = await provider.exec(id, renewScript, { timeoutMs: renewTimeoutMs }).catch(() => undefined);
            if (r && r.code === 0 && r.stdout.trim() === "lost") cancelHeartbeat();
          })().finally(() => {
            inflightTick = undefined;
          });
        }, renewIntervalMs);
        timer.unref();
        const stopHeartbeat = async () => {
          cancelHeartbeat();
          await inflightTick?.catch(() => undefined);
        };
        try {
          await provider.suspend(id);
          await stopHeartbeat();
          markSuspendCompleted(token);
        } catch (error) {
          await stopHeartbeat();
          await clearReservationIfRunning(provider, id, token);
          throw error;
        }
        return provider.lookup({ id });
      }
      if (action === "suspend") throw new Error("Workspace is busy. Refusing to suspend.");
    }

    if (!reserving && idleSince !== undefined && now - idleSince >= grace) {
      // Grace elapsed during the read-only probe; loop immediately to reserve before suspending.
      current = await provider.lookup({ id });
      continue;
    }

    progress?.(`Workspace ${id} is ${status}. Waiting for ${grace / 1000}s of idle time.`);
    const remaining = idleSince === undefined ? grace : grace - (now - idleSince);
    await sleepAbortable(Math.min(30_000, deadline - now, remaining), signal);
    current = await provider.lookup({ id });
  }
}
