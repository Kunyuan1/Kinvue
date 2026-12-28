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
        Files.createDirectories(folder);
        Path next = next(name);
        try (FileOutputStream out = new FileOutputStream(next.toFile())) {
            out.write(bytes);
            out.getFD().sync();
        }
        Files.move(next, to, StandardCopyOption.ATOMIC_MOVE);
        sync(folder);
    }

    /** Removes {@code name}, and what a write of it that was cut short left. */
    synchronized void remove(String name) throws IOException {
        boolean gone = Files.deleteIfExists(at(name));
        gone |= Files.deleteIfExists(next(name));
        if (gone) sync(folder);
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
