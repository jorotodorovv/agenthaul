import { raceAbort, throwIfAborted, errorMessage, joinArgv, quote, log } from "../host.js";
import { bootOutcome, waitScript } from "./boot.js";
import { evaluateStorageWarmth, parseStorageProbeOutput, ramPrewarmSnippet, storageWarmthProbeScript } from "./storage.js";
import { isSnapshotQuarantined, recordQuickBootFailure, recordQuickBootSuccess } from "../lifecycle/snapshot-health.js";
import { timed } from "../timing/stages.js";
import { asUser } from "../defaults.js";
import type { PhoneBootOptions } from "../types.js";
import type { Phone } from "./device.js";

function formatBootOutcome(outcome: ReturnType<typeof bootOutcome>): string {
  const parts: string[] = [outcome.reason ?? "boot failed"];
  if (outcome.adbMs !== undefined) parts.push(`adb ${(outcome.adbMs / 1000).toFixed(1)}s`);
  if (outcome.androidMs !== undefined) parts.push(`android ${(outcome.androidMs / 1000).toFixed(1)}s`);
  if (outcome.networkMs !== undefined) parts.push(`network ${(outcome.networkMs / 1000).toFixed(1)}s`);
  if (outcome.unlockMs !== undefined) parts.push(`unlock ${(outcome.unlockMs / 1000).toFixed(1)}s`);
  return parts.join(", ");
}

async function bootDiagnostics(phone: Phone): Promise<string> {
  const script = `a=${quote(phone.adb)}
printf '=== adb devices ===\\n'
timeout 5 "$a" devices -l 2>&1 || true
printf '=== boot probes ===\\n'
prop_rc=0
prop_out="$(timeout 5 "$a" shell getprop sys.boot_completed 2>&1)" || prop_rc=$?
printf 'getprop sys.boot_completed (exit %s): %s\\n' "$prop_rc" "$(printf '%s' "$prop_out" | tr -d '\\r')"
pm_rc=0
pm_out="$(timeout 5 "$a" shell pm path android 2>&1)" || pm_rc=$?
printf 'pm path android (exit %s): %s\\n' "$pm_rc" "$(printf '%s' "$pm_out" | tr -d '\\r')"
ping_rc=0
ping_out="$(timeout 6 "$a" shell timeout 5 ping -c 1 -W 2 dns.google 2>&1)" || ping_rc=$?
printf 'ping -c 1 -W 2 dns.google (exit %s): %s\\n' "$ping_rc" "$(printf '%s' "$ping_out" | tr -d '\\r')"
printf '=== emulator log ===\\n'
log_out=""
if command -v journalctl >/dev/null && [ -d /run/systemd/system ]; then
  log_out="$(sudo -n journalctl -u agenthaul-emulator -n 40 --no-pager 2>&1 || journalctl -u agenthaul-emulator -n 40 --no-pager 2>&1 || true)"
fi
if [ -n "$log_out" ]; then
  printf '%s\\n' "$log_out"
elif [ -f /tmp/agenthaul-emulator.log ]; then
  tail -n 40 /tmp/agenthaul-emulator.log 2>&1 || true
else
  printf '(no emulator log found)\\n'
fi`;
  try {
    const r = await phone.machine.sh(script, { timeoutMs: 30_000 });
    return r.output.trim();
  } catch (error) {
    return `(could not collect boot diagnostics: ${errorMessage(error)})`;
  }
}

export async function bootEmulator(phone: Phone, signal: AbortSignal | undefined, options: PhoneBootOptions): Promise<void> {
  throwIfAborted(signal);
  const { avd, sdk, user, quickBoot, quickBootTimeoutSeconds, quickBootMinThroughputMBps, bootTimeoutSeconds } = phone.d;
  const firstExecStart = performance.now();
  await raceAbort(
    timed("first exec (KVM)", () => phone.machine.must(
      "test -e /dev/kvm || { echo 'No /dev/kvm on this machine: the emulator needs KVM (nested virtualization).' >&2; exit 1; }",
    )),
    signal,
  );
  const firstExecMs = Math.round(performance.now() - firstExecStart);
  const avdDirExpr = `"$(getent passwd ${quote(user)} | cut -d: -f6)/.android/avd/"${quote(`${avd}.avd`)}`;
  const clearLocks = async () => {
    await phone.machine.sh(
      `avd_dir=${avdDirExpr}; if ! pgrep -f '[q]emu-system' >/dev/null 2>&1; then sudo -n rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || true; fi`,
    );
  };
  const start = async (flags: string[], prewarmRamBinExpr?: string): Promise<string> => {
    const cmd = `${quote(`${sdk}/emulator/emulator`)} -avd ${quote(avd)} -no-window -no-audio -no-boot-anim -no-metrics ${joinArgv(flags)} -gpu swangle_indirect`;
    const prewarm = prewarmRamBinExpr ? ramPrewarmSnippet(prewarmRamBinExpr) : "";
    const out = await phone.machine.must(
      `since="$(date -u '+%Y-%m-%d %H:%M:%S UTC' 2>/dev/null || true)"; ` +
        prewarm +
        "if command -v systemd-run >/dev/null && [ -d /run/systemd/system ]; then " +
        `sudo -n systemctl reset-failed agenthaul-emulator >/dev/null 2>&1 || true; ` +
        `sudo -n systemd-run --quiet --unit=agenthaul-emulator -p User=${quote(user)} -E HOME="$(getent passwd ${quote(user)} | cut -d: -f6)" ${cmd}; ` +
        `else rm -f /tmp/agenthaul-emulator.log >/dev/null 2>&1 || true; ${asUser(user, `nohup ${cmd} >/tmp/agenthaul-emulator.log 2>&1 &`)}; fi; ` +
        `printf '%s\\n' "$since"`,
    );
    return out.trim().split("\n").at(-1)?.trim() ?? "";
  };
  const attempt = async (flags: string[], limit: number, maxLimit = limit, quickBootSnapshot?: string, prewarmRamBinExpr?: string) => {
    throwIfAborted(signal);
    const since = await raceAbort(start(flags, prewarmRamBinExpr), signal);
    const effectiveMax = Math.max(limit, maxLimit);
    return raceAbort(
      phone.machine.sh(
        waitScript(phone.adb, limit, {
          maxLimit: effectiveMax,
          ...(quickBootSnapshot ? { quickBootSnapshot, ...(since ? { since } : {}) } : {}),
        }),
        { timeoutMs: (effectiveMax + 30) * 1000 },
      ),
      signal,
    );
  };

  const snapshotKey =
    options.snapshotId && options.snapshotSlug
      ? { provider: phone.machine.provider.name, snapshot: options.snapshotSlug, snapshotId: options.snapshotId }
      : undefined;
  const quarantined = !options.skipQuickBoot && quickBoot !== false && snapshotKey !== undefined && isSnapshotQuarantined(snapshotKey);

  const probeEnabled = quickBootMinThroughputMBps !== false;
  const lookup = await raceAbort(
    timed("snapshot lookup", async () => {
      if (options.skipQuickBoot || quickBoot === false) return { found: false as const, skipReason: "disabled" as const };
      if (quarantined) return { found: false as const, skipReason: "quarantined" as const };
      const snapDirExpr = `${avdDirExpr}/snapshots/${quote(quickBoot)}`;
      const script = probeEnabled
        ? storageWarmthProbeScript(snapDirExpr)
        : `test -f ${snapDirExpr}/snapshot.pb`;
      const res = await phone.machine.sh(script, { timeoutMs: 20_000 });
      if (!res.ok) return { found: false as const, skipReason: "missing" as const };
      const probe = probeEnabled ? parseStorageProbeOutput(res.stdout) : undefined;
      const warmth = evaluateStorageWarmth(probe, {
        minThroughputMBps: quickBootMinThroughputMBps,
        quickBootTimeoutSeconds,
        firstExecMs,
        ...(options.vmCreateMs !== undefined ? { vmCreateMs: options.vmCreateMs } : {}),
      });
      return { found: true as const, warmth };
    }, (r) => {
      if (!r.found) return { reason: r.skipReason };
      return r.warmth.cold ? { reason: "cold-storage" } : {};
    }),
    signal,
  );

  await raceAbort(timed("AVD locks", clearLocks), signal);
  if (!options.skipQuickBoot && quickBoot !== false && lookup.found) {
    const { warmth } = lookup;
    if (warmth.cold && !options.skipColdFallback) {
      log(`Skipping Quick Boot: snapshot storage is cold (${warmth.reason ?? "slow snapshot storage"}). Cold booting directly.`);
    } else {
      let effectiveQbLimit = quickBootTimeoutSeconds;
      if (warmth.cold && options.skipColdFallback) {
        const coldCeiling = Math.max(quickBootTimeoutSeconds, bootTimeoutSeconds);
        const projected = warmth.projectedReadSeconds !== undefined ? Math.ceil(warmth.projectedReadSeconds * 1.6) : 150;
        effectiveQbLimit = Math.min(coldCeiling, Math.max(quickBootTimeoutSeconds, projected, 150));
        log(
          `Snapshot storage is cold (${warmth.reason ?? "slow snapshot storage"}); Quick Boot is required (skipColdFallback), extending Quick Boot timeout to ${effectiveQbLimit}s.`,
        );
      }
      const ramBinExpr = `${avdDirExpr}/snapshots/${quote(quickBoot)}/ram.bin`;
      const qb = await timed(
        "Quick Boot",
        () => attempt(["-snapshot", quickBoot, "-no-snapshot-save"], effectiveQbLimit, bootTimeoutSeconds, quickBoot, ramBinExpr),
        bootOutcome,
      );
      throwIfAborted(signal);
      if (qb.ok) {
        if (snapshotKey) recordQuickBootSuccess(snapshotKey);
        await raceAbort(timed("boot UI", () => phone.dismissAnr()), signal);
        return;
      }
      const outcome = bootOutcome(qb);
      const reason = outcome.reason ?? "boot failed";
      if (snapshotKey) {
        const updated = recordQuickBootFailure(snapshotKey, reason, phone.config.image?.recovery);
        if (updated.newlyQuarantined) {
          log(
            `Quarantining Quick Boot snapshot ${snapshotKey.snapshot} (${snapshotKey.snapshotId}) after ${updated.record.consecutiveFailures} consecutive failure(s) (${reason}). Future runs will skip Quick Boot until rebuilt.`,
          );
        }
      }
      if (options.skipColdFallback) {
        const why = qb.stderr.trim() || reason;
        const summary = formatBootOutcome(outcome);
        const diag = await bootDiagnostics(phone);
        throw new Error(diag ? `Quick Boot failed (${summary}): ${why}\n${diag}` : `Quick Boot failed (${summary}): ${why}`);
      }
      log(`Quick Boot failed (${reason}). Cold booting.`);
      await raceAbort(timed("emulator stop", () => phone.stopEmulator()), signal);
    }
  } else if (!options.skipQuickBoot) {
    if (options.skipColdFallback) {
      throw new Error(
        quickBoot === false
          ? "Quick Boot is disabled."
          : quarantined
            ? `Quick Boot snapshot is quarantined (${options.snapshotSlug ?? "snapshot"}).`
            : `Quick Boot snapshot "${quickBoot}" is missing from the image.`,
      );
    }
    log(
      quickBoot === false
        ? "Quick Boot disabled. Cold booting."
        : quarantined
          ? `Skipping quarantined Quick Boot snapshot (${options.snapshotSlug ?? "snapshot"}). Cold booting.`
          : "No Quick Boot snapshot. Cold booting.",
    );
  }
  const cold = await timed("cold boot", () => attempt(["-no-snapshot"], bootTimeoutSeconds), bootOutcome);
  throwIfAborted(signal);
  if (!cold.ok) {
    const why = cold.stderr.trim() || (cold.timedOut ? `timed out after ${bootTimeoutSeconds}s` : `exit ${cold.code}`);
    const summary = formatBootOutcome(bootOutcome(cold));
    const diag = await bootDiagnostics(phone);
    throw new Error(diag ? `Phone did not boot: ${why} (${summary})\n${diag}` : `Phone did not boot: ${why} (${summary})`);
  }
  await raceAbort(timed("boot UI", () => phone.dismissAnr()), signal);
}
