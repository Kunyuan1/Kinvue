import subprocess, sys
A = 'caregiver/android/'
J = A + 'app/src/main/java/app/kinvue/caregiver/'
OUT = A + 'app/build/outputs/apk/'
ADB = [subprocess.os.environ['ANDROID_HOME'] + '/platform-tools/adb', '-s', 'emulator-5554']
P = 'app.kinvue.caregiver.'
def adb(*a, **k): return subprocess.run(ADB + list(a), capture_output=True, text=True, **k)
def build(*tasks):
    b = subprocess.run(['./gradlew', '-q', '--no-watch-fs', *tasks], cwd=A, capture_output=True, text=True)
    return '' if b.returncode == 0 else 'did not build: ' + b.stderr[-500:]
def install(apk):
    i = adb('install', '-r', OUT + apk)
    return '' if 'Success' in i.stdout else 'not installed: ' + (i.stdout + i.stderr)[-300:]
def test(which):
    adb('shell', 'locksettings', 'clear', '--old', '1111')
    try:
        r = adb('shell', 'am', 'instrument', '-w', '-e', 'class', P + which, 'app.kinvue.caregiver.test/androidx.test.runner.AndroidJUnitRunner', timeout=300).stdout
    except subprocess.TimeoutExpired:
        return 'caught (timed out)'
    if '\nOK (0' in r: return 'RAN NOTHING'
    if '\nOK (' in r: return 'PASSED'
    if 'FAILURES!!!' not in r and 'crashed' not in r: return 'ODD ' + r[-400:]
    return 'caught ' + ' | '.join(l.strip()[:130] for l in r.splitlines() if 'Error' in l or 'Exception' in l or l[1:3] == ') ')[:330]
exec(open('caregiver/android/breaks.list').read())
adb('uninstall', 'app.kinvue.caregiver.test'); adb('uninstall', 'app.kinvue.caregiver')
print('BREAK none, before:', build('assembleDebug', 'assembleDebugAndroidTest') or install('debug/app-debug.apk') or install('androidTest/debug/app-debug-androidTest.apk') or [test(t) for t in sorted({b[4] for b in B})], flush=True)
for name, f, old, new, which in B:
    s = open(J + f).read()
    if s.count(old) != 1:
        print(f'BREAK {name}: not applied ({s.count(old)})'); continue
    open(J + f, 'w').write(s.replace(old, new))
    print(f'BREAK {name}:', build('assembleDebug') or install('debug/app-debug.apk') or test(which), flush=True)
    open(J + f, 'w').write(s)
