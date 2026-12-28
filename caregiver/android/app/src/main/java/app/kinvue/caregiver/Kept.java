package app.kinvue.caregiver;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.GeneralSecurityException;
import java.util.regex.Pattern;

/**
 * Text kept by name in one folder, as {@code caregiver/keeping.ts} asks (KV-327): whole or not
 * at all, and there once {@link #write} returns, since a check-in is acknowledged on the
 * strength of it and the relay then drops its copy.
 *
 * <p>Android's own {@code AtomicFile} is not used: a rename that fails is only logged there, and
 * the write reported as done.
 */
class Kept {

    /** What the text is sealed with on the way down, when it is. */
    interface Seal {
        byte[] seal(String name, byte[] text) throws GeneralSecurityException, IOException;

        byte[] open(String name, byte[] sealed) throws GeneralSecurityException, IOException;
    }

    private static final Pattern NAME = Pattern.compile("[A-Za-z0-9_-]{1,200}");
    /** Being written. No name has a dot, so it is never one. */
    private static final String NEXT = ".next";

    private final Path folder;
    private final Seal seal;
    /** Whether this folder, and the one it is in, are known to be on the disk themselves. */
    private boolean placed = false;

    Kept(File folder, Seal seal) {
        this.folder = folder.toPath();
        this.seal = seal;
    }

    /** What is kept under {@code name}, or null when nothing is. Throws when it cannot tell. */
    synchronized String read(String name) throws IOException, GeneralSecurityException {
        byte[] bytes;
        try {
            bytes = Files.readAllBytes(at(name));
        } catch (NoSuchFileException nothing) {
            return null;
        }
        byte[] text = seal == null ? bytes : seal.open(name, bytes);
        // Strictly: a byte that is no text is damage to say, not a character to put there.
        return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(text)).toString();
    }

    synchronized void write(String name, String text) throws IOException, GeneralSecurityException {
        Path to = at(name);
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (seal != null) bytes = seal.seal(name, bytes);
        place();
        Path next = next(name);
        try (FileOutputStream out = new FileOutputStream(next.toFile())) {
            out.write(bytes);
            out.getFD().sync();
        }
        Files.move(next, to, StandardCopyOption.ATOMIC_MOVE);
        // Thrown when it fails, though the text is in its place: it may not be after a power cut,
        // and a write said to have failed is only made again.
        sync(folder);
    }

    /** Removes {@code name}, and what a write of it that was cut short left. */
    synchronized void remove(String name) throws IOException {
        boolean gone = Files.deleteIfExists(at(name));
        gone |= Files.deleteIfExists(next(name));
        if (gone) sync(folder);
    }

    /**
     * Makes the folder and has its own name reach the disk, and that of the one it is in, which
     * Android makes as it is first asked for: until then what is in them goes with them (review
     * of #328). Once for each run, whoever made them, since one that ended may not have got here.
     */
    private void place() throws IOException {
        if (placed) return;
        Files.createDirectories(folder);
        sync(folder.getParent());
        sync(folder.getParent().getParent());
        placed = true;
    }

    /** Has the folder's own list of names reach the disk: until then a rename may not have. */
    void sync(Path folder) throws IOException {
        try (FileChannel channel = FileChannel.open(folder, StandardOpenOption.READ)) {
            channel.force(true);
        }
    }

    private Path at(String name) {
        if (!NAME.matcher(name).matches()) throw new IllegalArgumentException("not a name to keep under");
        return folder.resolve(name);
    }

    private Path next(String name) {
        return folder.resolve(name + NEXT);
    }
}
