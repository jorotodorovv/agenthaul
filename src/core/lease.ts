import { randomUUID } from "node:crypto";
import { log, sleep } from "./log.js";
import { observer } from "./telemetry.js";
import type { Machine } from "./machine.js";

/**
 * A first-come, first-served queue for one shared machine, kept on the machine itself so every
 * laptop and CI job that uses it shares one line. Each waiter keeps a ticket file fresh while it
 * waits; tickets that stop being refreshed (their waiter died) are dropped. The holder writes
 * `<expiry> <token>` to the lease file; an expired lease no longer blocks anyone.
 */
export const STALE_TICKET_SECONDS = 90;

export function tryScript(name: string, ticket: string, token: string, leaseSeconds: number): string {
  return `set -e
d="$HOME/.agenthaul/lease/${name}"
mkdir -p "$d/queue"
exec 9>"$d/lock"
flock 9
now=$(date +%s)
touch "$d/queue/${ticket}"
for f in "$d/queue"/*; do
  [ -e "$f" ] || continue
  m=$(stat -c %Y "$f" 2>/dev/null || echo "$now")
  if [ $((now - m)) -gt ${STALE_TICKET_SECONDS} ]; then rm -f "$f"; fi
done
held=0
if [ -f "$d/lease" ]; then
  read -r exp owner < "$d/lease" || true
  if [ "\${exp:-0}" -gt "$now" ] && [ "\${owner:-}" != "${token}" ]; then held=1; fi
fi
first=$(ls "$d/queue" | sort | head -n 1)
if [ "$first" = "${ticket}" ] && [ "$held" = 0 ]; then
  echo "$((now + ${leaseSeconds})) ${token}" > "$d/lease"
  rm -f "$d/queue/${ticket}"
  echo acquired
  exit 0
fi
pos=$(ls "$d/queue" | sort | grep -n -x -F "${ticket}" | cut -d: -f1)
echo "wait $((\${pos:-1} - 1 + held))"`;
}

export function releaseScript(name: string, ticket: string, token: string): string {
  return `d="$HOME/.agenthaul/lease/${name}"
[ -d "$d" ] || exit 0
exec 9>"$d/lock"
flock 9
rm -f "$d/queue/${ticket}"
if [ -f "$d/lease" ]; then
  read -r exp owner < "$d/lease" || true
  if [ "\${owner:-}" = "${token}" ]; then rm -f "$d/lease"; fi
fi
true`;
}

export interface Lease {
  release(): Promise<void>;
}

/** Wait for the machine's queue named `name`, then hold it for at most `leaseMinutes`. */
export async function takeLease(
  machine: Machine,
  name: string,
  options: { leaseMinutes: number; waitMinutes?: number; pollMs?: number },
): Promise<Lease> {
  const token = randomUUID().slice(0, 12);
  const ticket = `${Date.now()}-${token}`;
  const deadline = Date.now() + (options.waitMinutes ?? 60) * 60_000;
  const script = tryScript(name, ticket, token, options.leaseMinutes * 60);
  const run = observer.getStore();
  const release = async () => {
    run?.line?.("stage", "Releasing machine lease");
    const result = await machine.sh(releaseScript(name, ticket, token)).catch(() => undefined);
    if (result?.ok) run?.lease("released");
  };
  let last = "";
  for (;;) {
    const out = (await machine.must(script)).trim();
    if (out === "acquired") {
      run?.lease("acquired");
      run?.line?.("stage", "Machine lease acquired");
      return { release };
    }
    const ahead = out.replace(/^wait /, "");
    if (ahead !== last) {
      run?.lease("queued",Number(ahead));
      run?.line?.("stage", `Queued · ${ahead} ahead`);
      log(`Waiting for machine ${machine.id}: ${ahead} run(s) ahead in the queue.`);
      last = ahead;
    }
    if (Date.now() >= deadline) {
      await release();
      throw new Error(`Gave up waiting for machine ${machine.id} after ${options.waitMinutes ?? 60} minutes.`);
    }
    await sleep(options.pollMs ?? 5_000);
  }
}
