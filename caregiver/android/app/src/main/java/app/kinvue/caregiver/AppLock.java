package app.kinvue.caregiver;

import java.util.ArrayList;
import java.util.List;

/**
 * Whether the app is open to whoever holds the phone (T5, KV-327). Locked from the start of
 * the process until the phone's own unlock, and again on coming back after {@code graceMs}
 * away: a pairing's code is read out over a call on this same phone, so leaving for a moment
 * is ordinary. That is for going to another app: when the screen goes dark, or this is closed,
 * it locks at once ({@link #lock}, review of #328).
 *
 * <p>It is kept here and not by the page, which cannot answer for itself. The page is not told
 * it is locked: what it asks to read waits.
 */
final class AppLock {

    private static final long HERE = -1;

    private final long graceMs;
    private final List<Runnable> waiting = new ArrayList<>();
    private boolean open = false;
    private long leftAt = HERE;

    AppLock(long graceMs) {
        this.graceMs = graceMs;
    }

    /** The app went out of sight at {@code now}, by a clock that runs while the phone sleeps. */
    synchronized void left(long now) {
        if (leftAt == HERE) leftAt = now;
    }

    /** The app is in sight again at {@code now}: whether it is open still. */
    synchronized boolean returned(long now) {
        if (open && leftAt != HERE && now - leftAt > graceMs) open = false;
        leftAt = HERE;
        return open;
    }

    /** The phone's own unlock was given: what waited runs, in the order it was asked. */
    void opened() {
        List<Runnable> now;
        synchronized (this) {
            open = true;
            // The unlock can be a screen of the system's, over this one. That was not leaving.
            leftAt = HERE;
            now = new ArrayList<>(waiting);
            waiting.clear();
        }
        for (Runnable each : now) each.run();
    }

    synchronized void lock() {
        open = false;
    }

    synchronized boolean isOpen() {
        return open;
    }

    /** Runs {@code then} at once when open, and otherwise once it is. */
    void whenOpen(Runnable then) {
        synchronized (this) {
            if (!open) {
                waiting.add(then);
                return;
            }
        }
        then.run();
    }
}
