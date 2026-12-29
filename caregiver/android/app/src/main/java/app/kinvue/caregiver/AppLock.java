package app.kinvue.caregiver;

import java.util.ArrayList;
import java.util.List;

/**
 * Whether the app is open to whoever holds the phone (T5, KV-327). Locked from the start of
 * the process until the phone's own unlock, and again on coming back after {@code graceMs}
 * away: a pairing's code is read out over a call on this same phone, so leaving for a moment
 * is ordinary. That is for going to another app: when the screen goes dark, or Back leaves this,
 * it locks at once ({@link #lock}, review of #328).
 *
 * <p>It is kept here and not by the page, which cannot answer for itself. The page is not told
 * it is locked: what it asks to read waits.
 *
 * <p>There is one, and it outlives every screen. So each thing given to it to run comes with the
 * screen's own object, and {@link #forget} lets go of all that object gave.
 */
final class AppLock {

    private record Given(Object by, Runnable then) {}

    private static final long HERE = -1;

    private final long graceMs;
    private final List<Given> waiting = new ArrayList<>();
    private final List<Given> watching = new ArrayList<>();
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
    boolean returned(long now) {
        boolean tooLong;
        synchronized (this) {
            tooLong = leftAt != HERE && now - leftAt > graceMs;
            leftAt = HERE;
        }
        if (tooLong) lock();
        return isOpen();
    }

    /**
     * The phone's own unlock was given: whoever watches is told, when it had been locked, and what
     * waited runs, in the order it was asked. It is not coming back, and does not end the time away
     * or start it afresh: it can be given with the app behind another (KV-334). Where the phone
     * asks on a screen of its own, over this one, whoever takes longer than {@code graceMs} there
     * is asked again.
     */
    void opened() {
        List<Given> now = new ArrayList<>();
        synchronized (this) {
            if (!open) now.addAll(watching);
            open = true;
            now.addAll(waiting);
            waiting.clear();
        }
        for (Given each : now) each.then().run();
    }

    /** Locks it. Whoever watches is told, when it had been open. */
    void lock() {
        List<Given> now;
        synchronized (this) {
            if (!open) return;
            open = false;
            now = new ArrayList<>(watching);
        }
        for (Given each : now) each.then().run();
    }

    synchronized boolean isOpen() {
        return open;
    }

    /** Runs {@code then} at once when open, and otherwise once it is. */
    void whenOpen(Object by, Runnable then) {
        synchronized (this) {
            if (!open) {
                waiting.add(new Given(by, then));
                return;
            }
        }
        then.run();
    }

    /**
     * Runs {@code then} each time it locks or opens. Every screen there is hears both: one drawn
     * anew while the last one's unlock was up would otherwise stay covered (review of #328).
     */
    synchronized void watch(Object by, Runnable then) {
        watching.add(new Given(by, then));
    }

    /** Drops everything {@code by} gave: it is gone, and so is whoever would have been answered. */
    synchronized void forget(Object by) {
        waiting.removeIf((given) -> given.by() == by);
        watching.removeIf((given) -> given.by() == by);
    }
}
