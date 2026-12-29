package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class AppLockTest {

    private static final long GRACE = 60_000;
    private final AppLock lock = new AppLock(GRACE);
    private final List<String> ran = new ArrayList<>();

    @Test
    public void isLockedFromTheStartAndHoldsWhatIsAsked() {
        assertFalse(lock.returned(0));
        lock.whenOpen(this, () -> ran.add("a"));
        lock.whenOpen(this, () -> ran.add("b"));
        assertEquals(List.of(), ran);
        lock.opened(0);
        assertEquals(List.of("a", "b"), ran);
        lock.whenOpen(this, () -> ran.add("c"));
        assertEquals(List.of("a", "b", "c"), ran);
        // Each once, however often it is opened.
        lock.opened(0);
        assertEquals(List.of("a", "b", "c"), ran);
    }

    @Test
    public void locksAgainOnlyAfterLongerAway() {
        lock.opened(0);
        lock.left(1_000);
        assertTrue(lock.returned(1_000 + GRACE));
        // Counted from this leaving, not the last one.
        lock.left(500_000);
        assertTrue(lock.returned(500_001));
        lock.left(600_000);
        assertFalse(lock.returned(600_001 + GRACE));
        assertFalse(lock.isOpen());
        lock.whenOpen(this, () -> ran.add("a"));
        assertEquals(List.of(), ran);
    }

    @Test
    public void locksAtOnceWhenTheScreenGoesDarkHoweverSoonItIsBack() {
        lock.opened(0);
        lock.left(1_000);
        lock.lock();
        assertFalse(lock.returned(1_001));
        lock.whenOpen(this, () -> ran.add("a"));
        assertEquals(List.of(), ran);
        lock.opened(0);
        assertEquals(List.of("a"), ran);
    }

    @Test
    public void isNotLockedByTheUnlocksOwnScreen() {
        // The PIN is asked for by a screen over this one, however long it takes.
        lock.left(0);
        lock.opened(10 * GRACE);
        assertTrue(lock.returned(10 * GRACE + 1));
    }

    @Test
    public void locksAfterItsMinuteWhenUnlockedBehindAnotherApp() {
        lock.left(0);
        lock.opened(2_000);
        assertFalse(lock.returned(2_001 + GRACE));
        // And come back to in time, the next leaving is counted from itself.
        lock.left(500_000);
        lock.opened(502_000);
        assertTrue(lock.returned(502_000 + GRACE));
        lock.left(900_000);
        assertTrue(lock.returned(900_000 + GRACE));
    }

    @Test
    public void staysLockedHoweverSoonItIsComeBackTo() {
        lock.left(0);
        assertFalse(lock.returned(1));
    }

    @Test
    public void dropsWhatAScreenThatIsGoneAskedAndNobodyElses() {
        Object gone = new Object();
        Object here = new Object();
        lock.whenOpen(gone, () -> ran.add("gone"));
        lock.whenOpen(here, () -> ran.add("here"));
        lock.watch(gone, () -> ran.add("gone told"));
        lock.watch(here, () -> ran.add("here told"));
        lock.forget(gone);
        lock.opened(0);
        lock.lock();
        assertEquals(List.of("here told", "here", "here told"), ran);
    }

    @Test
    public void tellsEveryScreenEachTimeItLocksOrOpensAndNotOtherwise() {
        lock.watch(new Object(), () -> ran.add(lock.isOpen() ? "open" : "locked"));
        lock.watch(new Object(), () -> ran.add("and here"));
        lock.lock();
        lock.left(0);
        lock.returned(1_000_000);
        assertEquals(List.of(), ran);
        lock.opened(0);
        lock.opened(0);
        lock.left(0);
        lock.returned(1);
        assertEquals(List.of("open", "and here"), ran);
        lock.left(0);
        assertFalse(lock.returned(1_000_000));
        lock.lock();
        assertEquals(List.of("open", "and here", "locked", "and here"), ran);
    }
}
