import { quote } from "../../core/shell.js";

export const EXPO_GO_PACKAGE = "host.exp.exponent";

export interface NormalizedExpoSdk {
  major: string;
  full: string;
}

export interface ExpoGoStatus {
  installed: boolean;
  valid: boolean;
  brokenPkg: boolean;
  packagePath?: string;
  versionName?: string;
  sdkMajor?: string;
}

/** Normalize an Expo SDK string like `"58"`, `"58.0.0"`, or `"^58.0.7"` to `{ major: "58", full: "58.0.0" }`. */
export function normalizeExpoSdk(raw: string | undefined): NormalizedExpoSdk | undefined {
  if (!raw) return undefined;
  const major = raw.trim().match(/(\d+)/)?.[1];
  if (!major) return undefined;
  return { major, full: `${major}.0.0` };
}

/** Parse combined `pm path` + `dumpsys package host.exp.exponent` output (or raw dumpsys output). */
export function parseExpoGoStatus(output: string): ExpoGoStatus {
  const pmMarker = "===AGENTHAUL-PM-PATH===";
  const dumpMarker = "===AGENTHAUL-DUMPSYS===";
  const hasMarkers = output.includes(pmMarker) && output.includes(dumpMarker);

  let pmSection = "";
  let dumpSection = output;
  if (hasMarkers) {
    const pmStart = output.indexOf(pmMarker) + pmMarker.length;
    const dumpStart = output.indexOf(dumpMarker);
    pmSection = output.slice(pmStart, dumpStart);
    dumpSection = output.slice(dumpStart + dumpMarker.length);
  }

  const packagePath = pmSection.match(/^package:(.+)$/m)?.[1]?.trim();
  const brokenPkg = /^\s*pkg=null\b/m.test(dumpSection);
  const versionName = dumpSection.match(/versionName=([^\s]+)/)?.[1]?.trim();
  const sdkMajor = versionName?.match(/^(\d+)/)?.[1];

  const installed = Boolean(packagePath) || Boolean(versionName);
  const valid = hasMarkers
    ? Boolean(packagePath) && !brokenPkg && Boolean(sdkMajor)
    : !brokenPkg && Boolean(sdkMajor);

  return {
    installed,
    valid,
    brokenPkg,
    ...(packagePath ? { packagePath } : {}),
    ...(versionName ? { versionName } : {}),
    ...(sdkMajor ? { sdkMajor } : {}),
  };
}

/**
 * Expo SDK 54+ versions Expo Go with the SDK major (`54.x`, `58.x`), whereas SDK 33–53 used `2.x`
 * `androidClientVersion` strings. Validate against the known client version when provided, and
 * compare against SDK major only for SDK 54+.
 */
export function matchesExpoGoVersion(
  status: ExpoGoStatus,
  sdkMajor: string,
  expectedClientVersion?: string,
): boolean {
  if (!status.valid || !status.versionName) return false;
  if (expectedClientVersion && status.versionName === expectedClientVersion) return true;
  const numericSdk = Number(sdkMajor);
  if (Number.isFinite(numericSdk) && numericSdk >= 54) {
    return status.sdkMajor === sdkMajor;
  }
  return false;
}

/** Single-roundtrip script inspecting both `pm path` and `dumpsys package` for Expo Go. */
export function expoGoInspectScript(adb: string): string {
  return `a=${quote(adb)}
printf '===AGENTHAUL-PM-PATH===\\n'
timeout 15 "$a" shell pm path ${EXPO_GO_PACKAGE} 2>/dev/null || true
printf '===AGENTHAUL-DUMPSYS===\\n'
timeout 15 "$a" shell dumpsys package ${EXPO_GO_PACKAGE} 2>/dev/null || true`;
}

/** Bash expression resolving the Expo Go offline APK cache directory inside the phone user's home. */
function expoGoCacheDirExpr(user: string): string {
  return `"$(getent passwd ${quote(user)} | cut -d: -f6)/.cache/agenthaul/expo-go"`;
}

/**
 * Verify a cached Expo Go APK + metadata JSON on the remote machine.
 * Prints one status line:
 *   `AGENTHAUL-CACHE valid <sha256> <size>`
 *   `AGENTHAUL-CACHE missing`
 *   `AGENTHAUL-CACHE stale <reason>`
 *   `AGENTHAUL-CACHE corrupt <reason>`
 */
export function expoGoVerifyCacheScript(user: string, sdkMajor: string): string {
  return `cache_dir=${expoGoCacheDirExpr(user)}
sdk=${quote(sdkMajor)}
python3 - "$cache_dir" "$sdk" <<'PY'
import hashlib, json, os, re, sys, zipfile

cache_dir, sdk = sys.argv[1], sys.argv[2]
apk = os.path.join(cache_dir, f"sdk-{sdk}.apk")
meta_path = os.path.join(cache_dir, f"sdk-{sdk}.json")

if not os.path.isfile(apk) and not os.path.isfile(meta_path):
    print("AGENTHAUL-CACHE missing")
    sys.exit(0)
if not os.path.isfile(apk) or not os.path.isfile(meta_path):
    print("AGENTHAUL-CACHE corrupt incomplete-pair")
    sys.exit(0)

try:
    with open(meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
except Exception:
    print("AGENTHAUL-CACHE corrupt invalid-json")
    sys.exit(0)

if not isinstance(meta, dict):
    print("AGENTHAUL-CACHE corrupt invalid-meta")
    sys.exit(0)

if str(meta.get("sdk", "")) != sdk:
    print("AGENTHAUL-CACHE stale sdk-mismatch")
    sys.exit(0)

expected_sha = str(meta.get("sha256", ""))
expected_size = meta.get("size")
if not re.fullmatch(r"[0-9a-f]{64}", expected_sha) or not isinstance(expected_size, int) or expected_size <= 0:
    print("AGENTHAUL-CACHE corrupt invalid-fields")
    sys.exit(0)

actual_size = os.path.getsize(apk)
if actual_size != expected_size:
    print("AGENTHAUL-CACHE corrupt size-mismatch")
    sys.exit(0)

h = hashlib.sha256()
with open(apk, "rb") as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b""):
        h.update(chunk)
if h.hexdigest() != expected_sha:
    print("AGENTHAUL-CACHE corrupt sha256-mismatch")
    sys.exit(0)

try:
    with zipfile.ZipFile(apk, "r") as zf:
        if "AndroidManifest.xml" not in zf.namelist():
            print("AGENTHAUL-CACHE corrupt missing-manifest")
            sys.exit(0)
except Exception:
    print("AGENTHAUL-CACHE corrupt invalid-zip")
    sys.exit(0)

ver_field = str(meta.get("androidClientVersion") or meta.get("versionName") or "").strip()
print(f"AGENTHAUL-CACHE valid {expected_sha} {actual_size}" + (f" {ver_field}" if ver_field else ""))
PY`;
}

/**
 * Install Expo Go for `sdkMajor`: try the verified offline APK cache first, then fall back to
 * downloading from Expo's versions API, updating the cache, and verifying the installed package.
 */
export function expoGoInstallScript(
  adb: string,
  user: string,
  sdkMajor: string,
  options: { offlineOnly?: boolean } = {},
): string {
  return `set -euo pipefail
a=${quote(adb)}
user=${quote(user)}
sdk=${quote(sdkMajor)}
offline_only=${quote(options.offlineOnly ? "1" : "0")}
cache_dir=${expoGoCacheDirExpr(user)}
apk="$cache_dir/sdk-$sdk.apk"
meta="$cache_dir/sdk-$sdk.json"

verify_installed() {
  local expected_ver="\${1:-}"
  local pm_out dump_out full_ver major_ver
  pm_out="$(timeout 15 "$a" shell pm path ${EXPO_GO_PACKAGE} 2>/dev/null || true)"
  printf '%s\n' "$pm_out" | grep -q '^package:' || return 1
  dump_out="$(timeout 15 "$a" shell dumpsys package ${EXPO_GO_PACKAGE} 2>/dev/null || true)"
  if printf '%s\n' "$dump_out" | grep -qE '^[[:space:]]*pkg=null([[:space:]]|$)'; then
    return 1
  fi
  full_ver="$(printf '%s\n' "$dump_out" | sed -n 's/.*versionName=\\([^[:space:]]*\\).*/\\1/p' | head -n 1 | tr -d '\\r')"
  [ -n "$full_ver" ] || return 1
  if [ -n "$expected_ver" ] && [ "$full_ver" = "$expected_ver" ]; then
    return 0
  fi
  if [ "$sdk" -ge 54 ] 2>/dev/null; then
    major_ver="$(printf '%s' "$full_ver" | sed -n 's/^\\([0-9][0-9]*\\).*/\\1/p')"
    [ "$major_ver" = "$sdk" ] && return 0
  elif [ -z "$expected_ver" ]; then
    printf '%s' "$full_ver" | grep -qE '^2\\.' && return 0
  fi
  return 1
}

install_apk() {
  local file="$1"
  local expected_ver="\${2:-}"
  "$a" install -r -d "$file" >/dev/null 2>&1 || {
    "$a" uninstall ${EXPO_GO_PACKAGE} >/dev/null 2>&1 || true
    "$a" install "$file" >/dev/null
  }
  verify_installed "$expected_ver"
}

cache_status="$(
${expoGoVerifyCacheScript(user, sdkMajor)}
)"
printf '%s\n' "$cache_status" >&2

if printf '%s\n' "$cache_status" | grep -q '^AGENTHAUL-CACHE valid '; then
  cached_ver="$(printf '%s\n' "$cache_status" | awk '/^AGENTHAUL-CACHE valid / { print $5; exit }')"
  if install_apk "$apk" "$cached_ver"; then
    echo "AGENTHAUL-EXPO-INSTALL offline-cache"
    exit 0
  fi
  echo "Cached Expo Go APK for SDK $sdk failed to install or verify; falling back to network download." >&2
elif printf '%s\n' "$cache_status" | grep -q '^AGENTHAUL-CACHE corrupt '; then
  echo "Removing corrupt cached Expo Go APK for SDK $sdk." >&2
  rm -f "$apk" "$meta" 2>/dev/null || sudo -n rm -f "$apk" "$meta" 2>/dev/null || true
fi

if [ "$offline_only" = "1" ]; then
  echo "Offline Expo Go cache for SDK $sdk is unavailable or invalid." >&2
  exit 1
fi

info="$(curl -fsSL https://api.expo.dev/v2/versions/latest | python3 -c "
import json, sys
data = json.load(sys.stdin)['data']['sdkVersions']
entry = data.get('${sdkMajor}.0.0') or {}
url = entry.get('androidClientUrl') or ''
ver = entry.get('androidClientVersion') or ''
if not url:
    sys.stderr.write('No Android Expo Go APK published for SDK ${sdkMajor}.0.0\\n')
    sys.exit(1)
print(url)
print(ver)
")"
apk_url="$(printf '%s\n' "$info" | sed -n '1p')"
apk_ver="$(printf '%s\n' "$info" | sed -n '2p')"
tmp_apk="/tmp/agenthaul-expo-go-$sdk-$$.apk"
trap 'rm -f "$tmp_apk"' EXIT
curl -fsSL -o "$tmp_apk" "$apk_url"
python3 - "$tmp_apk" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    if "AndroidManifest.xml" not in zf.namelist():
        raise SystemExit("Downloaded Expo Go APK is missing AndroidManifest.xml")
PY

if ! install_apk "$tmp_apk" "$apk_ver"; then
  echo "Expo Go APK for SDK $sdk installed but failed verification." >&2
  exit 1
fi

mkdir -p "$cache_dir" 2>/dev/null || sudo -n mkdir -p "$cache_dir" 2>/dev/null || true
if [ -d "$cache_dir" ]; then
  tmp_cached="$cache_dir/.sdk-$sdk.$$.apk"
  tmp_meta="$cache_dir/.sdk-$sdk.$$.json"
  cache_ok=1
  cp "$tmp_apk" "$tmp_cached" 2>/dev/null || cache_ok=0
  if [ "$cache_ok" = 1 ]; then
    python3 - "$tmp_cached" "$tmp_meta" "$sdk" "$apk_ver" "$apk_url" <<'PY' 2>/dev/null || cache_ok=0
import datetime, hashlib, json, os, sys
apk_path, meta_path, sdk, ver, url = sys.argv[1:6]
h = hashlib.sha256()
with open(apk_path, "rb") as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b""):
        h.update(chunk)
fallback_ver = f"{sdk}.0.0" if int(sdk) >= 54 else ""
meta = {
    "sdk": sdk,
    "sdkFull": f"{sdk}.0.0",
    "versionName": ver or fallback_ver,
    "androidClientVersion": ver or fallback_ver,
    "url": url,
    "sha256": h.hexdigest(),
    "size": os.path.getsize(apk_path),
    "cachedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
with open(meta_path, "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)
PY
  fi
  if [ "$cache_ok" = 1 ]; then
    (mv -f "$tmp_cached" "$apk" && mv -f "$tmp_meta" "$meta") 2>/dev/null || cache_ok=0
  fi
  if [ "$cache_ok" = 1 ]; then
    chown -R "$user:$user" "$cache_dir" 2>/dev/null || sudo -n chown -R "$user:$user" "$cache_dir" 2>/dev/null || true
  else
    rm -f "$tmp_cached" "$tmp_meta" 2>/dev/null || sudo -n rm -f "$tmp_cached" "$tmp_meta" 2>/dev/null || true
    echo "Warning: could not persist offline Expo Go cache for SDK $sdk; continuing with verified install." >&2
  fi
fi

echo "AGENTHAUL-EXPO-INSTALL network $apk_ver"`;
}

/** Resolve the published Android Expo Go client version for `sdkMajor` from Expo's versions API (for SDK 33-53). */
export function expoGoExpectedVersionScript(sdkMajor: string): string {
  return `set -euo pipefail
ver="$(curl -fsSL --max-time 10 https://api.expo.dev/v2/versions/latest 2>/dev/null | python3 -c "
import json, sys
data = json.load(sys.stdin).get('data', {}).get('sdkVersions', {})
entry = data.get('${sdkMajor}.0.0') or {}
print(entry.get('androidClientVersion') or '')
" 2>/dev/null || true)"
if [ -n "$ver" ]; then
  echo "AGENTHAUL-EXPO-VERSION $ver"
fi`;
}
