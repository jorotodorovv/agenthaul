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
export const STALE_TICKET_SECONDS = 90;
export const STALE_LEASE_SECONDS = 90;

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
if [ -f "$d/lease" ]; then
  read -r exp owner < "$d/lease" || true
  if [ "\${exp:-0}" -gt "$now" ] && [ "\${owner:-}" != ${quote(token)} ]; then held=1; fi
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
echo "wait $((\${pos:-1} - 1 + held))"`;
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
  for (;;) {
    throwIfAborted(signal);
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

    const ahead = out.replace(/^wait /, "");
    if (ahead !== last) {
      const message = `Waiting for machine ${machine.id}: ${ahead} run(s) ahead in the queue.`;
      run?.lease("queued", Number(ahead));
      run?.line?.("stage", `Queued · ${ahead} ahead`);
      try {
        onProgress?.(message);
      } catch (error) {
        await release();
        throw error;
      }
      log(message);
      last = ahead;
    }
    if (Date.now() >= deadline) {
      await release();
      throw new Error(`Gave up waiting for machine ${machine.id} after ${options.waitMinutes ?? 60} minutes.`);
    }
    try {
      await sleepAbortable(options.pollMs ?? 5_000, signal);
    } catch (error) {
      if (signal?.aborted) {
        await release();
      }
      throw error;
    }
  }
}

/** Prefix an idle probe with a read-only check for live queue holders and waiters. */
export function queueBusyScript(name: string): string {
  return `set -e
d="$HOME/.agenthaul/lease/"${quote(name)}
if [ -d "$d" ]; then
  {
    flock 9
    now=$(date +%s)
    if [ -f "$d/lease" ]; then
      read -r expiry owner < "$d/lease"
      [[ "$expiry" =~ ^[0-9]+$ ]] || exit 1
      if [ "$expiry" -gt "$now" ]; then echo busy; exit 0; fi
    fi
    for ticket in "$d/queue"/*; do
      [ -e "$ticket" ] || continue
      modified=$(stat -c %Y "$ticket")
      if [ $((now - modified)) -le ${STALE_TICKET_SECONDS} ]; then echo busy; exit 0; fi
    done
  } 9>"$d/lock"
fi`;
}
