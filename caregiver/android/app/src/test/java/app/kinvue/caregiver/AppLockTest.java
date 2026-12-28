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
        lock.whenOpen(() -> ran.add("a"));
        lock.whenOpen(() -> ran.add("b"));
        assertEquals(List.of(), ran);
        lock.opened();
        assertEquals(List.of("a", "b"), ran);
        lock.whenOpen(() -> ran.add("c"));
        assertEquals(List.of("a", "b", "c"), ran);
        // Each once, however often it is opened.
        lock.opened();
        assertEquals(List.of("a", "b", "c"), ran);
    }

    @Test
    public void locksAgainOnlyAfterLongerAway() {
        lock.opened();
        lock.left(1_000);
        assertTrue(lock.returned(1_000 + GRACE));
        // Counted from this leaving, not the last one.
        lock.left(500_000);
        assertTrue(lock.returned(500_001));
        lock.left(600_000);
        assertFalse(lock.returned(600_001 + GRACE));
        assertFalse(lock.isOpen());
        lock.whenOpen(() -> ran.add("a"));
        assertEquals(List.of(), ran);
    }

    @Test
    public void locksAtOnceWhenTheScreenGoesDarkHoweverSoonItIsBack() {
        lock.opened();
        lock.left(1_000);
        lock.lock();
        assertFalse(lock.returned(1_001));
        lock.whenOpen(() -> ran.add("a"));
        assertEquals(List.of(), ran);
        lock.opened();
        assertEquals(List.of("a"), ran);
    }

    @Test
    public void isNotLockedByTheUnlocksOwnScreen() {
        // The PIN is asked for by a screen over this one, however long it takes.
        lock.left(0);
        lock.opened();
        assertTrue(lock.returned(10 * GRACE));
    }

    @Test
    public void staysLockedHoweverSoonItIsComeBackTo() {
        lock.left(0);
        assertFalse(lock.returned(1));
    }
}
