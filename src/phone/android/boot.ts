import { type ShResult, quote } from "../host.js";

export interface WaitScriptOptions {
  /** Hard ceiling in seconds when boot milestones (`adb`, `android`) extend the initial `limit`. */
  maxLimit?: number;
  /** Seconds added from elapsed time when a milestone is reached, capped at `maxLimit`. Default `min(limit, 60)`. */
  phaseGraceSeconds?: number;
  /** When set, detect emulator snapshot load failure messages early during Quick Boot. */
  quickBootSnapshot?: string;
  /** Optional log file path to inspect for early fatal snapshot load failures (non-systemd fallback). */
  logFile?: string;
  /** Optional ISO / journalctl --since timestamp for inspecting only the current emulator start. */
  since?: string;
}

// Keep the shared deadline and one remote round trip. /proc/uptime measures
// guest elapsed time independently of wall-clock changes and provider latency.
// Milestones (`adb`, `android`) extend `end` up to `hard_end` so a slow but
// actively booting Quick Boot snapshot is not killed right after connecting.
export function waitScript(adb: string, limit: number, options: WaitScriptOptions = {}): string {
  const maxLimit = Math.max(limit, options.maxLimit ?? limit);
  const grace = maxLimit > limit ? Math.max(0, Math.min(options.phaseGraceSeconds ?? Math.min(limit, 60), maxLimit)) : 0;
  const qbSnap = options.quickBootSnapshot ?? "";
  const logFile = options.logFile ?? "/tmp/agenthaul-emulator.log";
  const since = options.since ?? "";
  return `end=$((SECONDS + ${quote(String(limit))})); hard_end=$((SECONDS + ${quote(String(maxLimit))})); grace=${quote(String(grace))}; a=${quote(adb)}; qb_snap=${quote(qbSnap)}; emu_log=${quote(logFile)}; since=${quote(since)}
extend() {
  local next=$((SECONDS + grace))
  [ "$next" -gt "$hard_end" ] && next=$hard_end
  [ "$next" -gt "$end" ] && end=$next
}
mark() {
  read -r uptime _ < /proc/uptime && echo "agenthaul-boot $1 $uptime"
}
check_emulator() {
  if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
    if systemctl is-failed --quiet agenthaul-emulator 2>/dev/null; then
      echo 'The emulator unit failed before it finished booting.' >&2
      exit 2
    fi
  fi
  # A cold systemd launch can be between the emulator wrapper and qemu.
  systemctl is-active --quiet agenthaul-emulator 2>/dev/null ||
    pgrep -f '[q]emu-system.*-avd' >/dev/null || pgrep -f '[e]mulator -avd' >/dev/null || { echo 'The emulator stopped before it finished booting.' >&2; exit 2; }
  if [ -n "$qb_snap" ] && [ "$connected" = no ]; then
    local snap_err=""
    if command -v journalctl >/dev/null && [ -d /run/systemd/system ] && [ -n "$since" ]; then
      snap_err="$(sudo -n journalctl -u agenthaul-emulator --since "$since" --no-pager 2>/dev/null || journalctl -u agenthaul-emulator --since "$since" --no-pager 2>/dev/null || true)"
    elif [ -f "$emu_log" ]; then
      snap_err="$(cat "$emu_log" 2>/dev/null || true)"
    fi
    if printf '%s\n' "$snap_err" | grep -qE "Failed to load snapshot|FATAL|cannot open snapshot|Snapshot .* does not exist"; then
      echo "Quick Boot snapshot '$qb_snap' failed to load." >&2
      exit 3
    fi
  fi
}
mark start
trap 'mark end' EXIT
connected=no
booted=no
while :; do
  rem=$((end - SECONDS))
  [ "$rem" -lt 1 ] && rem=1
  cmd_t=$rem
  if [ "$connected" = no ]; then
    [ "$cmd_t" -gt 5 ] && cmd_t=5
  else
    [ "$cmd_t" -gt 10 ] && cmd_t=10
  fi
  if prop=$(timeout "$cmd_t" "$a" shell getprop sys.boot_completed 2>/dev/null); then
    if [ "$connected" = no ]; then mark adb; connected=yes; extend; fi
    if [ "\${prop%$'\\r'}" = 1 ]; then
      if [ "$booted" = no ]; then
        pm_t=$((end - SECONDS))
        if [ "$pm_t" -gt 0 ]; then
          [ "$pm_t" -gt 10 ] && pm_t=10
          if timeout "$pm_t" "$a" shell pm path android >/dev/null 2>&1; then
            mark android; booted=yes; extend
          fi
        fi
      fi
      if [ "$booted" = yes ]; then
        net_t=$((end - SECONDS))
        if [ "$net_t" -gt 0 ]; then
          [ "$net_t" -gt 10 ] && net_t=10
          if timeout "$net_t" "$a" shell timeout 5 ping -c 1 -W 2 dns.google >/dev/null 2>&1; then mark network; break; fi
        fi
      fi
    fi
  fi
  check_emulator
  [ "$SECONDS" -lt "$end" ] || { echo "Not booted and online after \${SECONDS}s." >&2; exit 1; }
  sleep 1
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
  const reason = r.ok ? undefined : r.timedOut ? "exec timeout"
    : r.code === 3 ? "snapshot load failed"
    : r.code === 2 ? "emulator stopped"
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
