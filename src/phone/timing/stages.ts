import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { log } from "../host.js";
import { timingPath, appendTiming } from "../store/timing.js";


// Only fixed names and numeric measurements cross this boundary. In particular,
// never persist commands, hook arguments, tool output or exception messages.
type Stage =
  | "verify" | "image lookup" | "image lock" | "image rebuild" | "image stage" | "image validate" | "image promote" | "image cleanup"
  | "VM create" | "first exec (KVM)" | "snapshot lookup" | "Quick Boot" | "emulator stop"
  | "cold boot" | "AVD locks" | "boot UI" | "Expo Go check" | "Expo Go install" | "phone reuse" | "phone health" | "phone reset"
  | "prepare" | "actions"
  | "Maestro setup" | "Maestro startup" | "Maestro flow" | "download" | "logcat"
  | "publish" | "PR comment" | "PR artifact" | "cleanup" | "keep phone";

interface Outcome {
  failed?: boolean;
  reason?: undefined | "disabled" | "missing" | "cached" | "stale" | "quarantined" | "cold-storage" | "auto-recovered" | "recovery skipped"
    | "emulator stopped" | "snapshot load failed" | "exec timeout"
    | "ADB timeout" | "Android timeout" | "network timeout" | "boot failed" | "no flow marker"
    | "offline cache" | "network" | "reused" | "booted" | "unhealthy" | "expired" | "busy";
  adbMs?: number | undefined;
  androidMs?: number | undefined;
  networkMs?: number | undefined;
  unlockMs?: number | undefined;
}

interface Run {
  id: string;
  start: number;
  file: string | undefined;
  progress: ((message: string) => void) | undefined;
}

const scope = new AsyncLocalStorage<Run>();

export function timeVerification<T extends { ok: boolean }>(
  progress: Run["progress"],
  fn: (runId: string) => Promise<T>,
): Promise<T> {
  const file = timingPath();
  const run = { id: randomUUID(), start: performance.now(), file, progress };
  return scope.run(run, () => timed("verify", () => fn(run.id), (r) => ({ failed: !r.ok })));
}

/**
 * Run a phone lifecycle operation (`phoneUp`, `phone.maestro`, snapshot capture/restore) with an active
 * progress scope so `startStage`/`timed`/`phoneProgress` stream live updates without writing to the verify timing log.
 */
export function withPhoneProgress<T>(
  progress: Run["progress"],
  fn: () => Promise<T>,
): Promise<T> {
  if (!progress || scope.getStore()) return fn();
  const run: Run = { id: randomUUID(), start: performance.now(), file: undefined, progress };
  return scope.run(run, fn);
}

export function phoneProgress(message: string): void {
  try {
    scope.getStore()?.progress?.(message);
  } catch {
    // Losing a progress listener must never prevent cleanup.
  }
}

export function startStage(stage: Stage): (outcome?: Outcome) => void {
  const run = scope.getStore();
  if (!run) return () => {};
  const start = performance.now();

  const record = (status: "start" | "ok" | "failed", outcome: Outcome = {}) => {
    const now = performance.now();
    const durationMs = status === "start" ? undefined : Math.round(now - start);
    const { failed: _, reason, ...metrics } = outcome;
    if (run.file) {
      const row = {
        runId: run.id, at: new Date().toISOString(), elapsedMs: Math.round(now - run.start),
        stage, status, durationMs, reason, ...metrics,
      };
      try {
        appendTiming(run.file, row);
      } catch {
        run.file = undefined;
        log("Could not write phone timings. Continuing without a local trace.");
      }
    }
    const label = stage === "verify" ? `verify ${run.id}` : stage;
    const details: string[] = reason ? [reason] : [];
    for (const [key, ms] of Object.entries(metrics)) {
      if (ms !== undefined) details.push(`${key.slice(0, -2)} ${(ms / 1000).toFixed(1)}s`);
    }
    const message = durationMs === undefined ? `${label}...` :
      `${label} ${status} ${(durationMs / 1000).toFixed(1)}s${details.length ? ` (${details.join(", ")})` : ""}`;
    if (durationMs !== undefined || stage === "verify") log(`[phone] ${message}`);
    phoneProgress(message);
  };

  record("start");
  return (outcome) => record(outcome?.failed ? "failed" : "ok", outcome);
}

export async function timed<T>(stage: Stage, fn: () => T | Promise<T>, outcome?: (value: T) => Outcome): Promise<T> {
  const end = startStage(stage);
  try {
    const value = await fn();
    end(outcome?.(value));
    return value;
  } catch (error) {
    end({ failed: true });
    throw error;
  }
}
