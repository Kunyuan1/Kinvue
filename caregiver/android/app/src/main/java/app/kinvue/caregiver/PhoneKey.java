package app.kinvue.caregiver;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.KeyStoreException;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/**
 * The one key {@code secrets} are sealed under, held in the phone's Keystore: used there, never
 * handed out, and never in a backup.
 *
 * <p>It is not tied to the phone's unlock. Android destroys a key that is when the screen lock is
 * taken off or, for some, a fingerprint added, and every pairing would go with it. So the lock is
 * the app's ({@link AppLock}), and code running as this app is not held by it.
 */
final class PhoneKey implements Sealed.Keys {

    private static final String KEYSTORE = "AndroidKeyStore";
    private final String alias;

    /** {@code alias}: the key's name in the Keystore, which the whole app shares. */
    PhoneKey(String alias) {
        this.alias = alias;
    }

    @Override
    public synchronized SecretKey key(boolean make) throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        if (store.getKey(alias, null) instanceof SecretKey kept) return kept;
        if (!make) throw new KeyStoreException("the key this was sealed under is gone");
        KeyGenerator maker = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        maker.init(
            new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build()
        );
        return maker.generateKey();
    }
}
