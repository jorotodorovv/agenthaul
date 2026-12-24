import { quote } from "../host.js";
import { EXPO_GO_PACKAGE } from "./expo.js";
import type { Phone } from "./device.js";

export async function resetState(phone: Phone, options: { clearPackages?: readonly string[] }): Promise<void> {
  const primary = new Set<string>([EXPO_GO_PACKAGE]);
  const configuredAppId = phone.config.maestro?.appId?.trim();
  if (configuredAppId) primary.add(configuredAppId);
  for (const pkg of phone.config.reuse?.clearPackages ?? []) primary.add(pkg.trim());
  for (const pkg of options.clearPackages ?? []) primary.add(pkg.trim());
  primary.delete("");

  const browsers = ["com.android.chrome", "org.chromium.webview_shell", "com.android.browser"].filter((p) => !primary.has(p));
  const safePkg = (pkg: string) => /^[a-zA-Z0-9._-]+$/.test(pkg);
  const allPackages = [...primary, ...browsers].filter(safePkg);

  const script = `set -euo pipefail
a=${quote(phone.adb)}
installed_pkgs="$(timeout 15 "$a" shell pm list packages 2>/dev/null | tr -d '\\r' || true)"
if ! printf '%s\\n' "$installed_pkgs" | grep -Fxq 'package:android'; then
  echo "Failed to inspect installed packages via pm list packages" >&2
  exit 1
fi
clear_pkg() {
  local pkg="$1"
  if printf '%s\\n' "$installed_pkgs" | grep -Fxq "package:$pkg"; then
  if ! timeout 15 "$a" shell am force-stop "$pkg" >/dev/null 2>&1; then
    echo "Failed to force-stop package $pkg" >&2
    return 1
  fi
  if ! timeout 20 "$a" shell pm clear "$pkg" >/dev/null 2>&1; then
    echo "Failed to clear package $pkg" >&2
    return 1
  fi
  fi
}
${allPackages.map((pkg) => `clear_pkg ${quote(pkg)}`).join("\n")}
clip_err=""
if ! clip_err="$(timeout 10 "$a" shell cmd clipboard set "" 2>&1)"; then
  if ! printf '%s' "$clip_err" | grep -qiE 'unknown command|no shell command|unrecognized'; then
  echo "Failed to clear clipboard: $clip_err" >&2
  exit 1
  fi
fi
timeout 10 "$a" shell input keyevent KEYCODE_HOME >/dev/null 2>&1 || true
timeout 10 "$a" shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true
timeout 10 "$a" shell wm dismiss-keyguard >/dev/null 2>&1 || true
if ! timeout 10 "$a" logcat -c >/dev/null 2>&1; then
  echo "Failed to clear logcat" >&2
  exit 1
fi
rm -rf /tmp/agenthaul-shot.png /tmp/agenthaul-flows /tmp/agenthaul-flows.tgz /tmp/agenthaul-maestro-out /tmp/agenthaul-maestro-out.tgz`;
  await phone.machine.must(script, { timeoutMs: 60_000 });
  await phone.dismissAnr();
}
