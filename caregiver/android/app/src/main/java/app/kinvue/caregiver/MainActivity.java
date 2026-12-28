package app.kinvue.caregiver;

import android.app.KeyguardManager;
import android.hardware.biometrics.BiometricManager.Authenticators;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.TextView;
import com.getcapacitor.BridgeActivity;

/** The app's one screen: the page, and over it the lock (KV-327, T5). */
public class MainActivity extends BridgeActivity {

    /** The app's, not this screen's: turning the phone or coming back can draw another screen. */
    private AppLock lock;
    private final Question question = new Question();
    private View cover;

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
        lock.whenLocked(this, this::letGo);
    }

    @Override
    public void onStart() {
        super.onStart();
        lock.returned(SystemClock.elapsedRealtime());
        draw();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (!lock.isOpen() && question.isDue()) ask();
    }

    /**
     * Closed, so the next to open it unlocks it. Here and not as it is destroyed: that can come
     * after the app is opened again, and would lock the new screen under whoever unlocked it.
     */
    @Override
    public void onPause() {
        super.onPause();
        if (isFinishing()) lock.lock();
    }

    @Override
    public void onStop() {
        super.onStop();
        lock.left(SystemClock.elapsedRealtime());
        question.left();
    }

    @Override
    public void onDestroy() {
        lock.forget(this);
        super.onDestroy();
    }

    /**
     * Locked: the page is covered, and loaded afresh behind the cover. The one there was held every
     * check-in it had read, and what the new one asks to read waits for the next unlock (review of
     * #328). It was cut off as it would be by Android closing the app, which nothing kept minds.
     */
    private void letGo() {
        draw();
        if (bridge != null && !isFinishing()) bridge.reload();
    }

    /**
     * The page is taken out of sight, not only covered, so a screen reader does not find it under
     * the lock and it knows it is hidden, and asks the relay for nothing.
     */
    private void draw() {
        boolean open = lock.isOpen();
        cover.setVisibility(open ? View.GONE : View.VISIBLE);
        if (bridge != null) bridge.getWebView().setVisibility(open ? View.VISIBLE : View.INVISIBLE);
    }

    private void ask() {
        if (!question.ask()) return;
        if (!getSystemService(KeyguardManager.class).isDeviceSecure()) {
            say(R.string.locked_no_screen_lock);
            return;
        }
        say(R.string.locked_why);
        question.putUp();
        new BiometricPrompt.Builder(this)
            .setTitle(getString(R.string.locked_title))
            .setSubtitle(getString(R.string.locked_why))
            // Strong alone: a face the camera takes from a photo is a weak one, and a phone with no
            // better is asked for its PIN.
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG | Authenticators.DEVICE_CREDENTIAL)
            .build()
            .authenticate(new CancellationSignal(), getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    question.takenDown(false);
                    lock.opened();
                    draw();
                }

                @Override
                public void onAuthenticationError(int code, CharSequence why) {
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
