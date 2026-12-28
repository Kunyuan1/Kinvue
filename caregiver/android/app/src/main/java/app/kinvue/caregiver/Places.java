package app.kinvue.caregiver;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The two places the app keeps things, and the one line everything asked of them waits in: the
 * process's, and never a screen's (review of #328). Android draws a second screen while the
 * first is still finishing its writes, on a change of text size for one, and two of these at once
 * would write over each other's half-written file, or make a key each and lose what the first
 * had sealed.
 */
final class Places {

    private static Places only;

    final Kept secrets;
    final Kept files;
    /** Never shut down: a check-in being kept is finished, whoever asked for it. */
    final ExecutorService disk = Executors.newSingleThreadExecutor();

    private Places(File apart, Sealed.Keys key) {
        secrets = new Kept(new File(apart, "secrets"), new Sealed(key));
        // Sealed already, by the page, under a key kept in `secrets` (`caregiver/check-ins.ts`).
        files = new Kept(new File(apart, "files"), null);
    }

    /** The ones there are, made the first time under {@code apart}. */
    static synchronized Places under(File apart, Sealed.Keys key) {
        if (only == null) only = new Places(apart, key);
        return only;
    }
}
