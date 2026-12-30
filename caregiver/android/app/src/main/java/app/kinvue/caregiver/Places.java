package app.kinvue.caregiver;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The places the app keeps things, and the one line everything asked of them waits in. There
 * is one of these, the app's ({@link CaregiverApp}), and never a screen's (review of #328).
 * Android draws a second screen while the first is still finishing its writes, on a change of text
 * size for one, and two of these at once would write over each other's half-written file, or make
 * a key each and lose what the first had sealed.
 */
final class Places {

    final Kept secrets;
    final Kept files;
    /** The phone's own half's, which the page has no name for: nothing of anyone's (KV-43). */
    final Kept own;
    /** Never shut down: a check-in being kept is finished, whoever asked for it. */
    final ExecutorService disk = Executors.newSingleThreadExecutor();

    Places(File apart, Sealed.Keys key, Kept.Disk flushed) {
        secrets = new Kept(new File(apart, "secrets"), new Sealed(key), flushed);
        // Sealed already, by the page, under a key kept in `secrets` (`caregiver/check-ins.ts`).
        files = new Kept(new File(apart, "files"), null, flushed);
        own = new Kept(new File(apart, "own"), null, flushed);
    }
}
