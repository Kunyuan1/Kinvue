package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertTrue;

import android.os.SystemClock;
import android.widget.TextView;
import org.junit.After;
import org.junit.AfterClass;
import org.junit.Before;
import org.junit.BeforeClass;
import org.junit.Test;

/** The screen's part of the app lock (KV-329): `AppLockTest` and `QuestionTest` have the rest. */
public class LockTest {

    private final AppLock lock = Phone.app().lock;

    @BeforeClass
    public static void setAPin() throws Exception {
        Phone.setPin();
        // Locked and unlocked with it once, so what a phone does as one is first set is over.
        Phone.asleep();
        Phone.awake();
    }

    @AfterClass
    public static void takeItOff() throws Exception {
        Phone.clearPin();
    }

    @Before
    public void openIt() throws Exception {
        Phone.awake();
        Phone.openTheApp();
    }

    @After
    public void closeIt() throws Exception {
        Phone.awake();
        if (Phone.isAsking()) Phone.refuse();
        Phone.closeTheApp();
    }

    @Test
    public void opensOnThePhonesUnlockAndShowsNothingBefore() throws Exception {
        Phone.until("the phone asks", Phone::isAsking);
        assertFalse(lock.isOpen());
        assertTrue(Phone.isCovered());
        assertFalse(Phone.isPageShown());
        Phone.unlock();
        assertFalse(Phone.isCovered());
        assertTrue(Phone.isPageShown());
    }

    @Test
    public void staysOpenForAMomentInAnotherApp() throws Exception {
        Phone.unlock();
        Phone.press("KEYCODE_HOME");
        Phone.until("the app is behind", () -> !Phone.inFront);
        Phone.openTheApp();
        assertTrue(lock.isOpen());
        assertFalse(Phone.isCovered());
    }

    @Test
    public void locksAndLeavesOnBack() throws Exception {
        Phone.unlock();
        MainActivity was = Phone.screen;
        Phone.press("KEYCODE_BACK");
        Phone.until("the app is behind", () -> !Phone.inFront);
        assertFalse(lock.isOpen());
        assertFalse(was.isFinishing());
        Phone.openTheApp();
        Phone.until("the phone asks again", Phone::isAsking);
        assertTrue(Phone.isCovered());
    }

    @Test
    public void locksAsTheScreenGoesDark() throws Exception {
        Phone.unlock();
        Phone.asleep();
        Phone.until("it is locked", () -> !lock.isOpen());
    }

    @Test
    public void locksAsTheScreenGoesDarkOnAnotherApp() throws Exception {
        Phone.unlock();
        Phone.press("KEYCODE_HOME");
        Phone.until("the app is behind", () -> !Phone.inFront);
        assertTrue(lock.isOpen());
        Phone.asleep();
        Phone.until("it is locked", () -> !lock.isOpen());
    }

    @Test
    public void isLockedWhenOpenedFromTheStartThoughItWentOnRunning() throws Exception {
        Phone.unlock();
        Phone.closeTheApp();
        Phone.openTheApp();
        assertFalse(lock.isOpen());
        assertTrue(Phone.isCovered());
        Phone.unlock();
    }

    @Test
    public void takesNoForAnAnswerUntilPressedOrLeft() throws Exception {
        Phone.refuse();
        SystemClock.sleep(3000);
        assertFalse(Phone.isAsking());
        assertFalse(lock.isOpen());
        assertTrue(Phone.isCovered());
        Phone.onScreen(() -> Phone.screen.findViewById(R.id.unlock).performClick());
        Phone.refuse();

        Phone.press("KEYCODE_HOME");
        Phone.until("the app is put away", () -> Phone.putAway);
        Phone.openTheApp();
        Phone.until("the phone asks on coming back", Phone::isAsking);
    }

    @Test
    public void takesItsQuestionWithItWhenItSendsItselfAway() throws Exception {
        Phone.until("the phone asks", Phone::isAsking);
        // The prompt has the keys, so this is Back as the app hears it when the two cross (KV-334).
        Phone.onScreen(() -> {
            Phone.screen.getOnBackPressedDispatcher().onBackPressed();
            return null;
        });
        Phone.until("the app is put away", () -> Phone.putAway);
        Phone.until("nothing is asked over what is in front", () -> !Phone.isAsking());
        assertFalse(lock.isOpen());
        Phone.openTheApp();
        Phone.unlock();
        assertFalse(Phone.isCovered());
    }

    @Test
    public void uncoversAScreenDrawnAnewWhoeverWasAsked() throws Exception {
        Phone.refuse();
        MainActivity was = drawnAnew();
        assertNotSame(was, Phone.screen);
        assertTrue(Phone.isCovered());
        Phone.onScreen(() -> {
            lock.opened();
            return null;
        });
        assertFalse(Phone.isCovered());
        assertTrue(Phone.isPageShown());
        // And one drawn while it is open is not a new start.
        drawnAnew();
        assertTrue(lock.isOpen());
        assertFalse(Phone.isCovered());
    }

    /** As a change of text size does. */
    private static MainActivity drawnAnew() throws Exception {
        MainActivity was = Phone.screen;
        Phone.onScreen(() -> {
            was.recreate();
            return null;
        });
        Phone.until("another screen is drawn", () -> Phone.screen != was && Phone.inFront);
        return was;
    }

    @Test
    public void doesNotOpenOnAPhoneWithNoScreenLockAndSaysSo() throws Exception {
        Phone.unlock();
        Phone.closeTheApp();
        takeItOff();
        try {
            Phone.openTheApp();
            String none = Phone.app().getString(R.string.locked_no_screen_lock);
            Phone.until("it says there is none", () -> none.contentEquals(
                Phone.onScreen(() -> ((TextView) Phone.screen.findViewById(R.id.locked_why)).getText())
            ));
            assertFalse(lock.isOpen());
            assertFalse(Phone.isAsking());
        } finally {
            Phone.press("KEYCODE_HOME");
            setAPin();
        }
        // Back from setting one.
        Phone.openTheApp();
        Phone.unlock();
        assertEquals(true, lock.isOpen());
    }
}
