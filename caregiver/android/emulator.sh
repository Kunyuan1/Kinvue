#!/usr/bin/env bash
# Runs the app's tests on an emulator (KV-329): `emulator.sh 30`, from anywhere, after
# `./gradlew assembleDebug assembleDebugAndroidTest`. It needs ANDROID_HOME, hardware
# acceleration, and Android's licences accepted already, which it does not do for anyone.
# With a folder that `updates.sh make` filled, `emulator.sh 30 <folder>`, the releases in it too.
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

# `am instrument` ends well whatever became of the tests, so what it says is read. All of them are
# run before this fails.
failed=0
run() {
  "${adb[@]}" logcat -c || true
  "${adb[@]}" shell am instrument -w "$@" app.kinvue.caregiver.test/androidx.test.runner.AndroidJUnitRunner | tee "$log/run"
  if ! grep -qE '^OK \([1-9][0-9]* tests?\)' "$log/run"; then
    "${adb[@]}" logcat -d -t 400 '*:W' 'chromium:I' 'TestRunner:I'
    "${adb[@]}" logcat -d -b events | grep -E 'wm_|input_focus|screen_toggled' | cut -c1-230 || true
    failed=1
  fi
}
# Each run is the app started afresh: `am instrument` ends it first.
kept=app.kinvue.caregiver.RestartTest
run -e notClass "$kept,app.kinvue.caregiver.UpdateTest"
run -e class "$kept#leaves"
run -e class "$kept#finds"
if [ $# -gt 1 ]; then "$here/updates.sh" run "$2" "${adb[@]}" || failed=1; fi
exit $failed
