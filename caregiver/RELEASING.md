# Releasing the caregiver's app

For whoever makes the Android app that the family installs, and puts it on their phones. The app
itself is described in [`README.md`](../README.md#the-caregivers-app-on-android-kv-327).

**In a hurry?**

- [A phone will not take an update](#a-phone-will-not-take-an-update)
- [The key was lost](#the-key-was-lost)
- [Someone else got the key](#someone-else-got-the-key)

This is for one household and its own phones (KV-35). Listing the app in a store, or giving it to
anyone outside the household, needs proper advice first.

**One rule matters more than the rest: nobody removes the app to fix an update.** Removing it deletes
the check-ins on that phone and its pairings. They are in no backup, on purpose, and a phone that is
paired again gets only the later check-ins and those that the person's usual is worked out from.

## Once, before the first phone

### Make the key

Android installs only a signed app, and updates it only with one signed by the same key. **You make
the key and you keep it.** It is never in this repository, which is public, and never in CI.

With a JDK installed, in PowerShell:

```powershell
keytool "-J-Dkeystore.pkcs12.certProtectionAlgorithm=NONE" -genkeypair -storetype PKCS12 -keystore "$HOME\kinvue-caregiver.p12" -alias kinvue -keyalg RSA -keysize 4096 -validity 18250 -dname "CN=Kinvue"
```

It asks for a new password twice. Take a long one from a password manager. The name in `-dname` can
be read by anyone who has the app, so it is not yours. The first setting leaves the key's certificate
readable without the password, as it is in every app the key signs. The key itself stays locked. A
release then sees at once that it was given the wrong key.

**Keep a second copy of the file somewhere other than this computer**, and the password in a password
manager, not beside it. Nobody can make this key again: not you, not Google.

### Say whose key it is

Every release is compared with the key that `main` names, and with none named there is no release, the
first one included. Set up [the folder for releases](#making-a-release), and in it:

```powershell
npm run release -w caregiver -- --first "$HOME\kinvue-caregiver.p12"
```

It asks for the key's password, writes the key's fingerprint to `caregiver/android/signer.txt`, and
makes no app. Commit that file on a branch, and merge it in a PR as usual. A fingerprint is public.

### Tell Google about the app

As read on 2026-12-30, and worth reading again before you do it:
[Android developer verification](https://developer.android.com/developer-verification/guides/faq).

From some time in 2027, a phone with Google's services will not install **or update** an app that
Google has not been told of, unless it comes over a cable, or its owner has gone through a one-time
opt-in on that phone. The opt-in includes a wait of 24 hours.

A [limited distribution account](https://support.google.com/android-developer-console/answer/17131204)
avoids that. It is free, asks for no government ID, and covers up to 50 phones. It does need a Google
account with 2-Step Verification and a payments profile, and it tells Google that the app exists and
which phones have it.

1. **Do this before the app is on any real phone.** The account takes only an app name that has never
   been seen on Android. Google does not say whether a build run from Android Studio counts.
2. Register the name `app.kinvue.caregiver`, with the key's certificate. This prints its SHA-256:

   ```powershell
   keytool -list -v -keystore "$HOME\kinvue-caregiver.p12" -alias kinvue
   ```

3. Authorize each phone, with the QR code or the link that the account gives you. A link lasts 7 days.

Nobody has done this for Kinvue yet, so expect the steps to differ.

## Making a release

It needs a JDK, 21 or later, and Android Studio, which brings Android's build tools and asks you to
accept Google's licences.

Build from a folder kept for releases, so nothing you are working on gets in. The first time, from
your usual checkout:

```powershell
git fetch origin
git worktree add --detach ..\kinvue-release origin/main
```

Then, each time, **see that `main` passed on the emulators**: nothing else opens the app as the family
gets it, and a PR that did not touch it is merged without them. A phone that has a release that will
not open can take only a newer one. This has to say `success`, for the newest commit:

```powershell
git fetch origin
gh run list --workflow ci.yml --commit (git rev-parse origin/main)
```

If anything is merged after that, look again: the release says at the end which commit it was built
from. Then, in the folder for releases:

```powershell
git fetch origin
git switch --detach origin/main
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
npm run release -w caregiver -- "$HOME\kinvue-caregiver.p12"
```

It installs the app's packages again, builds it, and then Android's own tool asks for the key's
password. Nothing of this project's sees it or keeps it. An app signed by another key than `main` names
is deleted, and there is nothing to hand out.

**That folder is for releases only**, and nothing is released anywhere else. The desktop app and the
relay do not run from it, since their packages are not installed there. No package that is may run a
script of its own, on the computer that is about to be told the password. A file there that is not on
`main` stops the release: delete it, or move it out.

**Keep the releases that are in it.** They are how a release knows that its number is higher than the
last one's.

The app is written to `caregiver\android\release\kinvue-<number>.apk`. The number is how many commits
`main` has, so it goes up with every change merged, and a phone shows it under Settings, at the end
of the app's version. To find the commit that release 712 was built from:

```powershell
git rev-list --reverse origin/main | Select-Object -Index (712 - 1)
```

If it says that `main` has fewer commits than it had, its history was written again. **Hand nothing
out, and let nobody remove the app.** Open a ticket: the number has to be raised past the last one.

If `git switch` says that `signer.txt` "would be overwritten", the copy that `--first` left is in the
way of the merged one. Delete it and switch again.

## Putting it on a phone

**The first time, hand it over yourself**: by cable, or by sending it in a way that only the two of
you use. From then on the phone checks that an update is signed by the same key. It has nothing to
check the first one against.

- **Over a cable**, with USB debugging turned on in the phone's developer options:

  ```powershell
  & "$env:ANDROID_HOME\platform-tools\adb.exe" install -r caregiver\android\release\kinvue-<number>.apk
  ```

  Turn USB debugging off again after.
- **From the file**, opened on the phone. Android asks whether the app that opened it may install
  others. Allow it, install, and take the permission back in Settings.

**An update goes on the same way, over the app that is there.** The check-ins, the pairings and the
daily reminder stay. Nothing updates by itself, and nobody is told that there is a new version, so
tell them.

Never put a debug build (`installDebug`) on a phone somebody uses. It is signed by another key, so
no release would go over it.

## When something goes wrong

### A phone will not take an update

Android often says only "App not installed". **Do not remove the app.** Over a cable it gives the
reason:

| It says | Why, and what to do |
|---|---|
| `INSTALL_FAILED_VERSION_DOWNGRADE` | The phone has a newer one. Nothing needs doing, or make a new release |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | It is signed by another key. Find the right key, and compare it with `signer.txt` |
| Anything about verification | Google has not been told of the app, or of this phone: [see above](#tell-google-about-the-app). Over a cable it still installs |

### The key was lost

Look for the second copy first. With neither, the phones keep working as they are and can never be
updated. Only then is removing the app the way on, and it costs each phone what is said at the top:

1. [Make a new key](#make-the-key), delete `signer.txt` in a PR, and
   [say whose key it is](#say-whose-key-it-is) again.
2. Remove each phone at the check-in computer, so nothing more is sent to it.
3. Install the new app on it and pair it again.

Google's account knows the app by its old key, so ask there before you begin.

### Someone else got the key

With the key **and** its password, they could make an app that the phones take for an update of this
one, and it could read the check-ins. They would still have to get somebody to install it. So tell
everyone at once to install nothing unless it comes from you.

A key cannot be called back. Android can move an app to a new key while you still have the old one,
and phones then keep everything, but `npm run release` does not do it. Open a ticket for that before
anybody removes the app.

If only the file got out, and its password is long and nowhere else, nobody can sign with it. Treat it
the same way, without the hurry.
