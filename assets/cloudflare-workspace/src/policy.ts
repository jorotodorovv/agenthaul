import { ApiFailure, type Observation } from "./providers/instabox.js";

export interface Workspace {
  id: string;
  name: string;
  mode: "always-on" | "on-demand";
}

export interface Power {
  observe(): Promise<Observation>;
  power(action: "wake" | "start" | "resume", nonce: string): Promise<string | null>;
  operation(id: string): Promise<string>;
  activity(busy: boolean): Promise<void>;
}

export type Activity = "idle" | "busy" | "unknown";
export type Command = { action: "hold" | "up" | "cancel" } | { action: "schedule"; at: number };

interface Wake {
  kind: "up" | "schedule" | "recover";
  nonce: string;
  due: number;
  attempts: number;
  operation?: string;
  submitted?: boolean;
}

export interface State {
  id: string;
  policy: "standby" | "enabled" | "held";
  recent: string[];
  pending?: Wake;
  lastResult?: string;
  lastObservation?: Observation & { at: number };
  heartbeat?: { at: number; activity: Activity; bootId: string };
  leaseUntil?: number;
}

const interval = 300_000;

export function command(state: State, input: Command, nonce: string, now: number): string | undefined {
  if (state.recent.includes(nonce)) return;
  if (input.action === "schedule") {
    if (state.policy === "held") return "Automatic wakes are held. Use up to release.";
    if (state.pending) return "A wake is already pending.";
    if (input.at <= now || input.at > now + 90 * 86400_000) return "Schedule a future time within 90 days.";
    state.pending = { kind: "schedule", nonce, due: input.at, attempts: 0 };
  } else if (input.action === "cancel") {
    if (state.pending?.kind === "schedule") delete state.pending;
  } else {
    delete state.pending;
    state.policy = input.action === "hold" ? "held" : "enabled";
    if (input.action === "up") state.pending = { kind: "up", nonce, due: now, attempts: 0 };
  }
  state.recent = [...state.recent.slice(-63), nonce];
  state.lastResult = input.action;
  return;
}

export function nextAlarm(state: State): number | undefined {
  if (state.policy === "held") return;
  return state.pending?.due;
}

export function retryAlarm(state: State, now: number): number | undefined {
  const due = nextAlarm(state);
  return due === undefined ? undefined : Math.max(due, now + interval);
}

export async function tick(state: State, mode: Workspace["mode"], api: Power, now: number): Promise<void> {
  const wake = state.pending;
  if (!wake || wake.due > now || state.policy === "held") return;
  const monitor = mode === "always-on" && state.policy === "enabled";
  if (wake.kind === "recover" && !monitor) {
    delete state.pending;
    return;
  }
  const finish = (result: string, minDue = now + interval) => {
    state.lastResult = result;
    if (monitor) {
      state.pending = { kind: "recover", nonce: crypto.randomUUID(), due: Math.max(now + interval, minDue), attempts: 0 };
    } else {
      delete state.pending;
    }
  };
  wake.attempts++;
  try {
    const vm = await api.observe();
    state.lastObservation = { ...vm, at: now };
    if (vm.state === "running" && vm.ready) return finish("ready");
    if (vm.state === "error" || vm.state === "deleted") return finish("machine unavailable");
    if (vm.hostUnreachable) throw new ApiFailure(503);
    if (wake.attempts >= 12) return finish("wake retries exhausted");
    if (wake.operation) {
      const result = await api.operation(wake.operation);
      if (result === "failed") return finish("operation failed");
    } else if (!wake.submitted && (vm.state === "stopped" || vm.state === "suspended")) {
      if (wake.kind !== "up" && !vm.autoPaused) return finish("manual shutdown respected");
      const action = wake.kind === "up" ? (vm.state === "stopped" ? "start" : "resume") : "wake";
      const operation = await api.power(action, wake.nonce);
      if (operation) wake.operation = operation;
      wake.submitted = true;
    }
    state.lastResult = "waiting for readiness";
    wake.due = now + 10_000;
  } catch (error) {
    const status = error instanceof ApiFailure ? error.status : 0;
    const retryAfter = error instanceof ApiFailure ? error.retryAfterMs : 0;
    state.lastResult = status ? `provider HTTP ${status}` : "provider unreachable";
    if (status >= 400 && status < 500 && ![408, 409, 429].includes(status)) return finish(state.lastResult, now + retryAfter);
    const backoff = Math.min(300_000, 5000 * 2 ** (wake.attempts - 1));
    wake.due = now + Math.max(retryAfter, backoff);
  }
  if (wake.attempts >= 12) finish("wake retries exhausted", wake.due);
}
