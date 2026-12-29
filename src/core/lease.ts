import { randomUUID } from "node:crypto";
import { raceAbort, sleepAbortable, throwIfAborted } from "./abort.js";
import { log } from "./log.js";
import { quote } from "./shell.js";
import { observer } from "./telemetry.js";
import type { Machine } from "./machine.js";

/**
 * A first-come, first-served queue for one shared machine, kept on the machine itself so every
 * laptop and CI job that uses it shares one line. Each waiter keeps a ticket file fresh while it
 * waits; tickets that stop being refreshed (their waiter died) are dropped. The holder writes
 * `<expiry> <token>` to the lease file and renews it via a short heartbeat TTL so a dead or
 * killed holder stops blocking the queue within ~90s instead of holding it for the full job timeout.
 */
/** Runs on one shared machine wait in this queue, whatever command they are. */
export const MACHINE_QUEUE = "machine";

export const STALE_TICKET_SECONDS = 90;
export const STALE_LEASE_SECONDS = 90;
/** Heartbeat TTL for suspension reservations, renewed while suspension is in flight. */
export const SUSPEND_RESERVATION_SECONDS = 90;

const MAX_COMPLETED_SUSPEND_TOKENS = 100;
const completedSuspendTokens = new Set<string>();

/** Record positive proof that a suspension reservation token has already completed its provider suspend call. */
export function markSuspendCompleted(token: string): void {
  if (!token) return;
  completedSuspendTokens.add(token);
  if (completedSuspendTokens.size > MAX_COMPLETED_SUSPEND_TOKENS) {
    const oldest = completedSuspendTokens.values().next().value;
    if (oldest !== undefined) completedSuspendTokens.delete(oldest);
  }
}

/** True only when this process positively observed `token` finish `provider.suspend(id)`. */
export function isSuspendCompleted(token: string): boolean {
  return Boolean(token) && completedSuspendTokens.has(token);
}

export function tryScript(name: string, ticket: string, token: string, leaseSeconds: number): string {
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
mkdir -p "$d/queue"
exec 9>"$d/lock"
flock 9
now=$(date +%s)
touch "$d/queue/"${quote(ticket)}
for f in "$d/queue"/*; do
  [ -e "$f" ] || continue
  m=$(stat -c %Y "$f" 2>/dev/null || echo "$now")
  if [ $((now - m)) -gt ${STALE_TICKET_SECONDS} ]; then rm -f "$f"; fi
done
held=0
suspending=0
sowner=""
if [ -f "$d/lease" ]; then
  read -r exp owner < "$d/lease" || true
  if [ "\${exp:-0}" -gt "$now" ] && [ "\${owner:-}" != ${quote(token)} ]; then held=1; fi
fi
if [ -f "$d/suspend" ]; then
  sexp=0
  read -r sexp sowner < "$d/suspend" || true
  if [[ "$sexp" =~ ^[0-9]+$ ]] && [ "$sexp" -gt "$now" ]; then
    held=1
    suspending=1
  else
    rm -f "$d/suspend"
    sowner=""
  fi
fi
first=$(ls "$d/queue" | sort | head -n 1)
if [ "$first" = ${quote(ticket)} ] && [ "$held" = 0 ]; then
  if [ -d "$d/pids" ]; then
    for pf in "$d/pids"/*; do
      [ -e "$pf" ] || continue
      jowner=""; jpid=""
      read -r jowner jpid < "$pf" || true
      if [ "\${jowner:-}" = ${quote(token)} ]; then continue; fi
      if [ -n "$jpid" ] && kill -0 -- "-$jpid" 2>/dev/null; then
        kill -TERM -- "-$jpid" 2>/dev/null || true
        for _ in 1 2 3 4 5; do kill -0 -- "-$jpid" 2>/dev/null || break; sleep 0.2; done
        kill -KILL -- "-$jpid" 2>/dev/null || true
      fi
      rm -f "$pf"
    done
  fi
  echo "$((now + ${Math.max(1, Math.round(leaseSeconds))})) "${quote(token)} > "$d/lease"
  rm -f "$d/queue/"${quote(ticket)}
  echo acquired
  exit 0
fi
pos=$(ls "$d/queue" | sort | grep -n -x -F ${quote(ticket)} | cut -d: -f1)
if [ "$suspending" = 1 ]; then
  echo "wait $((\${pos:-1} - 1 + held)) suspending \${sowner}"
else
  echo "wait $((\${pos:-1} - 1 + held))"
fi`;
}

export function renewScript(name: string, token: string, leaseSeconds: number): string {
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
[ -d "$d" ] || { echo lost; exit 0; }
exec 9>"$d/lock"
flock 9
if [ -f "$d/lease" ]; then
  read -r exp owner < "$d/lease" || true
  if [ "\${owner:-}" = ${quote(token)} ]; then
    now=$(date +%s)
    echo "$((now + ${Math.max(1, Math.round(leaseSeconds))})) "${quote(token)} > "$d/lease"
    echo renewed
    exit 0
  fi
fi
echo lost`;
}

export function releaseScript(name: string, ticket: string, token: string): string {
  return `d="$HOME/.agenthaul/lease/"${quote(name)}
[ -d "$d" ] || exit 0
exec 9>"$d/lock"
flock 9
rm -f "$d/queue/"${quote(ticket)}
if [ -d "$d/pids" ]; then
  for pf in "$d/pids"/*; do
    [ -e "$pf" ] || continue
    jowner=""; jpid=""
    read -r jowner jpid < "$pf" || true
    if [ "\${jowner:-}" = ${quote(token)} ]; then
      if [ -n "$jpid" ] && kill -0 -- "-$jpid" 2>/dev/null; then
        kill -TERM -- "-$jpid" 2>/dev/null || true
        for _ in 1 2 3 4 5; do kill -0 -- "-$jpid" 2>/dev/null || break; sleep 0.2; done
        kill -KILL -- "-$jpid" 2>/dev/null || true
      fi
      rm -f "$pf"
    fi
  done
fi
if [ -f "$d/lease" ]; then
  read -r exp owner < "$d/lease" || true
  if [ "\${owner:-}" = ${quote(token)} ]; then rm -f "$d/lease"; fi
fi
true`;
}

export interface Lease {
  readonly name: string;
  readonly token: string;
  /** Aborts if heartbeat renewal detects that the lease was lost or expired remotely. */
  readonly signal: AbortSignal;
  /** Stop heartbeating without deleting the remote lease file (used when remote work could not be confirmed stopped). */
  abandon(): void;
  release(): Promise<void>;
}

export interface TakeLeaseOptions {
  /** Maximum total lease duration in minutes (hard upper bound even while heartbeating). */
  leaseMinutes: number;
  waitMinutes?: number;
  pollMs?: number;
  /** Short lease TTL in seconds refreshed by a background heartbeat while held. Default `STALE_LEASE_SECONDS` (90). */
  heartbeatSeconds?: number;
  /** Abort waiting immediately, stopping the poll loop and removing this waiter's queue ticket. */
  signal?: AbortSignal;
  /** Optional stage/progress callback (used by MCP `agenthaul_job` to surface queue status). */
  onProgress?: (message: string) => void;
}

/** Wait for the machine's queue named `name`, then hold it with heartbeat renewals up to `leaseMinutes`. */
export async function takeLease(
  machine: Machine,
  name: string,
  options: TakeLeaseOptions,
): Promise<Lease> {
  const { signal, onProgress } = options;
  throwIfAborted(signal);
  const token = randomUUID().slice(0, 12);
  const ticket = `${Date.now()}-${token}`;
  const deadline = Date.now() + (options.waitMinutes ?? 60) * 60_000;
  const maxLeaseSeconds = Math.max(1, Math.round(options.leaseMinutes * 60));
  const heartbeatSeconds = Math.max(1, Math.min(maxLeaseSeconds, Math.round(options.heartbeatSeconds ?? STALE_LEASE_SECONDS)));
  const quickTimeoutMs = Math.min(15_000, (machine.provider as { maxExecMs?: number } | undefined)?.maxExecMs ?? 15_000);
  const script = tryScript(name, ticket, token, heartbeatSeconds);
  const run = observer.getStore();

  let acquired = false;
  let released = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let releasePromise: Promise<void> | undefined;
  const lostController = new AbortController();

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const abandon = () => {
    released = true;
    stopHeartbeat();
    signal?.removeEventListener("abort", stopHeartbeat);
  };

  const release = async (): Promise<void> => {
    if (releasePromise) return releasePromise;
    abandon();
    releasePromise = (async () => {
      if (acquired) run?.line?.("stage", "Releasing machine lease");
      const result = await machine.sh(releaseScript(name, ticket, token), { timeoutMs: quickTimeoutMs }).catch(() => undefined);
      if (acquired && result?.ok) run?.lease("released");
    })();
    return releasePromise;
  };

  let last = "";
  let clearStaleAfterWake = machine.woke;
  let observedSuspendToken: string | undefined;
  for (;;) {
    throwIfAborted(signal);
    if (observedSuspendToken !== undefined) {
      const info = await raceAbort(machine.provider.lookup({ id: machine.id }), signal);
      if (info.state === "paused" || info.state === "stopped") {
        await raceAbort(machine.provider.wake(machine.id), signal);
        if (observedSuspendToken) {
          await raceAbort(
            machine.sh(clearSuspendScript(name, observedSuspendToken), { timeoutMs: quickTimeoutMs }),
            signal,
          ).catch(() => undefined);
        } else {
          clearStaleAfterWake = true;
        }
        observedSuspendToken = undefined;
      } else if (info.state === "starting") {
        if (Date.now() >= deadline) {
          await release();
          throw new Error(`Gave up waiting for machine ${machine.id} after ${options.waitMinutes ?? 60} minutes.`);
        }
        try {
          await sleepAbortable(options.pollMs ?? 1_000, signal);
        } catch (error) {
          if (signal?.aborted) await release();
          throw error;
        }
        continue;
      }
    }
    const attemptPromise = machine.must(script, { timeoutMs: quickTimeoutMs });
    let out: string;
    try {
      out = (await raceAbort(attemptPromise, signal)).trim();
    } catch (error) {
      if (signal?.aborted) {
        // Ensure a late-completing attempt that acquired or touched a ticket is always cleaned up.
        void attemptPromise.then(
          () => machine.sh(releaseScript(name, ticket, token), { timeoutMs: quickTimeoutMs }).catch(() => undefined),
          () => undefined,
        );
        await release();
        throw error;
      }
      // If a concurrent suspension froze the machine while exec was in flight, wake it and retry.
      const info = await raceAbort(machine.provider.lookup({ id: machine.id }), signal).catch(() => undefined);
      if (info && info.state !== "running") {
        if (info.state === "paused" || info.state === "stopped") {
          await raceAbort(machine.provider.wake(machine.id), signal);
          if (observedSuspendToken) {
            await raceAbort(
              machine.sh(clearSuspendScript(name, observedSuspendToken), { timeoutMs: quickTimeoutMs }),
              signal,
            ).catch(() => undefined);
          } else {
            clearStaleAfterWake = true;
          }
          observedSuspendToken = undefined;
          continue;
        }
        if (Date.now() >= deadline) {
          await release();
          throw new Error(`Gave up waiting for machine ${machine.id} after ${options.waitMinutes ?? 60} minutes.`, {
            cause: error,
          });
        }
        try {
          await sleepAbortable(options.pollMs ?? 1_000, signal);
        } catch (sleepError) {
          if (signal?.aborted) await release();
          throw sleepError;
        }
        continue;
      }
      throw error;
    }

    if (out === "acquired") {
      acquired = true;
      if (signal?.aborted) {
        await release();
        throwIfAborted(signal);
      }
      const maxExpiryMs = Date.now() + maxLeaseSeconds * 1000;
      let leaseExpiresAtMs = Date.now() + heartbeatSeconds * 1000;
      if (heartbeatSeconds < maxLeaseSeconds) {
        const intervalMs = Math.max(250, Math.floor((heartbeatSeconds * 1000) / 3));
        heartbeatTimer = setInterval(() => {
          if (released || signal?.aborted) {
            stopHeartbeat();
            return;
          }
          const remainingSeconds = Math.ceil((maxExpiryMs - Date.now()) / 1000);
          if (remainingSeconds <= 0) {
            stopHeartbeat();
            lostController.abort(new Error(`Machine lease on ${machine.id} reached its maximum lifetime.`));
            return;
          }
          const nextSeconds = Math.min(heartbeatSeconds, remainingSeconds);
          void machine.sh(renewScript(name, token, nextSeconds), { timeoutMs: quickTimeoutMs }).then(
            (r) => {
              if (released) return;
              const status = r.stdout.trim();
              if (r.ok && status === "renewed") {
                leaseExpiresAtMs = Date.now() + nextSeconds * 1000;
              } else if (r.ok && status === "lost") {
                stopHeartbeat();
                lostController.abort(new Error(`Lost machine lease on ${machine.id}.`));
              } else if (Date.now() >= leaseExpiresAtMs) {
                stopHeartbeat();
                lostController.abort(new Error(`Machine lease on ${machine.id} expired after failed heartbeat renewal.`));
              }
            },
            () => {
              if (!released && Date.now() >= leaseExpiresAtMs) {
                stopHeartbeat();
                lostController.abort(new Error(`Machine lease on ${machine.id} expired after failed heartbeat renewal.`));
              }
            },
          );
        }, intervalMs);
        heartbeatTimer.unref();
        signal?.addEventListener("abort", stopHeartbeat, { once: true });
      }
      run?.lease("acquired");
      run?.line?.("stage", "Machine lease acquired");
      try {
        onProgress?.("Machine lease acquired");
      } catch (error) {
        await release();
        throw error;
      }
      return { name, token, signal: lostController.signal, abandon, release };
    }

    const waitParts = out.split(/\s+/);
    const ahead = waitParts[1] ?? out.replace(/^wait /, "");
    const suspending = waitParts[2] === "suspending";
    const suspendOwner = suspending ? (waitParts[3] ?? "") : undefined;
    if (clearStaleAfterWake) {
      clearStaleAfterWake = false;
      if (suspending && suspendOwner && isSuspendCompleted(suspendOwner)) {
        await raceAbort(
          machine.sh(clearSuspendScript(name, suspendOwner), { timeoutMs: quickTimeoutMs }),
          signal,
        ).catch(() => undefined);
        observedSuspendToken = undefined;
        continue;
      }
    }
    observedSuspendToken = suspendOwner;
    const waitKey = suspending ? `${ahead}:suspending` : ahead;
    if (waitKey !== last) {
      const message = suspending
        ? `Waiting for machine ${machine.id}: suspension in progress.`
        : `Waiting for machine ${machine.id}: ${ahead} run(s) ahead in the queue.`;
      run?.lease("queued", Number(ahead));
      run?.line?.("stage", suspending ? "Queued · suspension in progress" : `Queued · ${ahead} ahead`);
      try {
        onProgress?.(message);
      } catch (error) {
        await release();
        throw error;
      }
      log(message);
      last = waitKey;
    }
    if (Date.now() >= deadline) {
      await release();
      throw new Error(`Gave up waiting for machine ${machine.id} after ${options.waitMinutes ?? 60} minutes.`);
    }
    try {
      await sleepAbortable(options.pollMs ?? (suspending ? 1_000 : 5_000), signal);
    } catch (error) {
      if (signal?.aborted) {
        await release();
      }
      throw error;
    }
  }
}

function queueBusyCheckFunction(ignoreSuspendToken?: string): string {
  const ignoreClause =
    ignoreSuspendToken !== undefined ? ` && [ "\${owner:-}" != ${quote(ignoreSuspendToken)} ]` : "";
  return `check_queue_state() {
  local now expiry owner ticket modified pf jowner jpid
  now=$(date +%s)
  if [ -f "$d/lease" ]; then
    expiry=""; owner=""
    read -r expiry owner < "$d/lease" || true
    [[ "$expiry" =~ ^[0-9]+$ ]] || return 2
    if [ "$expiry" -gt "$now" ]; then return 1; fi
  fi
  if [ -f "$d/suspend" ]; then
    expiry=""; owner=""
    read -r expiry owner < "$d/suspend" || true
    [[ "$expiry" =~ ^[0-9]+$ ]] || return 2
    if [ "$expiry" -gt "$now" ]${ignoreClause}; then return 1; fi
  fi
  for ticket in "$d/queue"/*; do
    [ -e "$ticket" ] || continue
    modified=$(stat -c %Y "$ticket")
    if [ $((now - modified)) -le ${STALE_TICKET_SECONDS} ]; then return 1; fi
  done
  if [ -d "$d/pids" ]; then
    for pf in "$d/pids"/*; do
      [ -e "$pf" ] || continue
      jowner=""; jpid=""
      read -r jowner jpid < "$pf" || true
      if [ -n "$jpid" ]; then
        [[ "$jpid" =~ ^[0-9]+$ ]] || return 2
        if kill -0 -- "-$jpid" 2>/dev/null; then return 1; fi
      fi
    done
  fi
  return 0
}`;
}

/** Prefix an idle probe with a read-only check for live queue holders, waiters, suspensions, and fenced process groups. */
export function queueBusyScript(name: string): string {
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
${queueBusyCheckFunction()}
if [ -d "$d" ]; then
  state_rc=0
  {
    flock 9
    check_queue_state || state_rc=$?
  } 9>"$d/lock"
  if [ "$state_rc" = 1 ]; then echo busy; exit 0; fi
  if [ "$state_rc" != 0 ]; then exit 1; fi
fi`;
}

/** Read-only script that prints the current queue depth (active holder + non-stale waiters). */
export function queueDepthScript(name: string): string {
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
if [ ! -d "$d" ]; then echo 0; exit 0; fi
exec 9>"$d/lock"
flock 9
now=$(date +%s)
held=0
if [ -f "$d/lease" ]; then
  read -r exp _ < "$d/lease" || true
  if [[ "\${exp:-0}" =~ ^[0-9]+$ ]] && [ "\${exp:-0}" -gt "$now" ]; then held=1; fi
fi
if [ "$held" = 0 ] && [ -f "$d/suspend" ]; then
  read -r sexp _ < "$d/suspend" || true
  if [[ "\${sexp:-0}" =~ ^[0-9]+$ ]] && [ "\${sexp:-0}" -gt "$now" ]; then held=1; fi
fi
waiting=0
if [ -d "$d/queue" ]; then
  for f in "$d/queue"/*; do
    [ -e "$f" ] || continue
    m=$(stat -c %Y "$f" 2>/dev/null || echo "$now")
    if [ $((now - m)) -le ${STALE_TICKET_SECONDS} ]; then
      waiting=$((waiting + 1))
    fi
  done
fi
echo $((held + waiting))`;
}

/** Inspect the current FIFO queue depth (active holder + non-stale waiters) on a machine. */
export async function queueDepth(machine: Machine, name: string): Promise<number> {
  const r = await machine.sh(queueDepthScript(name), { timeoutMs: Math.min(30_000, machine.provider.maxExecMs) });
  if (!r.ok) {
    throw new Error(`Could not inspect queue depth for ${name} on ${machine.id}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
  }
  const depth = Number.parseInt(r.stdout.trim(), 10);
  return Number.isFinite(depth) && depth >= 0 ? depth : 0;
}

/**
 * Atomically verify no active lease, waiter, suspension, or fenced process group exists, reserve
 * suspension on the queue, optionally run an external idle probe while holding the reservation,
 * and re-verify before returning `idle`. Cleans up its reservation if busy, failed, or interrupted.
 */
export function reserveSuspendScript(
  name: string,
  token: string,
  reserveSeconds: number = SUSPEND_RESERVATION_SECONDS,
  probeScript?: string,
): string {
  const ttl = Math.max(1, Math.round(reserveSeconds));
  const quotedToken = quote(token);
  const base = `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
mkdir -p "$d/queue"
${queueBusyCheckFunction(token)}
cleanup_suspend() {
  {
    flock 8
    if [ -f "$d/suspend" ]; then
      _exp=""; _owner=""
      read -r _exp _owner < "$d/suspend" || true
      if [ "\${_owner:-}" = ${quotedToken} ]; then rm -f "$d/suspend"; fi
    fi
  } 8>"$d/lock" 2>/dev/null || true
}
reserved=0
state_rc=0
{
  flock 9
  check_queue_state || state_rc=$?
  if [ "$state_rc" = 0 ]; then
    now=$(date +%s)
    echo "$((now + ${ttl})) "${quotedToken} > "$d/suspend"
    reserved=1
  fi
} 9>"$d/lock"
if [ "$state_rc" = 1 ]; then echo busy; exit 0; fi
if [ "$state_rc" != 0 ]; then exit 1; fi`;

  if (!probeScript) {
    return `${base}
echo idle`;
  }

  return `${base}
trap 'if [ "$reserved" = 1 ]; then cleanup_suspend; fi' EXIT
probe_rc=0
probe_out=$(bash -eo pipefail -c ${quote(probeScript)}) || probe_rc=$?
probe_status="\${probe_out#"\${probe_out%%[![:space:]]*}"}"
probe_status="\${probe_status%"\${probe_status##*[![:space:]]}"}"
if [ "$probe_rc" != 0 ] || { [ "$probe_status" != idle ] && [ "$probe_status" != busy ]; }; then
  exit 1
fi
if [ "$probe_status" = busy ]; then
  echo busy
  exit 0
fi
final_status=fail
{
  flock 9
  _exp=""; _owner=""
  if [ -f "$d/suspend" ]; then read -r _exp _owner < "$d/suspend" || true; fi
  if [ "\${_owner:-}" = ${quotedToken} ]; then
    recheck_rc=0
    check_queue_state || recheck_rc=$?
    if [ "$recheck_rc" = 0 ]; then
      now=$(date +%s)
      echo "$((now + ${ttl})) "${quotedToken} > "$d/suspend"
      final_status=idle
    elif [ "$recheck_rc" = 1 ]; then
      rm -f "$d/suspend"
      final_status=busy
    else
      rm -f "$d/suspend"
      final_status=fail
    fi
  fi
  reserved=0
} 9>"$d/lock"
if [ "$final_status" = idle ]; then echo idle; exit 0; fi
if [ "$final_status" = busy ]; then echo busy; exit 0; fi
exit 1`;
}

/** Extend an active suspension reservation only if `token` still owns it; never recreates a cleared reservation. */
export function renewSuspendScript(
  name: string,
  token: string,
  reserveSeconds: number = SUSPEND_RESERVATION_SECONDS,
): string {
  const ttl = Math.max(1, Math.round(reserveSeconds));
  const quotedToken = quote(token);
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
[ -f "$d/suspend" ] || { echo lost; exit 0; }
{
  flock 9
  if [ -f "$d/suspend" ]; then
    _exp=""; _owner=""
    read -r _exp _owner < "$d/suspend" || true
    if [ "\${_owner:-}" = ${quotedToken} ]; then
      now=$(date +%s)
      echo "$((now + ${ttl})) "${quotedToken} > "$d/suspend"
      echo renewed
      exit 0
    fi
  fi
  echo lost
} 9>"$d/lock"`;
}

/** Clear a suspension reservation (matching `token` when supplied). */
export function clearSuspendScript(name: string, token?: string): string {
  const remove =
    token !== undefined
      ? `_exp=""; _owner=""
    read -r _exp _owner < "$d/suspend" || true
    if [ "\${_owner:-}" = ${quote(token)} ]; then rm -f "$d/suspend"; fi`
      : `rm -f "$d/suspend"`;
  return `d="$HOME/.agenthaul/lease/"${quote(name)}
[ -f "$d/suspend" ] || exit 0
{
  flock 9
  if [ -f "$d/suspend" ]; then
    ${remove}
  fi
} 9>"$d/lock"
true`;
}

/** Read-only check for an active suspension reservation on the queue. */
export function suspendStateScript(name: string): string {
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
[ -f "$d/suspend" ] || { echo clear; exit 0; }
{
  flock 9
  if [ -f "$d/suspend" ]; then
    now=$(date +%s)
    expiry=""; owner=""
    read -r expiry owner < "$d/suspend" || true
    if [[ "$expiry" =~ ^[0-9]+$ ]] && [ "$expiry" -gt "$now" ]; then
      echo "suspending $owner"
      exit 0
    fi
  fi
  echo clear
} 9>"$d/lock"`;
}
