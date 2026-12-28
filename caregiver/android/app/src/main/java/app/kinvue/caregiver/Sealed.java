package app.kinvue.caregiver;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * AES-256-GCM under a key that never leaves the phone's Keystore (KV-327): a version, the
 * nonce the Keystore drew, and the sealed text. The name is sealed in with it, so what was kept
 * under one is not opened as another.
 */
final class Sealed implements Kept.Seal {

    interface Keys {
        /** The key; made when there is none and {@code make} says so, else throws. */
        SecretKey key(boolean make) throws GeneralSecurityException, IOException;
    }

    private static final byte VERSION = 1;
    private static final int NONCE = 12;
    private static final int TAG = 16;

    private final Keys keys;

    Sealed(Keys keys) {
        this.keys = keys;
    }

    @Override
    public byte[] seal(String name, byte[] text) throws GeneralSecurityException, IOException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        // No nonce is passed: the Keystore refuses one, and draws its own.
        cipher.init(Cipher.ENCRYPT_MODE, keys.key(true));
        byte[] nonce = cipher.getIV();
        if (nonce == null || nonce.length != NONCE) throw new GeneralSecurityException("an unexpected nonce");
        cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
        byte[] sealed = cipher.doFinal(text);
        return ByteBuffer.allocate(1 + NONCE + sealed.length).put(VERSION).put(nonce).put(sealed).array();
    }

    @Override
    public byte[] open(String name, byte[] kept) throws GeneralSecurityException, IOException {
        if (kept.length < 1 + NONCE + TAG || kept[0] != VERSION) throw new IOException("not sealed by this app");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, keys.key(false), new GCMParameterSpec(TAG * 8, kept, 1, NONCE));
        cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
        return cipher.doFinal(kept, 1 + NONCE, kept.length - 1 - NONCE);
    }
}
