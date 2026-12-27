#!/usr/bin/env bash
# Build a cloud phone image on a fresh Ubuntu machine with KVM: Android SDK, an AVD (Pixel 7,
# Android 15), optional Expo Go, Maestro, and a Quick Boot snapshot so later boots take seconds.
# Runs as the phone's user (with passwordless sudo). `agenthaul phone image` uploads and runs it.
#
#   AVD=agenthaul_pixel EXPO_SDK=58.0.0 MAESTRO_VERSION=2.13.0 bash phone-image.sh
set -euo pipefail

AVD="${AVD:-agenthaul_pixel}"
EXPO_SDK="${EXPO_SDK:-}"
QUICK_BOOT_SNAPSHOT="${QUICK_BOOT_SNAPSHOT-ready}"
MAESTRO_VERSION="${MAESTRO_VERSION:-2.13.0}"
RESET_AVD="${RESET_AVD:-0}"
SDK="${HOME}/Android/Sdk"
IMAGE="${ANDROID_SYSTEM_IMAGE:-system-images;android-35;google_apis;x86_64}"
DEVICE="${ANDROID_DEVICE:-pixel_7}"
ANDROID_RAM_MB="${ANDROID_RAM_MB:-2048}"
ANDROID_CORES="${ANDROID_CORES:-2}"
CMDLINE_TOOLS_URL="${CMDLINE_TOOLS_URL:-https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip}"

EXPO_SDK_MAJOR=""
EXPO_SDK_FULL=""
if [ -n "${EXPO_SDK}" ]; then
  EXPO_SDK_MAJOR="$(printf '%s' "${EXPO_SDK}" | sed -n 's/[^0-9]*\([0-9][0-9]*\).*/\1/p')"
  if [ -z "${EXPO_SDK_MAJOR}" ]; then
    echo "Error: invalid EXPO_SDK '${EXPO_SDK}'." >&2
    exit 1
  fi
  EXPO_SDK_FULL="${EXPO_SDK_MAJOR}.0.0"
fi

if [ ! -e /dev/kvm ]; then
  echo "Error: /dev/kvm is missing. The emulator needs a machine with (nested) KVM." >&2
  exit 1
fi

APT_PKGS=(
  openjdk-17-jre-headless unzip curl python3
  libpulse0 libgl1 libnss3 libxcomposite1 libxcursor1 libxi6 libxtst6
  libasound2t64 libxdamage1 libxkbfile1 libbz2-1.0 libxrandr2 libxss1
)
missing_pkgs=()
for pkg in "${APT_PKGS[@]}"; do
  if ! dpkg-query -W -f='${Status}\n' "${pkg}" 2>/dev/null | grep -qx 'install ok installed'; then
    missing_pkgs+=("${pkg}")
  fi
done
if [ "${#missing_pkgs[@]}" -gt 0 ]; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Languages=none update -q
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "${missing_pkgs[@]}"
  sudo apt-get clean >/dev/null 2>&1 || true
  sudo rm -rf /var/lib/apt/lists/* >/dev/null 2>&1 || true
fi
if ! id -nG "$(id -un)" | tr ' ' '\n' | grep -Fxq kvm; then
  sudo usermod -aG kvm "$(id -un)"
fi

if [ ! -x "${SDK}/cmdline-tools/latest/bin/sdkmanager" ]; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "${tmp}/cmdline-tools.zip" "${CMDLINE_TOOLS_URL}"
  unzip -q "${tmp}/cmdline-tools.zip" -d "${tmp}"
  mkdir -p "${SDK}/cmdline-tools"
  mv "${tmp}/cmdline-tools" "${SDK}/cmdline-tools/latest"
  rm -rf "${tmp}"
fi
export ANDROID_HOME="${SDK}" ANDROID_SDK_ROOT="${SDK}"

missing_sdk=()
[ -x "${SDK}/platform-tools/adb" ] || missing_sdk+=("platform-tools")
[ -x "${SDK}/emulator/emulator" ] || missing_sdk+=("emulator")
image_dir="${SDK}/$(printf '%s' "${IMAGE}" | tr ';' '/')"
if [ ! -d "${image_dir}" ] || { [ ! -f "${image_dir}/system.img" ] && [ ! -f "${image_dir}/source.properties" ]; }; then
  missing_sdk+=("${IMAGE}")
fi
if [ "${#missing_sdk[@]}" -gt 0 ]; then
  yes | "${SDK}/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null || true
  "${SDK}/cmdline-tools/latest/bin/sdkmanager" --install "${missing_sdk[@]}"
fi

if [ "${RESET_AVD}" = "1" ]; then
  pkill -9 -f '[q]emu-system.*-avd' >/dev/null 2>&1 || true
  "${SDK}/platform-tools/adb" kill-server >/dev/null 2>&1 || true
  rm -rf "${HOME}/.android/avd/${AVD}.avd" "${HOME}/.android/avd/${AVD}.ini"
fi

if ! "${SDK}/cmdline-tools/latest/bin/avdmanager" list avd -c | grep -Fx "${AVD}" >/dev/null; then
  echo no | "${SDK}/cmdline-tools/latest/bin/avdmanager" create avd --force -n "${AVD}" -k "${IMAGE}" -d "${DEVICE}"
fi
config="${HOME}/.android/avd/${AVD}.avd/config.ini"
sed -i -E '/^hw\.(ramSize|cpu\.ncore|keyboard|gpu\.enabled|gpu\.mode|camera\.back|camera\.front) ?=/d' "${config}"
# swangle renders on the CPU and, unlike swiftshader_indirect, gives non-black screenshots in VMs.
# Keep guest cores/RAM below host totals (4 vCPU / 8 GiB on Freestyle) to avoid nested-KVM CPU starvation.
printf 'hw.ramSize = %s\nhw.cpu.ncore = %s\nhw.keyboard = yes\nhw.gpu.enabled = yes\nhw.gpu.mode = swangle_indirect\nhw.camera.back = none\nhw.camera.front = none\n' \
  "${ANDROID_RAM_MB}" "${ANDROID_CORES}" >> "${config}"

# Disable file-backed Quick Boot mmap on Linux so snapshot loads stream sequentially instead of
# triggering random 4 KiB page faults over copy-on-write / remote snapshot storage.
# (Emulator 36+ disables this by default on Linux; setting it explicitly keeps older emulators consistent.)
mkdir -p "${HOME}/.android"
adv_features="${HOME}/.android/advancedFeatures.ini"
touch "${adv_features}"
sed -i -E '/^[[:space:]]*QuickbootFileBacked[[:space:]]*=/d' "${adv_features}"
printf 'QuickbootFileBacked = off\n' >> "${adv_features}"

adb="${SDK}/platform-tools/adb"
avd_dir="${HOME}/.android/avd/${AVD}.avd"
rm -f "${avd_dir}/"*.lock
# Boot cold without overwriting default_boot, keeping `adb emu avd snapshot save` available.
sg kvm -c "nohup ${SDK}/emulator/emulator -avd ${AVD} -no-window -no-audio -no-boot-anim -no-metrics -no-snapshot-load -no-snapshot-save -gpu swangle_indirect >/tmp/emulator.log 2>&1 &"
timeout 300 "${adb}" wait-for-device
until [ "$(timeout 10 "${adb}" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done
until timeout 10 "${adb}" shell pm path android >/dev/null 2>&1; do sleep 2; done
"${adb}" shell settings put global window_animation_scale 0
"${adb}" shell settings put global transition_animation_scale 0
"${adb}" shell settings put global animator_duration_scale 0
"${adb}" shell input keyevent KEYCODE_WAKEUP
"${adb}" shell wm dismiss-keyguard
# Let System UI and PackageManager finish initial first-boot setup.
sleep 5

if [ -n "${EXPO_SDK_MAJOR}" ]; then
  cache_dir="${HOME}/.cache/agenthaul/expo-go"
  mkdir -p "${cache_dir}"
  apk_final="${cache_dir}/sdk-${EXPO_SDK_MAJOR}.apk"
  meta_final="${cache_dir}/sdk-${EXPO_SDK_MAJOR}.json"
  apk_ver=""

  cache_valid="$(python3 - "${apk_final}" "${meta_final}" "${EXPO_SDK_MAJOR}" <<'PY'
import hashlib, json, os, re, sys, zipfile
apk, meta_path, sdk = sys.argv[1:4]
if not (os.path.isfile(apk) and os.path.isfile(meta_path)):
    sys.exit(0)
try:
    with open(meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    if str(meta.get("sdk", "")) != sdk:
        sys.exit(0)
    sha = str(meta.get("sha256", ""))
    size = meta.get("size")
    if not re.fullmatch(r"[0-9a-f]{64}", sha) or not isinstance(size, int) or size != os.path.getsize(apk):
        sys.exit(0)
    h = hashlib.sha256()
    with open(apk, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    if h.hexdigest() != sha:
        sys.exit(0)
    with zipfile.ZipFile(apk, "r") as zf:
        if "AndroidManifest.xml" not in zf.namelist():
            sys.exit(0)
    print(str(meta.get("androidClientVersion") or meta.get("versionName") or ""))
except Exception:
    pass
PY
)"

  if [ -n "${cache_valid}" ]; then
    apk_ver="${cache_valid}"
    echo "Reusing verified cached Expo Go APK for SDK ${EXPO_SDK_MAJOR} (${apk_ver}) at ${apk_final}."
  else
    expo_info="$(curl -fsSL https://api.expo.dev/v2/versions/latest | python3 -c "
import json, sys
entry = json.load(sys.stdin)['data']['sdkVersions'].get('${EXPO_SDK_FULL}') or {}
url = entry.get('androidClientUrl') or ''
ver = entry.get('androidClientVersion') or ''
if not url:
    sys.stderr.write('No Android Expo Go APK found for SDK ${EXPO_SDK_FULL}\n')
    sys.exit(1)
print(url)
print(ver)
")"
    apk_url="$(printf '%s\n' "${expo_info}" | sed -n '1p')"
    apk_ver="$(printf '%s\n' "${expo_info}" | sed -n '2p')"
    apk_tmp="${cache_dir}/.sdk-${EXPO_SDK_MAJOR}.tmp.apk"
    meta_tmp="${cache_dir}/.sdk-${EXPO_SDK_MAJOR}.tmp.json"
    curl -fsSL -o "${apk_tmp}" "${apk_url}"
    python3 - "${apk_tmp}" "${meta_tmp}" "${EXPO_SDK_MAJOR}" "${EXPO_SDK_FULL}" "${apk_ver}" "${apk_url}" <<'PY'
import datetime, hashlib, json, os, sys, zipfile
apk_path, meta_path, sdk, sdk_full, ver, url = sys.argv[1:7]
with zipfile.ZipFile(apk_path, "r") as zf:
    if "AndroidManifest.xml" not in zf.namelist():
        raise SystemExit("Downloaded Expo Go APK is missing AndroidManifest.xml")
h = hashlib.sha256()
with open(apk_path, "rb") as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b""):
        h.update(chunk)
meta = {
    "sdk": sdk,
    "sdkFull": sdk_full,
    "versionName": ver or (sdk_full if int(sdk) >= 54 else ""),
    "androidClientVersion": ver or (sdk_full if int(sdk) >= 54 else ""),
    "url": url,
    "sha256": h.hexdigest(),
    "size": os.path.getsize(apk_path),
    "cachedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
with open(meta_path, "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)
PY
    mv -f "${apk_tmp}" "${apk_final}"
    mv -f "${meta_tmp}" "${meta_final}"
  fi

  # Prune cached APKs for older Expo SDK majors so stale 200+ MB files do not bloat snapshots.
  for old_cache in "${cache_dir}"/sdk-*.apk "${cache_dir}"/sdk-*.json; do
    [ -e "${old_cache}" ] || continue
    case "${old_cache}" in
      "${apk_final}"|"${meta_final}") ;;
      *) rm -f "${old_cache}" ;;
    esac
  done

  "${adb}" install -r "${apk_final}"
  pm_out="$("${adb}" shell pm path host.exp.exponent 2>/dev/null | tr -d '\r')"
  dump_out="$("${adb}" shell dumpsys package host.exp.exponent 2>/dev/null | tr -d '\r')"
  installed_ver="$(printf '%s\n' "${dump_out}" | sed -n 's/.*versionName=\([^[:space:]]*\).*/\1/p' | head -n 1)"
  installed_major="$(printf '%s' "${installed_ver}" | sed -n 's/^\([0-9][0-9]*\).*/\1/p')"
  ver_ok=0
  if [ -n "${apk_ver}" ] && [ "${installed_ver}" = "${apk_ver}" ]; then
    ver_ok=1
  elif [ "${EXPO_SDK_MAJOR}" -ge 54 ] 2>/dev/null && [ "${installed_major}" = "${EXPO_SDK_MAJOR}" ]; then
    ver_ok=1
  elif [ -z "${apk_ver}" ] && printf '%s' "${installed_ver}" | grep -qE '^2\.'; then
    ver_ok=1
  fi
  if ! printf '%s\n' "${pm_out}" | grep -q '^package:' \
    || printf '%s\n' "${dump_out}" | grep -qE '^[[:space:]]*pkg=null([[:space:]]|$)' \
    || [ "${ver_ok}" != "1" ]; then
    echo "Error: Expo Go verification after install failed (want SDK ${EXPO_SDK_MAJOR}${apk_ver:+ / ${apk_ver}}, got '${installed_ver:-none}', pm='${pm_out}')." >&2
    "${adb}" emu kill || true
    exit 1
  fi
  echo "Verified Expo Go SDK ${EXPO_SDK_MAJOR} (${apk_ver:-unknown}) and cached APK at ${apk_final}."
fi

# Flush guest /data and drop clean guest page caches (where supported on google_apis/userdebug images)
# before taking the Quick Boot snapshot so disk state and RAM state agree and APK install/dexopt caches
# do not bloat ram.bin.
"${adb}" shell sync || true
sleep 5
"${adb}" shell sync || true
if ! "${adb}" shell "su 0 sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'" >/dev/null 2>&1; then
  root_out="$("${adb}" root 2>&1 || true)"
  if ! printf '%s' "${root_out}" | grep -qi 'cannot run as root'; then
    sleep 1
    if timeout 30 "${adb}" wait-for-device >/dev/null 2>&1; then
      "${adb}" shell "sync; echo 3 > /proc/sys/vm/drop_caches" >/dev/null 2>&1 || true
      "${adb}" unroot >/dev/null 2>&1 || true
      sleep 1
      timeout 30 "${adb}" wait-for-device >/dev/null 2>&1 || true
    fi
  fi
fi
"${adb}" shell sync || true

if [ -n "${QUICK_BOOT_SNAPSHOT}" ]; then
  snap_rc=0
  snap_out="$("${adb}" emu avd snapshot save "${QUICK_BOOT_SNAPSHOT}" 2>&1)" || snap_rc=$?
  printf '%s\n' "${snap_out}"
  if [ "${snap_rc}" -ne 0 ] || ! printf '%s\n' "${snap_out}" | tr -d '\r' | grep -qx 'OK' \
    || [ ! -s "${avd_dir}/snapshots/${QUICK_BOOT_SNAPSHOT}/snapshot.pb" ] \
    || [ ! -s "${avd_dir}/snapshots/${QUICK_BOOT_SNAPSHOT}/ram.bin" ]; then
    echo "Error: failed to save the Quick Boot snapshot '${QUICK_BOOT_SNAPSHOT}' (exit ${snap_rc})." >&2
    "${adb}" emu kill || true
    exit 1
  fi
fi

# Power off Android cleanly so /data (including Expo Go) flushes cleanly to userdata-qemu.img.qcow2
# for cold-boot fallback while leaving the saved internal qcow2 Quick Boot snapshot intact.
"${adb}" shell sync || true
"${adb}" shell reboot -p >/dev/null 2>&1 || true
end=$((SECONDS + 30))
while pgrep -f '[q]emu-system' >/dev/null; do
  if [ "$SECONDS" -ge "$end" ]; then
    "${adb}" emu kill || true
    break
  fi
  sleep 1
done
end=$((SECONDS + 20))
while pgrep -f '[q]emu-system' >/dev/null; do
  if [ "$SECONDS" -ge "$end" ]; then
    pkill -9 -f '[q]emu-system' || true
    break
  fi
  sleep 1
done
while pgrep -f '[q]emu-system' >/dev/null; do sleep 1; done
"${adb}" kill-server >/dev/null 2>&1 || true
rm -f "${avd_dir}/"*.lock
sync

installed_maestro=""
if [ -x "${HOME}/.maestro/bin/maestro" ]; then
  installed_maestro="$("${HOME}/.maestro/bin/maestro" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)"
fi
if [ "${installed_maestro}" != "${MAESTRO_VERSION}" ]; then
  rm -rf "${HOME}/.maestro"
  curl -fsSL "https://get.maestro.mobile.dev" | MAESTRO_VERSION="${MAESTRO_VERSION}" bash
fi
"${HOME}/.maestro/bin/maestro" --version

echo "Phone image ready (AVD ${AVD}${EXPO_SDK_MAJOR:+, Expo Go ${EXPO_SDK_MAJOR}}, Quick Boot snapshot '${QUICK_BOOT_SNAPSHOT:-none}', Maestro)."
