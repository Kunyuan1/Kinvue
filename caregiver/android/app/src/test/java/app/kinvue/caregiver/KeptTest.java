package app.kinvue.caregiver;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import java.io.File;
import java.io.IOException;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class KeptTest {

    @Rule
    public final TemporaryFolder temporary = new TemporaryFolder();

    private final List<String> synced = new ArrayList<>();

    /** With the folder's own flush recorded and not made: Windows opens no folder. */
    private final class Here extends Kept {
        Here(File folder, Seal seal) {
            super(folder, seal);
        }

        @Override
        void sync(Path folder) {
            synced.add(folder.getFileName() + ":" + String.join(",", names(folder.toFile())));
        }
    }

    private static List<String> names(File folder) {
        String[] all = folder.list();
        return all == null ? List.of() : java.util.Arrays.stream(all).sorted().toList();
    }

    private File folder() {
        return new File(temporary.getRoot(), "app/no_backup/files");
    }

    private static SecretKey aKey() throws GeneralSecurityException {
        KeyGenerator maker = KeyGenerator.getInstance("AES");
        maker.init(256);
        return maker.generateKey();
    }

    @Test
    public void keepsReadsReplacesAndRemoves() throws Exception {
        Kept kept = new Here(folder(), null);
        assertNull(kept.read("shares"));
        kept.remove("shares");
        assertEquals(List.of(), synced);
        kept.write("shares", "one — é 🙂");
        assertEquals("one — é 🙂", kept.read("shares"));
        kept.write("shares", "two");
        assertEquals("two", new Here(folder(), null).read("shares"));
        assertNull(kept.read("Shares-2"));
        kept.remove("shares");
        assertNull(kept.read("shares"));
        // The folders first, once for each run. Then in its place, and only then said to be kept;
        // and gone, and only then said to be.
        assertEquals(List.of("no_backup:files", "app:no_backup", "files:shares", "files:shares", "files:"), synced);
        synced.clear();
        new Here(folder(), null).write("shares", "three");
        assertEquals(List.of("no_backup:files", "app:no_backup", "files:shares"), synced);
    }

    @Test
    public void leavesWhatWasKeptWhenAWriteIsCutShort() throws Exception {
        Kept kept = new Here(folder(), null);
        kept.write("shares", "whole");
        // As a kill between the two steps leaves it.
        Files.writeString(new File(folder(), "shares.next").toPath(), "ha");
        assertEquals("whole", kept.read("shares"));
        kept.write("shares", "after");
        assertEquals("after", kept.read("shares"));
        assertEquals(List.of("shares"), names(folder()));
        Files.writeString(new File(folder(), "shares.next").toPath(), "ha");
        kept.remove("shares");
        assertEquals(List.of(), names(folder()));
    }

    @Test
    public void saysAFailureAndKeepsWhatItHad() throws Exception {
        Kept.Seal broken = new Kept.Seal() {
            @Override
            public byte[] seal(String name, byte[] text) throws IOException {
                throw new IOException("no");
            }

            @Override
            public byte[] open(String name, byte[] sealed) {
                return sealed;
            }
        };
        new Here(folder(), null).write("shares", "whole");
        Kept kept = new Here(folder(), broken);
        assertThrows(IOException.class, () -> kept.write("shares", "new"));
        assertEquals("whole", kept.read("shares"));
        // A folder where the text should be cannot be replaced: thrown, never passed over.
        assertEquals(true, new File(folder(), "stuck/in").mkdirs());
        assertThrows(IOException.class, () -> new Here(folder(), null).write("stuck", "x"));
        assertThrows(IOException.class, () -> new Here(folder(), null).read("stuck"));
    }

    @Test
    public void placesTheFolderAgainWhenThatDidNotReachTheDisk() throws Exception {
        List<String> tried = new ArrayList<>();
        Kept kept = new Kept(folder(), null) {
            @Override
            void sync(Path folder) throws IOException {
                tried.add(folder.getFileName().toString());
                if (tried.size() == 2) throw new IOException("no");
            }
        };
        assertThrows(IOException.class, () -> kept.write("shares", "x"));
        assertNull(kept.read("shares"));
        kept.write("shares", "x");
        assertEquals(List.of("no_backup", "app", "no_backup", "app", "files"), tried);
    }

    @Test
    public void refusesANameThatIsAPath() {
        Kept kept = new Here(folder(), null);
        for (String name : List.of("", "..", "a/b", "../x", "a.next", "a\\b", "a\n", "x".repeat(201))) {
            assertThrows(name, IllegalArgumentException.class, () -> kept.read(name));
            assertThrows(name, IllegalArgumentException.class, () -> kept.write(name, "x"));
            assertThrows(name, IllegalArgumentException.class, () -> kept.remove(name));
        }
    }

    @Test
    public void doesNotReadDamageAsText() throws Exception {
        Kept kept = new Here(folder(), null);
        kept.write("shares", "x");
        Files.write(new File(folder(), "shares").toPath(), new byte[] { 'a', (byte) 0xff });
        assertThrows(CharacterCodingException.class, () -> kept.read("shares"));
    }

    @Test
    public void sealsWhatItIsToldToAndOpensItUnderItsOwnNameAlone() throws Exception {
        SecretKey key = aKey();
        Kept kept = new Here(folder(), new Sealed((make) -> key));
        kept.write("shares", "a secret");
        kept.write("pairing", "another");
        byte[] first = Files.readAllBytes(new File(folder(), "shares").toPath());
        assertEquals(-1, new String(first, StandardCharsets.ISO_8859_1).indexOf("secret"));
        assertEquals("a secret", kept.read("shares"));
        kept.write("shares", "a secret");
        byte[] second = Files.readAllBytes(new File(folder(), "shares").toPath());
        assertEquals(false, java.util.Arrays.equals(first, second));

        for (int at : new int[] { 0, 1, 13, first.length - 1 }) {
            byte[] changed = first.clone();
            changed[at] ^= 1;
            Files.write(new File(folder(), "shares").toPath(), changed);
            assertThrows("byte " + at, Exception.class, () -> kept.read("shares"));
            assertArrayEquals(changed, Files.readAllBytes(new File(folder(), "shares").toPath()));
        }
        Files.write(new File(folder(), "shares").toPath(), new byte[] { 1, 2 });
        assertThrows(IOException.class, () -> kept.read("shares"));
        Files.copy(
            new File(folder(), "pairing").toPath(),
            new File(folder(), "shares").toPath(),
            java.nio.file.StandardCopyOption.REPLACE_EXISTING
        );
        assertThrows(GeneralSecurityException.class, () -> kept.read("shares"));
        SecretKey other = aKey();
        assertThrows(GeneralSecurityException.class, () ->
            new Here(folder(), new Sealed((make) -> other)).read("pairing")
        );
    }

    @Test
    public void makesAKeyToSealWithAndNeverToOpenWith() throws Exception {
        SecretKey key = aKey();
        List<Boolean> asked = new ArrayList<>();
        Kept kept = new Here(folder(), new Sealed((make) -> {
            asked.add(make);
            return key;
        }));
        kept.write("shares", "x");
        kept.read("shares");
        assertEquals(List.of(true, false), asked);
    }
}
