package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.SecretKey;
import org.junit.Test;

/** What the app keeps, with the phone's own folders, disk and Keystore (KV-329). */
public class KeepingTest {

    /** Neither where the app keeps things nor under its key: these run in the app itself. */
    private static final String KEY = "kinvue.secrets.trying";
    private final File apart = new File(Phone.app().getNoBackupFilesDir(), "trying");

    private Places places() {
        return new Places(apart, new PhoneKey(KEY), new PhoneDisk());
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
    public void sealsASecretUnderAKeyItMakesOnceAndThatCannotBeReadOut() throws Exception {
        // As a phone the app is new to, or the key would be one an earlier test had made.
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        store.deleteEntry(KEY);
        assertThrows(GeneralSecurityException.class, () -> new PhoneKey(KEY).key(false));
        places().secrets.write("pairing", "a secret");
        byte[] onDisk = Files.readAllBytes(new File(apart, "secrets/pairing").toPath());
        assertFalse(new String(onDisk, StandardCharsets.ISO_8859_1).contains("secret"));
        // Under the one key, or each secret kept would lose the last.
        places().secrets.write("shares", "another");
        assertEquals("a secret", places().secrets.read("pairing"));
        SecretKey key = new PhoneKey(KEY).key(false);
        assertNull(key.getEncoded());
        assertNull(key.getFormat());
        places().secrets.remove("pairing");
        places().secrets.remove("shares");
    }

    @Test
    public void keepsWhatTheAppKeepsWhereNothingIsBackedUp() throws Exception {
        assertTrue(apart.getPath(), apart.getPath().contains("/no_backup/"));
    }
}
