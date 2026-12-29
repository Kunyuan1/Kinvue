package app.kinvue.caregiver;

/**
 * When a screen puts up the phone's own unlock by itself (KV-327): once each time it is come
 * to while locked. Refused, it waits to be pressed, or it would come straight back over whoever
 * had said no.
 */
final class Question {

    private boolean asked = false;
    private boolean up = false;
    private boolean sentAway = false;

    /** Whether to put it up without being pressed: never while it is up still, from before. */
    boolean isDue() {
        return !asked && !up;
    }

    /** It is being put up, or what stands in its way said: false when it is up already. */
    boolean ask() {
        asked = true;
        return !up;
    }

    void putUp() {
        up = true;
    }

    /** It is gone, answered or not. {@code byThePhone}: nobody said no to it. */
    void takenDown(boolean byThePhone) {
        up = false;
        sentAway = false;
        if (byThePhone) asked = false;
    }

    /** The app itself is putting its screen behind the others, as Back asks. */
    void sentAway() {
        sentAway = true;
    }

    /**
     * The screen was left, or it locked. Coming back asks again, or a caregiver sent away to set a
     * screen lock would come back to being told there is none (review of #328). Not while the
     * question is up: it can be a screen of the phone's own over this one, and that is not leaving.
     * If the screen is truly left, the phone takes the question down and says so, but one put up
     * just as it is left can stay, over whatever is in front then (KV-334).
     *
     * @return whether it is to be taken down, being such a one: it is up, and the app was sent away
     *     by itself, so it is no screen of the phone's own that this was left for. One left there
     *     by another way out is not known from that, and {@link AppLock#opened} allows for it.
     */
    boolean left() {
        boolean astray = up && sentAway;
        sentAway = false;
        if (!up) asked = false;
        return astray;
    }
}
