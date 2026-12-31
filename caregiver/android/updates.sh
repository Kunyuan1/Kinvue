#!/usr/bin/env bash
# Whether the app the family installs opens, and updates with nothing lost (KV-367). It is the one
# build that is shrunk, and takes no tests, so it is held as a person would hold it: opened, given
# the PIN, and read off the screen.
#
#     updates.sh make <folder>          after `./gradlew assembleDebug assembleDebugAndroidTest`
#     updates.sh run <folder> <adb…>    from `emulator.sh`, on an emulator already up
#
# `make` signs with throwaway keys, by `trial.ts`, which builds and signs as `release.ts` does and
# takes no other key.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
what=$1
dir=$2
app=app.kinvue.caregiver

if [ "$what" = make ]; then
  mkdir -p "$dir"
  # The one that `signing.ts` takes, which is never a preview.
  tools=${ANDROID_HOME:?has to say where the Android SDK is}/build-tools
  newest=$(ls "$tools" | grep -E '^[0-9]+(\.[0-9]+)*$' | sort -V | tail -1 || true)
  if [ -z "$newest" ]; then
    echo "FAILED: no build tools in $tools, or only previews of them (ANDROID_HOME)"
    exit 1
  fi
  signs=$tools/$newest/apksigner
  for key in ours another; do
    # Its certificate left readable, as the guide has the family's made.
    keytool -J-Dkeystore.pkcs12.certProtectionAlgorithm=NONE -genkeypair -storetype PKCS12 -keystore "$dir/$key.p12" -storepass throwaway \
      -alias kinvue -keyalg RSA -keysize 2048 -validity 30 -dname CN=throwaway
  done
  # Typed at the prompt that a person gets, as far as a script can.
  for build in 2 3; do
    echo throwaway | node "$here/../scripts/trial.ts" $build "$dir/ours.p12" "$dir/release-$build.apk"
  done
  sign() { "$signs" sign --ks "$dir/$1.p12" --ks-pass pass:throwaway --v4-signing-enabled false --out "$dir/$2" "$3"; }
  sign another another-key.apk "$dir/release-3.apk"
  # What the releases are installed over. Number 1, and by the same key, or it would be no update.
  sign ours before.apk "$here/app/build/outputs/apk/debug/app-debug.apk"
  sign ours before-test.apk "$here/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"
  exit
fi

adb=("${@:3}")
fail() {
  echo "FAILED: $*"
  "${adb[@]}" shell dumpsys window | grep mCurrentFocus || true
  "${adb[@]}" logcat -d -t 400 '*:W' 'chromium:I' || true
  exit 1
}
focus() { "${adb[@]}" shell dumpsys window | grep mCurrentFocus || true; }
# The words on the screen, the page's among them. It fails while the screen is still moving.
words() {
  "${adb[@]}" shell 'rm -f /sdcard/words.xml; uiautomator dump /sdcard/words.xml > /dev/null 2>&1; cat /sdcard/words.xml 2> /dev/null' || true
}
number() { "${adb[@]}" shell dumpsys package $app | grep -oE 'versionCode=[0-9]+' | head -1 | cut -d= -f2; }

installs() {
  "${adb[@]}" install -r "$dir/release-$1.apk" || fail "release $1 did not install"
  [ "$(number)" = "$1" ] || fail "this is number $(number), and not $1"
  ! "${adb[@]}" shell run-as $app true > /dev/null 2>&1 || fail 'this is a debug build'
}
# With Android's own reason: any other would say nothing of what is being asked.
refuses() {
  local said
  if said=$("${adb[@]}" install -r "$dir/$1" 2>&1); then fail "it installed $1"; fi
  [[ $said == *$2* ]] || fail "it refused $1, but said: $said"
  echo "refused $1: $2"
}
opens() {
  local end=$((SECONDS + 120)) asked=no seen='' want missing=' anything but what asks for the PIN'
  "${adb[@]}" shell am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n $app/.MainActivity > /dev/null
  while [ $SECONDS -lt $end ]; do
    if focus | grep -qE 'BiometricPrompt|ConfirmDevice|ConfirmLock'; then
      # It is drawn a moment before it hears a key.
      asked=yes
      sleep 2
      "${adb[@]}" shell input text 1111
      "${adb[@]}" shell input keyevent KEYCODE_ENTER
      sleep 2
      continue
    fi
    seen=$(words)
    missing=
    for want in "${wanted[@]}"; do [[ $seen == *"$want"* ]] || missing+=" '$want'"; done
    if [ -z "$missing" ]; then
      [ $asked = yes ] || fail 'it opened without asking for the PIN'
      echo "opened, and shows: ${wanted[*]}"
      return
    fi
    sleep 1
  done
  echo "$seen" | grep -oE '(text|content-desc)="[^"]+"' || true
  fail "never shown:$missing"
}

"${adb[@]}" uninstall $app > /dev/null 2>&1 || true
"${adb[@]}" uninstall $app.test > /dev/null 2>&1 || true
"${adb[@]}" install "$dir/before.apk"
"${adb[@]}" install "$dir/before-test.apk"
said=$("${adb[@]}" shell am instrument -w -e class $app.UpdateTest#leaves $app.test/androidx.test.runner.AndroidJUnitRunner)
[[ $said == *'OK (1 test)'* ]] || fail "nothing was left to find: $said"
"${adb[@]}" uninstall $app.test
"${adb[@]}" shell input keyevent KEYCODE_WAKEUP
"${adb[@]}" shell wm dismiss-keyguard
"${adb[@]}" shell locksettings set-pin 1111
trap '"${adb[@]}" shell locksettings clear --old 1111 || true' EXIT
"${adb[@]}" logcat -c || true

# `minWebViewVersion`. The oldest Android the app runs on comes with an older one, and says so
# instead: there, that the release opens is all this can see.
webview=$("${adb[@]}" shell dumpsys webviewupdate | sed -nE 's/.*Current WebView package.*, ([0-9]+)\..*/\1/p' | head -1)
[ -n "$webview" ] || fail 'cannot tell which webview this is'
if [ "$webview" -lt 111 ]; then wanted=('Android System WebView'); else wanted=(Rosa 'December 19'); fi

installs 2
opens
installs 3
opens
refuses release-2.apk INSTALL_FAILED_VERSION_DOWNGRADE
refuses another-key.apk INSTALL_FAILED_UPDATE_INCOMPATIBLE
[ "$(number)" = 3 ] || fail "a refused app changed it to $(number)"
"${adb[@]}" shell am force-stop $app
opens
echo 'OK: two releases installed over a version before them, and two refused, with nothing lost'
