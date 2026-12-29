package app.kinvue.caregiver;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.os.SystemClock;
import android.webkit.WebView;
import org.junit.After;
import org.junit.AfterClass;
import org.junit.Before;
import org.junit.BeforeClass;
import org.junit.Test;

/** The page in the phone's own webview, under its policy, over the phone's own code (KV-329). */
public class PageTest {

    @BeforeClass
    public static void setAPin() throws Exception {
        LockTest.setAPin();
    }

    @AfterClass
    public static void takeItOff() throws Exception {
        LockTest.takeItOff();
    }

    @Before
    public void openIt() throws Exception {
        Phone.awake();
        Phone.openTheApp();
    }

    @After
    public void closeIt() throws Exception {
        if (Phone.isAsking()) Phone.refuse();
        Phone.closeTheApp();
    }

    /** `minWebViewVersion`. The oldest Android the app runs on comes with an older one. */
    private static boolean isTooOld() {
        return Integer.parseInt(WebView.getCurrentWebViewPackage().versionName.split("\\.")[0]) < 111;
    }

    private static String words() throws Exception {
        return Phone.inPage("document.body.innerText");
    }

    @Test
    public void readsWhatIsKeptOnceUnlockedAndNotBefore() throws Exception {
        if (isTooOld()) {
            Phone.until("it says the webview is too old", () -> Phone.inPage("location.pathname").contains("update-webview"));
            Phone.unlock();
            assertTrue(words(), words().contains("Android System WebView"));
            return;
        }
        Phone.until("the page is drawn", () -> words().contains("Latest check-ins"));
        assertFalse(words(), words().contains("does not follow anyone yet"));
        Phone.unlock();
        Phone.until("the page has read who it follows", () -> words().contains("does not follow anyone yet"));
    }

    /** It asks the relay for nothing while it is (`Followed.tsx`). */
    private static void untilThePageTakesItselfToBe(String seen) throws Exception {
        Phone.until("the page takes itself to be " + seen, () -> ('"' + seen + '"').equals(Phone.inPage("document.visibilityState")));
    }

    @Test
    public void knowsItIsHiddenBehindTheLockItStartsUnder() throws Exception {
        untilThePageTakesItselfToBe("hidden");
        Phone.unlock();
        untilThePageTakesItselfToBe("visible");
    }

    @Test
    public void knowsItIsHiddenWhenItLocksInFront() throws Exception {
        Phone.unlock();
        untilThePageTakesItselfToBe("visible");
        Phone.onScreen(() -> {
            Phone.app().lock.lock();
            return null;
        });
        untilThePageTakesItselfToBe("hidden");
    }

    @Test
    public void staysHiddenWhenUnlockedBehindAnotherAppUntilItIsComeBackTo() throws Exception {
        Phone.unlock();
        untilThePageTakesItselfToBe("visible");
        Phone.press("KEYCODE_HOME");
        Phone.until("the app is put away", () -> Phone.putAway);
        // As a prompt left behind over the home screen would, answered there (KV-334).
        Phone.onScreen(() -> {
            Phone.app().lock.lock();
            Phone.app().lock.opened();
            return null;
        });
        SystemClock.sleep(1000);
        untilThePageTakesItselfToBe("hidden");
        Phone.openTheApp();
        untilThePageTakesItselfToBe("visible");
        isOpenInFront();
    }

    /** What went on is asked of the phone only to say why not, which takes it a moment. */
    private static void isOpenInFront() throws Exception {
        if (!Phone.app().lock.isOpen()) throw new AssertionError("locked; " + Phone.went());
        if (!Phone.inFront) throw new AssertionError("behind; " + Phone.went());
    }

    @Test
    public void leavesOnBackThoughThePageIsBusy() throws Exception {
        Phone.unlock();
        // As a full mailbox being opened would: nothing else is heard until it is done.
        Phone.onScreen(() -> {
            Phone.screen.getBridge().getWebView().evaluateJavascript("{ const end = Date.now() + 12000; while (Date.now() < end); }", null);
            return null;
        });
        long pressed = SystemClock.elapsedRealtime();
        Phone.press("KEYCODE_BACK");
        Phone.until("it is locked", () -> !Phone.app().lock.isOpen());
        long took = SystemClock.elapsedRealtime() - pressed;
        assertTrue("after " + took + "ms", took < 9000);
        // It locks a moment before it leaves, and opened again in between it would be sent behind
        // then, as Back asked (KV-334).
        Phone.until("the app is behind", () -> !Phone.inFront);
        // The page's own answer, when it comes, sends nobody away again.
        Phone.openTheApp();
        Phone.unlock();
        Phone.until("the page is done", () -> Phone.inPage("1").equals("1"));
        SystemClock.sleep(1000);
        isOpenInFront();
    }

    @Test
    public void goesBackInThePageBeforeItLeavesTheApp() throws Exception {
        if (isTooOld()) return;
        Phone.until("the page is drawn", () -> words().contains("Latest check-ins"));
        Phone.unlock();
        Phone.until("the page has read who it follows", () -> words().contains("Follow someone"));
        Phone.inPage("[...document.querySelectorAll('button')].find((b) => b.innerText === 'Follow someone').click()");
        Phone.until("the form is shown", () -> words().contains("Start pairing"));
        Phone.press("KEYCODE_BACK");
        Phone.until("the list is back", () -> words().contains("does not follow anyone yet"));
        isOpenInFront();
        Phone.press("KEYCODE_BACK");
        Phone.until("the app is behind", () -> !Phone.inFront);
        assertFalse(Phone.app().lock.isOpen());
    }
}
