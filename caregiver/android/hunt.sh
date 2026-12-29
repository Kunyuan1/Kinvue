#!/usr/bin/env bash
# Runs the app's tests on an emulator (KV-329): `emulator.sh 30`, from anywhere, after
# `./gradlew assembleDebug assembleDebugAndroidTest`. It needs ANDROID_HOME, hardware
# acceleration, and Android's licences accepted already, which it does not do for anyone.
#
# Not a published action, nor Gradle's own managed devices: this is all either would do here, and
# the last part, two runs with the app ended in between, neither does.
set -euo pipefail

api=$1
image="system-images;android-$api;default;x86_64"
here=$(cd "$(dirname "$0")" && pwd)
tools=$(ls -d "$ANDROID_HOME"/cmdline-tools/*/bin | sort -V | tail -1)
adb=("$ANDROID_HOME/platform-tools/adb" -s emulator-5554)
log=$(mktemp -d)
# Said, or the one that makes it and the one that starts it look in different places.
export ANDROID_AVD_HOME="$log/avd"
mkdir "$ANDROID_AVD_HOME"

"$tools/sdkmanager" --install emulator "$image" < /dev/null > "$log/sdk" || { cat "$log/sdk"; exit 1; }
"$tools/avdmanager" create avd --force --name kinvue --package "$image" --device pixel_5 <<< no > /dev/null
"$ANDROID_HOME/emulator/emulator" -avd kinvue -port 5554 -no-window -no-audio -no-boot-anim \
  -no-snapshot -gpu swiftshader_indirect > "$log/emulator" 2>&1 &
emulator=$!
trap 'kill $emulator 2> /dev/null || true' EXIT

for ((waited = 0; ; waited += 2)); do
  [ "$("${adb[@]}" shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = 1 ] && break
  if [ $waited -ge 420 ] || ! kill -0 $emulator 2> /dev/null; then
    echo "the emulator did not start"; tail -40 "$log/emulator"; exit 1
  fi
  sleep 2
done
echo "Android $("${adb[@]}" shell getprop ro.build.version.release), after ${waited}s"
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
  "${adb[@]}" shell settings put global $scale 0
done
"${adb[@]}" shell settings put system screen_off_timeout 1800000

# Room for the whole run, so a test that fails early can still be read about at the end.
"${adb[@]}" logcat -G 16M
"${adb[@]}" install -r "$here/app/build/outputs/apk/debug/app-debug.apk"
"${adb[@]}" install -r "$here/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"

# TEMPORARY (KV-334), not to be merged.
stuck() {
  echo "=== STUCK: $1"
  "${adb[@]}" shell ps -A -o PID,PPID,ETIME,ARGS | grep -E 'ELAPSED| am | input |cmd |locksettings|dumpsys|instrument|kinvue' || true
  "${adb[@]}" logcat -d -s TestRunner:I | tail -5
  "${adb[@]}" shell dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' || true
  "${adb[@]}" logcat -d -b events | grep -E 'wm_|input_focus|screen_toggled' | cut -c1-200 | tail -80 || true
  "${adb[@]}" logcat -d '*:W' | tail -80 | cut -c1-250
  app=$("${adb[@]}" shell pidof app.kinvue.caregiver | tr -d '\r')
  "${adb[@]}" shell run-as app.kinvue.caregiver kill -3 $app || true
  sleep 4
  "${adb[@]}" root || true; sleep 4; "${adb[@]}" wait-for-device
  "${adb[@]}" shell 'cat $(ls -t /data/anr/* | head -1)' | grep -E -A28 '^"(main|Instr|Thread-|UiAuto)' | head -200 || true
}
failed=0
for i in recover 1 2 3; do
  echo "=== pass $i"
  which=(-e notClass app.kinvue.caregiver.RestartTest,app.kinvue.caregiver.RecoverTest)
  [ $i != recover ] || which=(-e class app.kinvue.caregiver.RecoverTest)
  "${adb[@]}" logcat -c || true
  "${adb[@]}" shell am instrument -w "${which[@]}" app.kinvue.caregiver.test/androidx.test.runner.AndroidJUnitRunner > "$log/run" 2>&1 &
  it=$!
  for ((s = 0; s < 240; s += 2)); do kill -0 $it 2> /dev/null || break; sleep 2; done
  if kill -0 $it 2> /dev/null; then cat "$log/run"; stuck "$i"; exit 1; fi
  cat "$log/run"
  if ! grep -qE '^OK \([1-9][0-9]* tests?\)' "$log/run"; then
    "${adb[@]}" logcat -d -b events | grep -E 'wm_|input_focus|screen_toggled' | cut -c1-230 || true
    failed=1
  fi
done
exit $failed
