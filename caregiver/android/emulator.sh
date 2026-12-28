#!/usr/bin/env bash
# Runs the app's tests on an emulator (KV-329): `emulator.sh 30`, from anywhere, after
# `./gradlew assembleDebug assembleDebugAndroidTest`. It needs ANDROID_HOME, hardware
# acceleration, and Android's licences accepted already, which it does not do for anyone.
#
# Not a published action, nor Gradle's own managed devices: this is all either would do here, and
# the last part, the app ended between two runs, neither does.
set -euo pipefail

api=$1
image="system-images;android-$api;default;x86_64"
here=$(cd "$(dirname "$0")" && pwd)
tools=$(ls -d "$ANDROID_HOME"/cmdline-tools/*/bin | sort -V | tail -1)
adb="$ANDROID_HOME/platform-tools/adb -s emulator-5554"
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
  [ "$($adb shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = 1 ] && break
  if [ $waited -ge 420 ] || ! kill -0 $emulator 2> /dev/null; then
    echo "the emulator did not start"; tail -40 "$log/emulator"; exit 1
  fi
  sleep 2
done
echo "Android $($adb shell getprop ro.build.version.release), after ${waited}s"
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
  $adb shell settings put global $scale 0
done
$adb shell settings put system screen_off_timeout 1800000

$adb install -r "$here/app/build/outputs/apk/debug/app-debug.apk"
$adb install -r "$here/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"

# `am instrument` ends well whatever became of the tests, so what it says is read. All of them are
# run before this fails.
failed=0
run() {
  $adb logcat -c || true
  $adb shell am instrument -w "$@" app.kinvue.caregiver.test/androidx.test.runner.AndroidJUnitRunner | tee "$log/run"
  if ! grep -qE '^OK \([1-9][0-9]* tests?\)' "$log/run"; then
    $adb logcat -d -t 400 '*:W' 'chromium:I' 'TestRunner:I'
    failed=1
  fi
}
kept=app.kinvue.caregiver.RestartTest
for i in $(seq 25); do
  $adb logcat -c; $adb logcat -b events -c
  $adb shell locksettings clear --old 1111 > /dev/null 2>&1 || true
  timeout 200 $adb shell am instrument -w -e class app.kinvue.caregiver.LockTest#staysOpenForAMomentInAnotherApp app.kinvue.caregiver.test/androidx.test.runner.AndroidJUnitRunner > "$log/run" || true
  if grep -q '^OK (1 test)' "$log/run"; then echo "BREAK round $i: ok"; else
    echo "BREAK round $i: FAILED $(grep -m1 Error: "$log/run" | cut -c1-200)"; grep -m8 -E 'at app.kinvue' "$log/run" || true
    $adb logcat -d -b events | grep -E 'wm_|input_focus|keyguard|screen_toggled|power_' | grep -vE 'wm_task_moved' | cut -c1-210 | head -150 | sed 's/^/EV /'
  fi
done
exit 0
run -e notClass $kept
run -e class "$kept#leaves"
$adb shell am force-stop app.kinvue.caregiver
run -e class "$kept#finds"
exit $failed
