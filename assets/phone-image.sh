#!/usr/bin/env bash
# Build a cloud phone image on a fresh Ubuntu machine with KVM: Android SDK, an AVD (Pixel 7,
# Android 15), optional Expo Go, Maestro, and a Quick Boot snapshot so later boots take seconds.
# Runs as the phone's user (with passwordless sudo). `agenthaul phone image` uploads and runs it.
#
#   AVD=agenthaul_pixel EXPO_SDK=58.0.0 MAESTRO_VERSION=2.13.0 bash phone-image.sh
set -euo pipefail

AVD="${AVD:-agenthaul_pixel}"
EXPO_SDK="${EXPO_SDK:-}"
MAESTRO_VERSION="${MAESTRO_VERSION:-2.13.0}"
SDK="${HOME}/Android/Sdk"
IMAGE="${ANDROID_SYSTEM_IMAGE:-system-images;android-35;google_apis;x86_64}"
DEVICE="${ANDROID_DEVICE:-pixel_7}"
ANDROID_RAM_MB="${ANDROID_RAM_MB:-3072}"
ANDROID_CORES="${ANDROID_CORES:-2}"
CMDLINE_TOOLS_URL="${CMDLINE_TOOLS_URL:-https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip}"

if [ ! -e /dev/kvm ]; then
  echo "Error: /dev/kvm is missing. The emulator needs a machine with (nested) KVM." >&2
  exit 1
fi

sudo DEBIAN_FRONTEND=noninteractive apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q \
  openjdk-17-jre-headless unzip curl python3 \
  libpulse0 libgl1 libnss3 libxcomposite1 libxcursor1 libxi6 libxtst6 \
  libasound2t64 libxdamage1 libxkbfile1 libbz2-1.0 libxrandr2 libxss1
sudo usermod -aG kvm "$(id -un)"

if [ ! -x "${SDK}/cmdline-tools/latest/bin/sdkmanager" ]; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "${tmp}/cmdline-tools.zip" "${CMDLINE_TOOLS_URL}"
  unzip -q "${tmp}/cmdline-tools.zip" -d "${tmp}"
  mkdir -p "${SDK}/cmdline-tools"
  mv "${tmp}/cmdline-tools" "${SDK}/cmdline-tools/latest"
  rm -rf "${tmp}"
fi
export ANDROID_HOME="${SDK}" ANDROID_SDK_ROOT="${SDK}"
yes | "${SDK}/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null || true
"${SDK}/cmdline-tools/latest/bin/sdkmanager" --install "platform-tools" "emulator" "${IMAGE}"

if ! "${SDK}/cmdline-tools/latest/bin/avdmanager" list avd -c | grep -Fx "${AVD}" >/dev/null; then
  echo no | "${SDK}/cmdline-tools/latest/bin/avdmanager" create avd -n "${AVD}" -k "${IMAGE}" -d "${DEVICE}"
fi
config="${HOME}/.android/avd/${AVD}.avd/config.ini"
sed -i -E '/^hw\.(ramSize|cpu\.ncore|keyboard|gpu\.enabled|gpu\.mode|camera\.back|camera\.front) ?=/d' "${config}"
# swangle renders on the CPU and, unlike swiftshader_indirect, gives non-black screenshots in VMs.
# Keep guest cores/RAM below host totals (4 vCPU / 8 GiB on Freestyle) to avoid nested-KVM CPU starvation.
printf 'hw.ramSize = %s\nhw.cpu.ncore = %s\nhw.keyboard = yes\nhw.gpu.enabled = yes\nhw.gpu.mode = swangle_indirect\nhw.camera.back = none\nhw.camera.front = none\n' \
  "${ANDROID_RAM_MB}" "${ANDROID_CORES}" >> "${config}"

adb="${SDK}/platform-tools/adb"
rm -f "${HOME}/.android/avd/${AVD}.avd/"*.lock
# Boot cold without overwriting default_boot, keeping `adb emu avd snapshot save` available.
sg kvm -c "nohup ${SDK}/emulator/emulator -avd ${AVD} -no-window -no-audio -no-boot-anim -no-snapshot-load -no-snapshot-save -gpu swangle_indirect >/tmp/emulator.log 2>&1 &"
timeout 300 "${adb}" wait-for-device
until [ "$(timeout 10 "${adb}" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done
until timeout 10 "${adb}" shell pm path android >/dev/null 2>&1; do sleep 2; done
"${adb}" shell settings put global window_animation_scale 0
"${adb}" shell settings put global transition_animation_scale 0
"${adb}" shell settings put global animator_duration_scale 0
"${adb}" shell input keyevent KEYCODE_WAKEUP
"${adb}" shell wm dismiss-keyguard
# Let System UI finish initial startup before saving the Quick Boot snapshot.
sleep 5

if [ -n "${EXPO_SDK}" ]; then
  apk_url="$(curl -fsSL https://api.expo.dev/v2/versions/latest | python3 -c \
    "import json,sys; print(json.load(sys.stdin)['data']['sdkVersions']['${EXPO_SDK}']['androidClientUrl'])")"
  curl -fsSL -o /tmp/expo-go.apk "${apk_url}"
  "${adb}" install -r /tmp/expo-go.apk
  rm -f /tmp/expo-go.apk
fi

snap_rc=0
snap_out="$("${adb}" emu avd snapshot save ready 2>&1)" || snap_rc=$?
printf '%s\n' "${snap_out}"
if [ "${snap_rc}" -ne 0 ] || ! printf '%s\n' "${snap_out}" | tr -d '\r' | grep -qx 'OK' \
  || [ ! -f "${HOME}/.android/avd/${AVD}.avd/snapshots/ready/snapshot.pb" ]; then
  echo "Error: failed to save the Quick Boot snapshot 'ready' (exit ${snap_rc})." >&2
  "${adb}" emu kill || true
  exit 1
fi
"${adb}" emu kill || true
end=$((SECONDS + 30))
while pgrep -f '[q]emu-system' >/dev/null; do
  if [ "$SECONDS" -ge "$end" ]; then
    pkill -9 -f '[q]emu-system' || true
    break
  fi
  sleep 1
done
while pgrep -f '[q]emu-system' >/dev/null; do sleep 1; done
"${adb}" kill-server >/dev/null 2>&1 || true
rm -f "${HOME}/.android/avd/${AVD}.avd/"*.lock

if [ ! -x "${HOME}/.maestro/bin/maestro" ]; then
  curl -fsSL "https://get.maestro.mobile.dev" | MAESTRO_VERSION="${MAESTRO_VERSION}" bash
fi
"${HOME}/.maestro/bin/maestro" --version

echo "Phone image ready (AVD ${AVD}${EXPO_SDK:+, Expo Go ${EXPO_SDK}}, Quick Boot snapshot 'ready', Maestro)."
