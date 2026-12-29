package app.kinvue.caregiver;

/**
 * One press of Back, put to the page (KV-329): whichever comes first, its answer or the end of the
 * wait, is the one that counts. A page at work on a full mailbox answers nothing until it is done,
 * and whoever pressed Back to hand the phone over is not to leave it open (review of #331).
 */
final class Asked {

    private final Runnable leave;
    private boolean settled = false;

    Asked(Runnable leave) {
        this.leave = leave;
    }

    /** What the page said: {@code false} when it had somewhere to go back to, and went. */
    void answered(String untaken) {
        settle(!"false".equals(untaken));
    }

    void waitedLongEnough() {
        settle(true);
    }

    private void settle(boolean leaves) {
        if (settled) return;
        settled = true;
        if (leaves) leave.run();
    }
}
