package app.kinvue.caregiver;

import android.app.KeyguardManager;
import android.hardware.biometrics.BiometricManager.Authenticators;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

/** The app's one screen: the page, and over it the lock (KV-327, T5). */
public class MainActivity extends BridgeActivity {

    /** The app's, not this screen's: turning the phone or coming back can draw another screen. */
    private AppLock lock;
    private final Question question = new Question();
    /** Takes down the unlock last put up. */
    private CancellationSignal prompt = new CancellationSignal();
    private View cover;
    /** Between onStart and onStop. The lifecycle's own word for it comes only after onStart. */
    private boolean inSight = false;

    /** False when the page had somewhere of its own to go back to, and went (`screens/back.ts`). */
    private static final String BACK = "window.dispatchEvent(new Event('kinvue:back', { cancelable: true }))";
    /** Longer than a page with nothing else to do takes, and too short to hand a phone over in. */
    private static final long BACK_WAIT_MS = 500;

    @Override
    protected void onCreate(Bundle state) {
        registerPlugin(PhonePlugin.class);
        registerPlugin(NoWebViewPlugin.class);
        super.onCreate(state);
        lock = CaregiverApp.of(this).lock;
        // No picture of it, on any version: not in the list of recent apps, which is there for
        // anyone to see, and no screenshot or recording, which goes where photos are backed up to
        // and stays when the check-in it shows is deleted (review of #328).
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        cover = getLayoutInflater().inflate(R.layout.locked, null);
        addContentView(
            cover,
            new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        );
        cover.findViewById(R.id.unlock).setOnClickListener((pressed) -> ask());
        // Opened from the start, and not drawn anew by Android, which hands back what it had: the
        // last screen was closed, though the app may have gone on running.
        if (state == null) lock.lock();
        lock.watch(this, this::changed);
        remindAgain();
        // The page's own way back first, from a person's history to the list. A page that is locked
        // is not asked, and one that shows neither, as an old webview's, takes nothing.
        // Left to Android, Back puts the app behind the others and closes nothing, so it would come
        // back open for a minute, to whoever was handed the phone (review of #328).
        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (!lock.isOpen() || bridge == null) {
                        leave();
                        return;
                    }
                    Asked asked = new Asked(MainActivity.this::leave);
                    bridge.getWebView().evaluateJavascript(BACK, asked::answered);
                    cover.postDelayed(asked::waitedLongEnough, BACK_WAIT_MS);
                }
            }
        );
    }

    /**
     * Android drops the alarms of an app it was told to stop, and does not start it again until it
     * is opened. Here and not as the app's process starts, which its own alarm does too, and the
     * one that alarm was for would be forgotten. Whoever opened it has no need of that one.
     */
    private void remindAgain() {
        CaregiverApp app = CaregiverApp.of(this);
        app.places().disk.execute(() -> {
            try {
                app.reminder().arm();
            } catch (Exception e) {
                Log.w("Kinvue", "the daily reminder could not be set again", e);
            }
        });
    }

    /**
     * It locked or opened. Once locked it is asked about afresh, and not only when Android says the
     * screen was left, which it may not: opened again quickly, the app was never put away, and would
     * stay covered with nothing asked (KV-329).
     */
    private void changed() {
        if (!lock.isOpen()) left();
        draw();
    }

    private void leave() {
        lock.lock();
        question.sentAway();
        moveTaskToBack(true);
    }

    /**
     * Opened again as Back sends it away, it asks for the unlock and is then put behind, with the
     * question left over the home screen: whoever answered it there could not see what for.
     */
    private void left() {
        if (!question.left()) return;
        prompt.cancel();
        // Not left to be heard back from Android, which can be after it is come back to.
        question.takenDown(true);
    }

    @Override
    public void onStart() {
        super.onStart();
        inSight = true;
        lock.returned(SystemClock.elapsedRealtime());
        draw();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (!lock.isOpen() && question.isDue()) ask();
    }

    @Override
    public void onStop() {
        super.onStop();
        inSight = false;
        lock.left(SystemClock.elapsedRealtime());
        left();
    }

    @Override
    public void onDestroy() {
        lock.forget(this);
        CaregiverApp.of(this).reminder().lookedAt(this, false);
        super.onDestroy();
    }

    /**
     * The page is taken out of sight, not only covered, so a screen reader does not find it under
     * the lock and it knows it is hidden, and asks the relay for nothing. Pausing it is what tells
     * it: one only taken out of sight took itself to be seen, and went on asking (KV-329). That
     * stops nothing under way. It is not loaded afresh: the key to what is kept is not tied to the
     * unlock, so whoever could read this page's memory could open the files too, and somebody
     * typing would lose it to a dark screen for nothing (review of #328). Unlocked behind another
     * app it stays paused until it is come back to: it is not seen there either (KV-334).
     */
    private void draw() {
        boolean open = lock.isOpen();
        cover.setVisibility(open ? View.GONE : View.VISIBLE);
        if (bridge == null) return;
        WebView page = bridge.getWebView();
        page.setVisibility(open ? View.VISIBLE : View.INVISIBLE);
        CaregiverApp.of(this).reminder().lookedAt(this, open && inSight);
        if (open && inSight) page.onResume();
        else page.onPause();
    }

    private void ask() {
        if (!question.ask()) return;
        if (!getSystemService(KeyguardManager.class).isDeviceSecure()) {
            say(R.string.locked_no_screen_lock);
            return;
        }
        say(R.string.locked_why);
        question.putUp();
        CancellationSignal down = new CancellationSignal();
        prompt = down;
        new BiometricPrompt.Builder(this)
            .setTitle(getString(R.string.locked_title))
            .setSubtitle(getString(R.string.locked_why))
            // Strong alone: a face the camera takes from a photo is a weak one, and a phone with no
            // better is asked for its PIN.
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG | Authenticators.DEVICE_CREDENTIAL)
            .build()
            .authenticate(down, getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    if (down.isCanceled()) return;
                    question.takenDown(false);
                    lock.opened();
                }

                @Override
                public void onAuthenticationError(int code, CharSequence why) {
                    if (down.isCanceled()) return;
                    boolean byThePhone = code == BiometricPrompt.BIOMETRIC_ERROR_CANCELED;
                    question.takenDown(byThePhone);
                    boolean theirs = code == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED;
                    if (!byThePhone && !theirs) say(R.string.locked_unavailable);
                }
            });
    }

    private void say(int words) {
        ((TextView) cover.findViewById(R.id.locked_why)).setText(words);
    }
}
