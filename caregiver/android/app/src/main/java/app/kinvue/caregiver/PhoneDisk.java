package app.kinvue.caregiver;

import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import java.io.FileDescriptor;
import java.io.IOException;
import java.nio.file.Path;

/**
 * A folder's own list of names, had reach the disk by the system's own calls. Java's file classes
 * are not asked: some of Android's refuse to open a folder at all, and were this one to, nothing
 * would ever be kept (review of #328). Android only, so no test on a computer runs it.
 */
final class PhoneDisk implements Kept.Disk {

    @Override
    public void flush(Path folder) throws IOException {
        try {
            FileDescriptor open = Os.open(folder.toString(), OsConstants.O_RDONLY, 0);
            try {
                Os.fsync(open);
            } finally {
                Os.close(open);
            }
        } catch (ErrnoException e) {
            throw new IOException(e.getMessage(), e);
        }
    }
}
