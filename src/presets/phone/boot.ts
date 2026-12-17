import type { ShResult } from "../../core/machine.js";
import { quote } from "../../core/shell.js";

// Keep the shared deadline and one remote round trip. /proc/uptime measures
// guest elapsed time independently of wall-clock changes and provider latency.
export function waitScript(adb: string, limit: number): string {
  return `end=$((SECONDS + ${quote(String(limit))})); a=${quote(adb)}
mark() {
  read -r uptime _ < /proc/uptime && echo "agenthaul-boot $1 $uptime"
}
mark start
trap 'mark end' EXIT
connected=no
booted=no
while :; do
  if prop=$(timeout 10 "$a" shell getprop sys.boot_completed 2>/dev/null); then
    if [ "$connected" = no ]; then mark adb; connected=yes; fi
    if [ "\${prop%$'\\r'}" = 1 ]; then
      if [ "$booted" = no ]; then mark android; booted=yes; fi
      if timeout 10 "$a" shell timeout 5 ping -c 1 -W 2 dns.google >/dev/null 2>&1; then mark network; break; fi
    fi
  fi
  pgrep -f '[q]emu-system' >/dev/null || pgrep -f '[e]mulator -avd' >/dev/null || { echo 'The emulator stopped before it finished booting.' >&2; exit 2; }
  [ "$SECONDS" -lt "$end" ] || { echo "Not booted and online after ${quote(String(limit))}s." >&2; exit 1; }
  sleep 2
done
timeout 15 "$a" shell settings put global window_animation_scale 0 || true
timeout 15 "$a" shell settings put global transition_animation_scale 0 || true
timeout 15 "$a" shell settings put global animator_duration_scale 0 || true
timeout 15 "$a" shell input keyevent KEYCODE_WAKEUP || true
timeout 15 "$a" shell wm dismiss-keyguard || true`;
}

export function bootOutcome(r: ShResult) {
  const marks = new Map<string, number>();
  for (const [, name, value] of r.stdout.matchAll(/^agenthaul-boot (start|adb|android|network|end) (\d+\.\d+)$/gm)) {
    if (name) marks.set(name, Math.round(Number(value) * 1000));
  }
  function duration(from: string, to: string) {
    const start = marks.get(from);
    const end = marks.get(to) ?? marks.get("end");
    return start !== undefined && end !== undefined && end >= start ? end - start : undefined;
  }
  const reason = r.ok ? undefined : r.timedOut ? "exec timeout" : r.code === 2 ? "emulator stopped"
    : r.code !== 1 || !marks.has("start") ? "boot failed"
    : !marks.has("adb") ? "ADB timeout" : !marks.has("android") ? "Android timeout" : "network timeout";
  return {
    failed: !r.ok,
    reason,
    adbMs: duration("start", "adb"),
    androidMs: duration("adb", "android"),
    networkMs: duration("android", "network"),
    unlockMs: duration("network", "end"),
  } as const;
}
