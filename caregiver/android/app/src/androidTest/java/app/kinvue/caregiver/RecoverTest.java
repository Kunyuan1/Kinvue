package app.kinvue.caregiver;

import static org.junit.Assert.assertFalse;

import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;

/** TEMPORARY (KV-334), not to be merged: the way out of the power menu over the lock screen. */
public class RecoverTest {

    @Test
    public void getsPastThePowerMenu() throws Exception {
        LockTest.setAPin();
        try {
            Phone.asleep();
            KeyguardManager guard = InstrumentationRegistry.getInstrumentation().getTargetContext().getSystemService(KeyguardManager.class);
            Phone.until("it locks", guard::isKeyguardLocked);
            Phone.press("KEYCODE_WAKEUP");
            Phone.until("the lock screen is up", () -> Phone.focus().contains("NotificationShade"));
            InstrumentationRegistry.getInstrumentation().getUiAutomation().performGlobalAction(AccessibilityService.GLOBAL_ACTION_POWER_DIALOG);
            Phone.until("the power menu is up", () -> Phone.focus().contains("GlobalActions"));
            Phone.awake();
            assertFalse(Phone.went(), guard.isKeyguardLocked());
        } finally {
            LockTest.takeItOff();
        }
    }
}
