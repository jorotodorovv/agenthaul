import { quote } from "../host.js";
import { ANDROID_NETWORK_PROBE } from "./boot.js";
import { normalizeExpoSdk } from "./expo.js";
import type { PhoneHealthResult } from "../types.js";
import type { Phone } from "./device.js";

export async function healthCheck(phone: Phone): Promise<PhoneHealthResult> {
  const want = normalizeExpoSdk(phone.config.expoGo?.sdk(phone.ctx));
  const script = `a=${quote(phone.adb)}
if ! pgrep -f '[q]emu-system' >/dev/null 2>&1; then
  echo "AGENTHAUL-HEALTH fail emulator-stopped"
  exit 0
fi
prop="$(timeout 10 "$a" shell getprop sys.boot_completed 2>/dev/null | tr -d '\\r' || true)"
if [ "$prop" != "1" ]; then
  echo "AGENTHAUL-HEALTH fail android-not-booted"
  exit 0
fi
if ! timeout 10 "$a" shell pm path android >/dev/null 2>&1; then
  echo "AGENTHAUL-HEALTH fail package-manager-unavailable"
  exit 0
fi
if ! timeout 12 "$a" shell ${quote(ANDROID_NETWORK_PROBE)} >/dev/null 2>&1; then
  echo "AGENTHAUL-HEALTH fail network-offline"
  exit 0
fi
echo "AGENTHAUL-HEALTH ok"`;
  const r = await phone.machine.sh(script, { timeoutMs: 30_000 });
  if (!r.ok) return { ok: false, reason: r.timedOut ? "health check timed out" : `health check exited ${r.code}` };
  const healthMatch = r.stdout.match(/^AGENTHAUL-HEALTH (ok|fail)(?: (.*))?$/m);
  if (healthMatch?.[1] === "fail") {
    return { ok: false, reason: healthMatch[2]?.trim() || "unhealthy" };
  }
  if (want) {
    const checked = await phone.checkExpoGo(want);
    if (!checked.ok) {
      return {
        ok: false,
        reason: checked.status.brokenPkg
          ? "expo-go-broken"
          : `expo-go-mismatch (want ${checked.expectedVersion ?? want.major}, got ${checked.status.versionName ?? "none"})`,
      };
    }
  }
  return { ok: true };
}
