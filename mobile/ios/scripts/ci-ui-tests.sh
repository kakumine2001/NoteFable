#!/usr/bin/env bash
# Runs the compiled XCUITest bundle against the offline fixture app on an iOS simulator.
# Usage: ci-ui-tests.sh <products-dir> <out-dir>
# Env: NF_IOS_MAJORS (default "26"), NF_DEVICE_FAMILY (default "iPhone"), NF_DEVICE_NAMES,
#      NF_ONLY_TESTING (optional -only-testing filter).
# Written for macOS /bin/bash (bash 3.2): no mapfile, no associative arrays, no ${var,,}, no sort -V.
set -euo pipefail

PRODUCTS=${1:?usage: ci-ui-tests.sh <products-dir> <out-dir>}
OUT=${2:?usage: ci-ui-tests.sh <products-dir> <out-dir>}

read -r -a MAJORS <<<"${NF_IOS_MAJORS:-26}"
MAJOR="${MAJORS[0]}"
DEVICE_FAMILY="${NF_DEVICE_FAMILY:-iPhone}"
case "$DEVICE_FAMILY" in
  iPhone) DEVICES=("iPhone 17 Pro" "iPhone 18 Pro" "iPhone 16 Pro" "iPhone 17" "iPhone 16") ;;
  iPad) DEVICES=("iPad Air 11-inch (M4)" "iPad Air 11-inch (M3)" "iPad Pro 11-inch (M5)" "iPad Pro 11-inch (M4)") ;;
  *) echo "::error::Unsupported simulator family: $DEVICE_FAMILY"; exit 1 ;;
esac

EXACT_DEVICES=0
if [[ -n "${NF_DEVICE_NAMES:-}" ]]; then
  IFS=',' read -r -a DEVICES <<<"$NF_DEVICE_NAMES"
  EXACT_DEVICES=1
fi
USER_DEVELOPER_DIR="${DEVELOPER_DIR:-}"

mkdir -p "$OUT"

sorted_developer_dirs() {
  python3 - <<'PY'
import glob, os, plistlib, re

def ver_key(v):
    nums = [int(x) for x in re.findall(r'\d+', v or '0')]
    return tuple(nums)

items = []
for app in glob.glob('/Applications/Xcode*.app'):
    plist_path = os.path.join(app, 'Contents', 'Info.plist')
    ver = '0'
    if os.path.exists(plist_path):
        try:
            with open(plist_path, 'rb') as fh:
                ver = str(plistlib.load(fh).get('CFBundleShortVersionString', '0'))
        except Exception:
            pass
    dev = os.path.join(app, 'Contents', 'Developer')
    if os.path.isdir(dev):
        items.append((ver_key(ver), dev))

items.sort(reverse=True)
for _, dev in items:
    print(dev)
PY
}

runtime_for_current_dev() {
  local major=$1 json rt
  json=$(xcrun simctl list runtimes -j)
  rt=$(jq -r --arg m "$major" '
    [.runtimes[] | select(.isAvailable and (.identifier | test("^com\\.apple\\.CoreSimulator\\.SimRuntime\\.iOS-" + $m + "-[0-9]+$")))]
    | sort_by(.version | split(".") | map(tonumber)) | last | .identifier // empty' <<<"$json")
  if [[ -n "$rt" ]]; then
    printf '%s\n' "$rt"
    return 0
  fi
  jq -r --arg p "com.apple.CoreSimulator.SimRuntime.iOS-${major}-" '
    [.runtimes[] | select(.isAvailable and (.identifier | startswith($p)) and ((.identifier | contains("-iPhone")) or (.identifier | contains("-iPad")) | not))]
    | sort_by(.version | split(".") | map(tonumber)) | last | .identifier // empty' <<<"$json"
}

select_xcode_for_major() {
  local major=$1 dev rt
  if [[ -n "$USER_DEVELOPER_DIR" ]]; then
    rt=$(DEVELOPER_DIR="$USER_DEVELOPER_DIR" runtime_for_current_dev "$major")
    if [[ -n "$rt" ]]; then
      printf '%s\t%s\n' "$USER_DEVELOPER_DIR" "$rt"
    fi
    return 0
  fi
  while IFS= read -r dev; do
    [[ -n "$dev" ]] || continue
    rt=$(DEVELOPER_DIR="$dev" runtime_for_current_dev "$major")
    if [[ -n "$rt" ]]; then
      printf '%s\t%s\n' "$dev" "$rt"
      return 0
    fi
  done < <(sorted_developer_dirs)
  return 0
}

devicetype_for() {
  local runtime=$1 supported name picked=""
  supported=$(xcrun simctl list runtimes -j | jq -r --arg id "$runtime" '
    .runtimes[] | select(.identifier == $id) | .supportedDeviceTypes[]?
    | select(((.name | contains("Duo")) or (.identifier | contains("Duo"))) | not)
    | "\(.name)\t\(.identifier)"')
  for name in "${DEVICES[@]}"; do
    picked=$(awk -F'\t' -v n="$name" '$1 == n { print $2; exit }' <<<"$supported")
    if [[ -n "$picked" ]]; then
      printf '%s\n' "$picked"
      return 0
    fi
  done
  if (( EXACT_DEVICES )); then return 1; fi
  picked=$(awk -F'\t' -v family="$DEVICE_FAMILY" 'index($1, family) == 1 { print $2; exit }' <<<"$supported")
  if [[ -n "$picked" ]]; then
    printf '%s\n' "$picked"
    return 0
  fi
  return 1
}

find_or_create_device() {
  local major=$1 runtime=$2 available name udid dtype
  if [[ "${CI:-}" == "true" || "${NF_REUSE_SIMULATOR:-0}" == "1" ]]; then
    available=$(xcrun simctl list devices -j | jq -r --arg rt "$runtime" '
      (.devices[$rt] // [])[]
      | select(.isAvailable and ((.name | contains("Duo")) or (.deviceTypeIdentifier | contains("Duo")) | not))
      | "\(.name)\t\(.udid)"')
    for name in "NoteFable ${DEVICE_FAMILY} ${major}" "${DEVICES[@]}"; do
      udid=$(awk -F'\t' -v n="$name" '$1 == n { print $2; exit }' <<<"$available")
      if [[ -n "$udid" ]]; then
        printf 'existing\t%s\t%s\n' "$udid" "$name"
        return 0
      fi
    done
    udid=""
    if (( ! EXACT_DEVICES )); then
      udid=$(awk -F'\t' -v family="$DEVICE_FAMILY" 'index($1, family) == 1 { print $2; exit }' <<<"$available")
    fi
    if [[ -n "$udid" ]]; then
      name=$(awk -F'\t' -v u="$udid" '$2 == u { print $1; exit }' <<<"$available")
      printf 'existing\t%s\t%s\n' "$udid" "$name"
      return 0
    fi
  fi
  dtype=$(devicetype_for "$runtime") || return 1
  udid=$(xcrun simctl create "NoteFable ${DEVICE_FAMILY} ${major}" "$dtype" "$runtime")
  printf 'created\t%s\t%s\n' "$udid" "$dtype"
}

selection=$(select_xcode_for_major "$MAJOR")
if [[ -z "$selection" ]]; then
  echo "::error::No available iOS ${MAJOR}.x simulator runtime found."
  xcrun simctl list runtimes || true
  exit 1
fi

selected_dev=""
runtime=""
IFS=$'\t' read -r selected_dev runtime <<<"$selection"
if [[ -n "$selected_dev" ]]; then
  export DEVELOPER_DIR="$selected_dev"
fi
echo "=== iOS ${MAJOR} UI tests using DEVELOPER_DIR=${DEVELOPER_DIR:-default} ==="
xcodebuild -version || true

shopt -s nullglob
xctestruns=("$PRODUCTS"/*.xctestrun)
if (( ${#xctestruns[@]} != 1 )); then
  echo "::error::Expected 1 .xctestrun in $PRODUCTS, found ${#xctestruns[@]}."
  ls -la "$PRODUCTS"
  exit 1
fi
xctestrun="${xctestruns[0]}"
echo "Using xctestrun: $xctestrun"

device_info=$(find_or_create_device "$MAJOR" "$runtime") || {
  echo "::error::No ${DEVICE_FAMILY} device type supports ${runtime}."
  exit 1
}
origin=""
udid=""
dname=""
IFS=$'\t' read -r origin udid dname <<<"$device_info"

boot_start=$(date +%s)
xcrun simctl bootstatus "$udid" -b >/dev/null
boot_end=$(date +%s)
echo "Simulator iOS ${MAJOR} ready (${origin}: ${dname}, runtime=${runtime}, udid=${udid}) in $((boot_end - boot_start))s"

xcrun simctl spawn "$udid" defaults write com.apple.keyboard.preferences DidShowContinuousPathIntroduction -int 1 || true
xcrun simctl ui "$udid" appearance light >/dev/null || true

log="$OUT/xcodebuild-uitest.log"
result_bundle="$OUT/NoteFableUITests.xcresult"
rm -rf "$result_bundle"

declare -a extra_args=()
if [[ -n "${NF_ONLY_TESTING:-}" ]]; then
  extra_args+=(-only-testing:"$NF_ONLY_TESTING")
fi

set +e
xcodebuild test-without-building \
  -xctestrun "$xctestrun" \
  -destination "platform=iOS Simulator,id=${udid}" \
  -resultBundlePath "$result_bundle" \
  -parallel-testing-enabled NO \
  ${extra_args[@]+"${extra_args[@]}"} \
  2>&1 | tee "$log"
test_rc=${PIPESTATUS[0]}
set -e

# Copy any app-side gesture debug trace written during the test run (Debug only).
app_data=$(xcrun simctl get_app_container "$udid" com.kakumine.notefable data 2>/dev/null || true)
if [[ -n "$app_data" && -f "$app_data/tmp/nf-gesture-debug.log" ]]; then
  cp "$app_data/tmp/nf-gesture-debug.log" "$OUT/gesture-debug.log"
  echo "=== Gesture debug log ==="
  cat "$OUT/gesture-debug.log"
fi

mkdir -p "$OUT/crashes"
if [[ -d "$HOME/Library/Logs/DiagnosticReports" ]]; then
  find "$HOME/Library/Logs/DiagnosticReports" -name 'NoteFable*' -exec cp {} "$OUT/crashes/" \; 2>/dev/null || true
fi

xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
if [[ "$origin" == "created" ]]; then
  xcrun simctl delete "$udid" >/dev/null 2>&1 || true
fi

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### iOS ${MAJOR} UI tests (${dname})"
    echo ""
    echo '```'
    grep -E "Test Case .* (passed|failed)|TEST (SUCCEEDED|FAILED)|Assertion Failure" "$log" | tail -n 80 || true
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi

exit "$test_rc"
