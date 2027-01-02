#!/usr/bin/env bash
# Shared CI runner entrypoint for agenthaul batch runs (GitHub Actions, Codemagic, Bitrise).
# Supports two modes via AGENTHAUL_MODE:
#   - ios (default): boot Apple Silicon iOS Simulator, install app/Expo Go, open URL, run Maestro, capture screenshots.
#   - cmd: run arbitrary build/lint/test commands and collect matching artifacts into AGENTHAUL_OUT.
set -euo pipefail

MODE="${AGENTHAUL_MODE:-ios}"
OUT="${AGENTHAUL_OUT:-agenthaul-artifacts}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

run_setup() {
  if [ -n "${AGENTHAUL_SETUP:-}" ]; then
    echo ":: agenthaul setup ::" >&2
    bash -c "$AGENTHAUL_SETUP"
  fi
}

if [ "$MODE" = "cmd" ]; then
  run_setup
  if [ -z "${AGENTHAUL_CMD:-}" ]; then
    echo "AGENTHAUL_CMD is required when AGENTHAUL_MODE=cmd" >&2
    exit 1
  fi
  echo ":: agenthaul cmd ::" >&2
  set +e
  bash -c "$AGENTHAUL_CMD" >"$OUT/command.log" 2>&1
  CMD_RC=$?
  set -e
  cat "$OUT/command.log"
  if [ -n "${AGENTHAUL_ARTIFACTS:-}" ]; then
    shopt -s nullglob globstar
    while IFS= read -r pattern; do
      [ -n "$pattern" ] || continue
      for match in $pattern; do
        [ -e "$match" ] || continue
        mkdir -p "$OUT/files/$(dirname "$match")"
        cp -R "$match" "$OUT/files/$match"
      done
    done <<< "$AGENTHAUL_ARTIFACTS"
  fi
  exit "$CMD_RC"
fi

if [ "$MODE" != "ios" ]; then
  echo "Unknown AGENTHAUL_MODE: $MODE (expected 'ios' or 'cmd')" >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "iOS Simulator mode requires a macOS runner (got $(uname -s))." >&2
  exit 1
fi

run_setup

DEVICE_NAME="${AGENTHAUL_IOS_DEVICE:-iPhone 16}"
SIM_SELECTION="$(
  xcrun simctl list devices available --json | python3 -c '
import json, re, sys
want = sys.argv[1]
data = json.load(sys.stdin).get("devices", {})
# Prefer newest iOS runtime first.
runtimes = sorted((rt for rt in data.keys() if "iOS" in rt), reverse=True)

def score(name):
    low = name.lower()
    if name == want:
        return 0
    if any(k in low for k in ("duo", "fold", "flip")):
        return 4
    if re.fullmatch(r"iPhone \d+", name):
        return 1
    if re.search(r"iPhone \d+\s+Pro$", name):
        return 2
    return 3

best = None
for rt in runtimes:
    for d in data[rt]:
        if not d.get("isAvailable", True):
            continue
        name = d.get("name", "")
        if "iPhone" not in name:
            continue
        cand = (score(name), name, rt, d["udid"])
        if cand[0] == 0:
            print(f"{cand[3]}\t{cand[1]}\t{cand[2]}")
            raise SystemExit(0)
        if best is None or cand[0] < best[0]:
            best = cand
if best:
    print(f"{best[3]}\t{best[1]}\t{best[2]}")
    raise SystemExit(0)
raise SystemExit(1)
' "$DEVICE_NAME"
)"

IFS=$'\t' read -r UDID SELECTED_NAME SELECTED_RUNTIME <<< "$SIM_SELECTION"
if [ -z "${UDID:-}" ]; then
  echo "No available iOS Simulator found (requested: $DEVICE_NAME)." >&2
  xcrun simctl list devices available >&2
  exit 1
fi

echo ":: Booting iOS Simulator $UDID (${SELECTED_NAME:-$DEVICE_NAME}, ${SELECTED_RUNTIME:-unknown}) ::" >&2
xcrun simctl boot "$UDID" || true
xcrun simctl bootstatus "$UDID" -b

sim_screenshot() {
  local dest="$1"
  local err
  if err="$(xcrun simctl io "$UDID" screenshot "$dest" 2>&1)"; then
    return 0
  fi
  if printf '%s' "$err" | grep -q -- '--display='; then
    local display
    display="$(printf '%s\n' "$err" | sed -n 's/.*--display=\([0-9A-Za-z_-]*\).* (primary).*/\1/p' | head -n 1 || true)"
    [ -n "$display" ] || display="$(printf '%s\n' "$err" | sed -n 's/.*--display=\([0-9A-Za-z_-]*\).*/\1/p' | head -n 1 || true)"
    if [ -n "$display" ]; then
      xcrun simctl io "$UDID" screenshot --display="$display" "$dest"
      return $?
    fi
  fi
  printf '%s\n' "$err" >&2
  return 1
}

FLOWS_DIR=""
capture_final() {
  sim_screenshot "$OUT/final.png" >&2 || true
  xcrun simctl spawn "$UDID" log show --last 2m --style compact >"$OUT/simulator.log" 2>/dev/null || true
  if [ -n "${FLOWS_DIR:-}" ]; then
    rm -rf "$FLOWS_DIR"
  fi
}
trap capture_final EXIT

install_app_from_archive() {
  local archive="$1"
  local unpack_dir
  unpack_dir="$(mktemp -d)"
  case "$archive" in
    *.tar.gz|*.tgz) tar -xzf "$archive" -C "$unpack_dir" ;;
    *.zip) unzip -q "$archive" -d "$unpack_dir" ;;
    *) tar -xzf "$archive" -C "$unpack_dir" 2>/dev/null || unzip -q "$archive" -d "$unpack_dir" ;;
  esac
  local app
  app="$(find "$unpack_dir" -maxdepth 4 -name '*.app' -type d | head -n 1 || true)"
  if [ -z "$app" ] && [ -f "$unpack_dir/Info.plist" ]; then
    # Expo distributes iOS Simulator Expo Go tarballs as raw .app contents at the archive root.
    local wrapped
    wrapped="$(mktemp -d)"
    mv "$unpack_dir" "$wrapped/App.app"
    unpack_dir="$wrapped"
    app="$wrapped/App.app"
  fi
  if [ -z "$app" ]; then
    rm -rf "$unpack_dir"
    echo "No .app bundle found inside $archive" >&2
    exit 1
  fi
  echo ":: Installing $app onto $UDID ::" >&2
  xcrun simctl install "$UDID" "$app"
  rm -rf "$unpack_dir"
}

if [ -n "${AGENTHAUL_IOS_BUILD_CMD:-}" ]; then
  echo ":: Building iOS Simulator app ::" >&2
  bash -c "$AGENTHAUL_IOS_BUILD_CMD"
fi

if [ -n "${AGENTHAUL_IOS_APP_PATH:-}" ] && [ -d "$AGENTHAUL_IOS_APP_PATH" ]; then
  echo ":: Installing $AGENTHAUL_IOS_APP_PATH onto $UDID ::" >&2
  xcrun simctl install "$UDID" "$AGENTHAUL_IOS_APP_PATH"
elif [ -n "${AGENTHAUL_IOS_APP_URL:-}" ]; then
  TMP_ARCHIVE="$(mktemp)"
  curl -fsSL -o "$TMP_ARCHIVE" "$AGENTHAUL_IOS_APP_URL"
  install_app_from_archive "$TMP_ARCHIVE"
  rm -f "$TMP_ARCHIVE"
elif [ -n "${AGENTHAUL_IOS_EXPO_SDK:-}" ]; then
  echo ":: Installing Expo Go for SDK ${AGENTHAUL_IOS_EXPO_SDK} ::" >&2
  EXPO_URL="$(
    curl -fsSL https://api.expo.dev/v2/versions/latest | python3 -c '
import json, sys
sdk = sys.argv[1]
versions = json.load(sys.stdin)["data"]["sdkVersions"]
key = sdk if sdk in versions else f"{sdk}.0.0"
print(versions[key]["iosClientUrl"])
' "$AGENTHAUL_IOS_EXPO_SDK"
  )"
  TMP_ARCHIVE="$(mktemp).tar.gz"
  curl -fsSL -o "$TMP_ARCHIVE" "$EXPO_URL"
  install_app_from_archive "$TMP_ARCHIVE"
  rm -f "$TMP_ARCHIVE"
elif [ -n "${AGENTHAUL_IOS_BUILD_CMD:-}" ]; then
  BUILT_APP="$(find . "${RUNNER_TEMP:-/tmp}" -maxdepth 6 -name '*.app' -type d 2>/dev/null | head -n 1 || true)"
  if [ -n "$BUILT_APP" ]; then
    echo ":: Installing built app $BUILT_APP onto $UDID ::" >&2
    xcrun simctl install "$UDID" "$BUILT_APP"
  fi
fi

if [ -n "${AGENTHAUL_IOS_OPEN_URL:-}" ]; then
  echo ":: Opening URL on simulator ::" >&2
  OPEN_OK=0
  for attempt in 1 2 3; do
    if xcrun simctl openurl "$UDID" "$AGENTHAUL_IOS_OPEN_URL"; then
      OPEN_OK=1
      break
    fi
    if [ "$attempt" -lt 3 ]; then
      echo ":: openurl attempt ${attempt} failed; retrying in 2s ::" >&2
      sleep 2
    fi
  done
  if [ "$OPEN_OK" -ne 1 ]; then
    echo "Failed to open URL on simulator after 3 attempts." >&2
    exit 1
  fi
  sleep "${AGENTHAUL_IOS_WAIT_SECONDS:-8}"
  sim_screenshot "$OUT/opened.png"
fi

if [ -n "${AGENTHAUL_IOS_CMD:-}" ]; then
  echo ":: Running iOS simulator command ::" >&2
  AGENTHAUL_IOS_UDID="$UDID" bash -c "$AGENTHAUL_IOS_CMD"
fi

if [ -n "${AGENTHAUL_MAESTRO_TARGET:-}" ]; then
  MAESTRO_TARGET="$AGENTHAUL_MAESTRO_TARGET"
  if [ -n "${AGENTHAUL_MAESTRO_FLOWS_B64:-}" ]; then
    FLOWS_DIR="$(mktemp -d)"
    MAESTRO_TARGET="$(
      python3 -c '
import base64, io, os, sys, tarfile
flows_dir = os.path.realpath(sys.argv[1])
target = sys.argv[2]
raw = base64.b64decode(os.environ["AGENTHAUL_MAESTRO_FLOWS_B64"])
with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tf:
    for m in tf.getmembers():
        if m.issym() or m.islnk() or m.isdev():
            raise SystemExit(f"unsafe tar entry type: {m.name}")
        dest = os.path.realpath(os.path.join(flows_dir, m.name))
        if dest != flows_dir and not dest.startswith(flows_dir + os.sep):
            raise SystemExit(f"unsafe tar entry path: {m.name}")
    tf.extractall(flows_dir)
resolved = os.path.realpath(os.path.join(flows_dir, target))
if resolved != flows_dir and not resolved.startswith(flows_dir + os.sep):
    raise SystemExit(f"Maestro target escapes flows dir: {target}")
print(resolved)
' "$FLOWS_DIR" "$MAESTRO_TARGET"
    )"
  fi
  if [ ! -e "$MAESTRO_TARGET" ]; then
    echo "Maestro target not found: $MAESTRO_TARGET" >&2
    exit 1
  fi
  MAESTRO_TARGET_ABS="$(
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$MAESTRO_TARGET"
  )"
  export MAESTRO_CLI_NO_ANALYTICS=1
  export MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
  export MAESTRO_DISABLE_UPDATE_CHECK=true
  export MAESTRO_DRIVER_STARTUP_TIMEOUT="${MAESTRO_DRIVER_STARTUP_TIMEOUT:-300000}"
  export PATH="$HOME/.maestro/bin:$PATH"
  if ! command -v maestro >/dev/null 2>&1; then
    echo ":: Installing Maestro CLI (${AGENTHAUL_MAESTRO_VERSION:-2.13.0}) ::" >&2
    curl -fsSL https://get.maestro.mobile.dev | MAESTRO_VERSION="${AGENTHAUL_MAESTRO_VERSION:-2.13.0}" bash >&2
  fi
  MAESTRO_ARGS=(--no-ansi test --udid "$UDID" --format junit --output "$OUT/report.xml" --test-output-dir "$OUT/maestro")
  if [ -n "${AGENTHAUL_MAESTRO_APP_ID:-}" ]; then
    MAESTRO_ARGS+=(-e "APP_ID=$AGENTHAUL_MAESTRO_APP_ID")
  fi
  if [ -n "${AGENTHAUL_MAESTRO_ENV_B64:-}" ]; then
    while IFS= read -r kv; do
      [ -n "$kv" ] && MAESTRO_ARGS+=(-e "$kv")
    done < <(
      python3 -c '
import base64, json, sys
obj = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
for k, v in obj.items():
    if v != "":
        print(f"{k}={v}")
' "$AGENTHAUL_MAESTRO_ENV_B64"
    )
  fi
  mkdir -p "$OUT/maestro"
  echo ":: Running Maestro flows: $AGENTHAUL_MAESTRO_TARGET ::" >&2
  (cd "$OUT/maestro" && maestro "${MAESTRO_ARGS[@]}" "$MAESTRO_TARGET_ABS")
fi
