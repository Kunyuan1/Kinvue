package app.kinvue.caregiver;

import static org.junit.Assert.assertFalse;

import android.app.Activity;
import android.app.Application;
import android.app.Instrumentation;
import android.app.KeyguardManager;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

/**
 * The phone a test is on (KV-329), held as a person would hold it: keys are pressed, the app is
 * opened as its icon opens it, and the PIN is typed into Android's own prompt.
 */
final class Phone {

    static final String PIN = "1111";
    private static final Instrumentation TEST = InstrumentationRegistry.getInstrumentation();

    /** The app's screen now, and whether it is the one in front. */
    static volatile MainActivity screen;
    static volatile boolean inFront;
    /** Whether Android has put it away, which can be a while after another is in front. */
    static volatile boolean putAway;
    /** What the screen and the lock went through, for a test that fails to say. */
    private static final StringBuffer WENT = new StringBuffer();

    static {
        ((Application) TEST.getTargetContext().getApplicationContext()).registerActivityLifecycleCallbacks(new Watch());
        AppLock lock = app().lock;
        lock.watch(WENT, () -> WENT.append(lock.isOpen() ? " opened@" : " locked@").append(SystemClock.elapsedRealtime()));
    }

    static CaregiverApp app() {
        return CaregiverApp.of(TEST.getTargetContext());
    }

    /**
     * As `adb shell` would, without a shell to read quotes or pipes. One that never ends fails the
     * test by name, and does not hold the whole run until CI stops it with nothing said (KV-334).
     */
    static String shell(String command) throws Exception {
        ParcelFileDescriptor said = TEST.getUiAutomation().executeShellCommand(command);
        FutureTask<String> read = new FutureTask<>(() -> {
            try (InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(said)) {
                ByteArrayOutputStream all = new ByteArrayOutputStream();
                byte[] some = new byte[8192];
                for (int n; (n = in.read(some)) != -1; ) all.write(some, 0, n);
                return new String(all.toByteArray(), StandardCharsets.UTF_8);
            }
        });
        Thread reader = new Thread(read, "shell: " + command);
        reader.setDaemon(true);
        reader.start();
        try {
            return read.get(60, TimeUnit.SECONDS);
        } catch (TimeoutException e) {
            read.cancel(true);
            said.close();
            throw new AssertionError("never ended: " + command + "; at " + SystemClock.elapsedRealtime() + WENT);
        }
    }

    static void press(String key) throws Exception {
        shell("input keyevent " + key);
    }

    static void openTheApp() throws Exception {
        shell("am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n app.kinvue.caregiver/.MainActivity");
        until("the app is in front", () -> inFront);
    }

    /** As swiping it away from the recent apps does, when the app goes on running. */
    static void closeTheApp() throws Exception {
        MainActivity last = screen;
        if (last == null) return;
        onScreen(() -> {
            last.finishAndRemoveTask();
            return null;
        });
        until("the screen is gone", last::isDestroyed);
        screen = null;
    }

    /**
     * On an emulator with a PIN of its own these are refused, and every wait after would only time
     * out, saying nothing of why (review of #331).
     */
    static void setPin() throws Exception {
        if (isSecure()) clearPin();
        String said = shell("locksettings set-pin " + PIN);
        until("a PIN is set; `locksettings` said: " + said, Phone::isSecure);
    }

    static void clearPin() throws Exception {
        String said = shell("locksettings clear --old " + PIN);
        until("the phone has no screen lock; `locksettings` said: " + said, () -> !isSecure());
    }

    private static boolean isSecure() {
        return service(KeyguardManager.class).isDeviceSecure();
    }

    static void asleep() throws Exception {
        press("KEYCODE_SLEEP");
        until("the screen is dark", () -> !service(PowerManager.class).isInteractive());
    }

    /**
     * Awake, and past the phone's own lock. A busy phone can put that up seconds after its screen
     * went dark, over whatever was opened since, so a dark one is waited for until it has.
     */
    static void awake() throws Exception {
        if (!service(PowerManager.class).isInteractive() && isSecure()) {
            until("the phone locks", Phone::locked);
        }
        press("KEYCODE_WAKEUP");
        SystemClock.sleep(500);
        WENT.append(" awake,locked=").append(locked());
        typePinUntil("the phone is unlocked", () -> !locked(), Phone::askForThePhonesPin);
        until("nothing is over the screen", () -> !focus().contains("NotificationShade"));
    }

    /**
     * Asked once, as its screen came on, a busy phone did not: the PIN went to the lock screen, where
     * Enter opened the power menu, and the next one there the emergency dialer, which was then typed
     * into until the end (KV-334). So those two are left when they are in front, by the names that
     * Android 11 and 17 have for them, and it is asked each time. Nothing else is: with none in front
     * yet, a Back could reach the app, which would leave, or what asks for the PIN, which would go
     * (review of #335).
     */
    private static String askForThePhonesPin() throws Exception {
        String focus = focus();
        boolean inTheWay = focus.contains("ActionsDialog") || focus.contains("GlobalActions") || focus.contains("EmergencyDialer");
        if (inTheWay) press("KEYCODE_BACK");
        return shell("wm dismiss-keyguard");
    }

    private static boolean locked() {
        return service(KeyguardManager.class).isKeyguardLocked();
    }

    private static <T> T service(Class<T> of) {
        return TEST.getTargetContext().getSystemService(of);
    }

    /** Again when it has to be: what asks for it is drawn a moment before it hears a key. */
    private static void typePinUntil(String what, Callable<Boolean> so, Callable<String> first) throws Exception {
        for (int i = 0; i < 4 && !so.call(); i++) {
            first.call();
            SystemClock.sleep(1000);
            if (so.call()) break;
            shell("input text " + PIN);
            press("KEYCODE_ENTER");
            for (int waited = 0; waited < 50 && !so.call(); waited++) SystemClock.sleep(100);
        }
        until(what, so);
    }

    /**
     * Whether Android's prompt is what a key would go to. Android says it is in front a moment
     * before the app stops being given the keys, and a Back in between would leave the app.
     */
    static boolean isAsking() throws Exception {
        String focus = focus();
        boolean front = focus.contains("BiometricPrompt") || focus.contains("ConfirmDevice") || focus.contains("ConfirmLock");
        return front && (screen == null || !onScreen(() -> screen.hasWindowFocus()));
    }

    static String focus() throws Exception {
        StringBuilder found = new StringBuilder();
        for (String line : shell("dumpsys window").split("\n")) {
            if (line.contains("mCurrentFocus")) found.append(line.trim()).append(' ');
        }
        return found.toString();
    }

    /** Says no to the prompt. The first Back may only put the keyboard away. */
    static void refuse() throws Exception {
        until("the phone asks", Phone::isAsking);
        for (int i = 0; i < 4 && isAsking(); i++) {
            press("KEYCODE_BACK");
            for (int waited = 0; waited < 30 && isAsking(); waited++) SystemClock.sleep(100);
        }
        assertFalse("still asking", isAsking());
    }

    static void unlock() throws Exception {
        until("the phone asks for the PIN", Phone::isAsking);
        typePinUntil("the app is open", () -> app().lock.isOpen(), () -> "");
        // The prompt goes a moment before the app is given the keys, and a Back in between is lost.
        until("the app is given the keys", () -> screen != null && onScreen(() -> screen.hasWindowFocus()));
    }

    /** What {@code look} sees, on the thread the screen is drawn on. */
    static <T> T onScreen(Callable<T> look) throws Exception {
        AtomicReference<T> seen = new AtomicReference<>();
        AtomicReference<Exception> failed = new AtomicReference<>();
        TEST.runOnMainSync(() -> {
            try {
                seen.set(look.call());
            } catch (Exception e) {
                failed.set(e);
            }
        });
        if (failed.get() != null) throw failed.get();
        return seen.get();
    }

    static boolean isCovered() throws Exception {
        return onScreen(() -> screen.findViewById(R.id.unlock).isShown());
    }

    static boolean isPageShown() throws Exception {
        return onScreen(() -> screen.getBridge().getWebView().getVisibility() == View.VISIBLE);
    }

    /** What {@code script} comes to in the page, as JSON. */
    static String inPage(String script) throws Exception {
        CountDownLatch answered = new CountDownLatch(1);
        AtomicReference<String> answer = new AtomicReference<>("");
        onScreen(() -> {
            screen.getBridge().getWebView().evaluateJavascript(script, (said) -> {
                answer.set(said);
                answered.countDown();
            });
            return null;
        });
        if (!answered.await(20, TimeUnit.SECONDS)) throw new AssertionError("the page did not answer: " + script);
        return answer.get();
    }

    static String went() throws Exception {
        return focus() + "; at " + SystemClock.elapsedRealtime() + WENT;
    }

    static void until(String what, Callable<Boolean> so) throws Exception {
        long end = SystemClock.elapsedRealtime() + 30_000;
        while (!so.call()) {
            if (SystemClock.elapsedRealtime() > end) throw new AssertionError("never came: " + what + "; " + went());
            SystemClock.sleep(100);
        }
    }

    private static final class Watch implements Application.ActivityLifecycleCallbacks {

        private static void went(String what, Activity through) {
            WENT.append(' ').append(what).append(through == screen ? "@" : "(another)@").append(SystemClock.elapsedRealtime());
        }

        @Override
        public void onActivityCreated(Activity made, Bundle state) {
            if (made instanceof MainActivity ours) screen = ours;
            went("made", made);
        }

        @Override
        public void onActivityResumed(Activity shown) {
            if (shown == screen) inFront = true;
            went("resumed", shown);
        }

        @Override
        public void onActivityPaused(Activity shown) {
            if (shown == screen) inFront = false;
            went("paused", shown);
        }

        @Override
        public void onActivityStarted(Activity shown) {
            if (shown == screen) putAway = false;
            went("started", shown);
        }

        @Override
        public void onActivityStopped(Activity shown) {
            if (shown == screen) putAway = true;
            went("stopped", shown);
        }

        @Override
        public void onActivitySaveInstanceState(Activity a, Bundle state) {}

        @Override
        public void onActivityDestroyed(Activity a) {}
    }

    private Phone() {}
}
