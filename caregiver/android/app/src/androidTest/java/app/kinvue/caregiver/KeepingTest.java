package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import javax.crypto.SecretKey;
import org.junit.Test;

/** What the app keeps, with the phone's own folders, disk and Keystore (KV-329). */
public class KeepingTest {

    private final File apart = new File(Phone.app().getNoBackupFilesDir(), "trying");

    private Places places() {
        return new Places(apart, new PhoneKey(), new PhoneDisk());
    }

    @Test
    public void keepsReadsReplacesAndRemoves() throws Exception {
        for (boolean secret : new boolean[] { true, false }) {
            Kept kept = secret ? places().secrets : places().files;
            kept.write("shares", "one — é 🙂");
            assertEquals("one — é 🙂", kept.read("shares"));
            kept.write("shares", "two");
            Kept again = secret ? places().secrets : places().files;
            assertEquals("two", again.read("shares"));
            again.remove("shares");
            assertNull(kept.read("shares"));
        }
    }

    @Test
    public void sealsASecretUnderAKeyThatCannotBeReadOut() throws Exception {
        places().secrets.write("pairing", "a secret");
        byte[] onDisk = Files.readAllBytes(new File(apart, "secrets/pairing").toPath());
        assertFalse(new String(onDisk, StandardCharsets.ISO_8859_1).contains("secret"));
        SecretKey key = new PhoneKey().key(false);
        assertNull(key.getEncoded());
        assertNull(key.getFormat());
        places().secrets.remove("pairing");
    }

    @Test
    public void keepsWhatTheAppKeepsWhereNothingIsBackedUp() throws Exception {
        assertTrue(apart.getPath(), apart.getPath().contains("/no_backup/"));
    }
}
