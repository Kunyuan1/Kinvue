package app.kinvue.caregiver;

import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.biometrics.BiometricManager.Authenticators;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Build;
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

    /** The process's, not the screen's: turning the phone or coming back draws another screen. */
    static final AppLock LOCK = new AppLock(60_000);

    private final Question question = new Question();
    private final BroadcastReceiver dark = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            LOCK.lock();
            draw();
        }
    };
    private View cover;

    @Override
    protected void onCreate(Bundle state) {
        registerPlugin(PhonePlugin.class);
        registerPlugin(NoWebViewPlugin.class);
        super.onCreate(state);
        // The picture of an app in the list of recent ones is there for anyone to see.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) setRecentsScreenshotEnabled(false);
        else getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        cover = getLayoutInflater().inflate(R.layout.locked, null);
        addContentView(
            cover,
            new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        );
        cover.findViewById(R.id.unlock).setOnClickListener((pressed) -> ask());
        // Sent by Android alone. The screen held dark against an ear, in a call, is not this.
        registerReceiver(dark, new IntentFilter(Intent.ACTION_SCREEN_OFF));
    }

    @Override
    public void onStart() {
        super.onStart();
        LOCK.returned(SystemClock.elapsedRealtime());
        draw();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (!LOCK.isOpen() && question.isDue()) ask();
    }

    /**
     * Closed, and soon nothing is left to hear the screen go dark. Here and not as it is destroyed:
     * that can come after the app is opened again, and would lock the new screen under its page.
     */
    @Override
    public void onPause() {
        super.onPause();
        if (isFinishing()) LOCK.lock();
    }

    @Override
    public void onStop() {
        super.onStop();
        LOCK.left(SystemClock.elapsedRealtime());
        question.left();
    }

    @Override
    public void onDestroy() {
        unregisterReceiver(dark);
        super.onDestroy();
    }

    /**
     * The page is taken out of sight, not only covered, so a screen reader does not find it under
     * the lock and it knows it is hidden, and asks the relay for nothing.
     */
    private void draw() {
        boolean open = LOCK.isOpen();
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
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_WEAK | Authenticators.DEVICE_CREDENTIAL)
            .build()
            .authenticate(new CancellationSignal(), getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    question.takenDown(false);
                    LOCK.opened();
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
