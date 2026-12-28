import hashlib, subprocess, sys
APK = 'caregiver/android/app/build/outputs/apk/debug/app-debug.apk'
sha = lambda: hashlib.sha256(open(APK, 'rb').read()).hexdigest()[:12]
whole = sha()
A = 'caregiver/android/'
J = A + 'app/src/main/java/app/kinvue/caregiver/'
ADB = [subprocess.os.environ['ANDROID_HOME'] + '/platform-tools/adb', '-s', 'emulator-5554']
P = 'app.kinvue.caregiver.'
B = [
 ('a folder that will not open', 'PhoneDisk.java', 'OsConstants.O_RDONLY', 'OsConstants.O_WRONLY', 'KeepingTest'),
 ('a request made again', 'RelayRequest.java', 'to.setFixedLengthStreamingMode(bytes.length);', '', 'RelayRequestTest'),
 ('redirects followed', 'RelayRequest.java', 'to.setInstanceFollowRedirects(false);', '', 'RelayRequestTest'),
 ('a key outside the Keystore', 'PhoneKey.java', 'return maker.generateKey();', 'maker.generateKey(); KeyGenerator m = KeyGenerator.getInstance("AES"); m.init(256); return m.generateKey();', 'KeepingTest'),
 ('Back leaves it open', 'MainActivity.java', '        lock.lock();\n        moveTaskToBack(true);', '        moveTaskToBack(true);', 'LockTest#locksAndLeavesOnBack'),
 ('open from the start', 'MainActivity.java', 'if (state == null) lock.lock();', '', 'LockTest#isLockedWhenOpenedFromTheStartThoughItWentOnRunning'),
 ('no fresh question', 'MainActivity.java', 'if (!lock.isOpen()) question.left();', '', 'LockTest#locksAndLeavesOnBack'),
 ('a screen not told', 'MainActivity.java', 'lock.watch(this, this::changed);', '', 'LockTest#uncoversAScreenDrawnAnewWhoeverWasAsked'),
 ('the page not paused', 'MainActivity.java', 'else page.onPause();', '', 'PageTest'),
 ('the page not asked', 'MainActivity.java', 'if (!lock.isOpen() || bridge == null) {', 'if (true) {', 'PageTest#goesBackInThePageBeforeItLeavesTheApp'),
 ('a dark screen not heard', 'CaregiverApp.java', 'Intent.ACTION_SCREEN_OFF', 'Intent.ACTION_SCREEN_ON', 'LockTest#locksAsTheScreenGoesDark'),
]
for name, f, old, new, test in B:
    s = open(J + f).read()
    if s.count(old) != 1:
        print(f'BREAK {name}: not applied ({s.count(old)})'); continue
    open(J + f, 'w').write(s.replace(old, new))
    b = subprocess.run(['./gradlew', '--no-watch-fs', 'assembleDebug'], cwd=A, capture_output=True, text=True)
    print(f'BREAK {name}: apk {whole} -> {sha()};', [l for l in b.stdout.splitlines() if 'compileDebugJava' in l or 'packageDebug' in l or 'actionable' in l])
    if b.returncode:
        print(f'BREAK {name}: did not build', b.stderr[-600:])
    else:
        if sha() == whole: print(f'BREAK {name}: SAME APP'); open(J + f, 'w').write(s); continue
        i = subprocess.run(ADB + ['install', '-r', APK], capture_output=True, text=True)
        if 'Success' not in i.stdout: print(f'BREAK {name}: NOT INSTALLED', i.stdout[-300:], i.stderr[-300:]); open(J + f, 'w').write(s); continue
        subprocess.run(ADB + ['shell', 'locksettings', 'clear', '--old', '1111'], capture_output=True)
        try:
            r = subprocess.run(ADB + ['shell', 'am', 'instrument', '-w', '-e', 'class', P + test, 'app.kinvue.caregiver.test/androidx.test.runner.AndroidJUnitRunner'], capture_output=True, text=True, timeout=300).stdout
        except subprocess.TimeoutExpired:
            r = 'timed out'
        ok = '\nOK (' in r
        why = [l.strip()[:170] for l in r.splitlines() if 'Error' in l or 'Exception' in l or l[:2] in ('1)', '2)')]
        print(f'BREAK {name}: {"GOT THROUGH" if ok else "caught"}', why[:4])
    open(J + f, 'w').write(s)
    sys.stdout.flush()
