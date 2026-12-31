package app.kinvue.caregiver;

import androidx.test.platform.app.InstrumentationRegistry;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import org.json.JSONObject;
import org.junit.Test;

/**
 * Leaves a phone that follows someone, for the releases that `updates.sh` installs over this build
 * to find (KV-367). They are shrunk and take no tests, so what they find is read off the screen.
 * `emulator.sh` leaves this out of the rest.
 */
public class UpdateTest {

    /** Rosa and one check-in, made by the app's own code; `caregiver/tests/updates.test.tsx` reads it. */
    private static final String PHONE = "phone.json";

    @Test
    public void leaves() throws Exception {
        // Not `readAllBytes`, which a stream has only from Android 13.
        StringBuilder text = new StringBuilder();
        InputStream asset = InstrumentationRegistry.getInstrumentation().getContext().getAssets().open(PHONE);
        try (Reader in = new InputStreamReader(asset, StandardCharsets.UTF_8)) {
            char[] some = new char[8192];
            for (int n; (n = in.read(some)) != -1; ) text.append(some, 0, n);
        }
        JSONObject phone = new JSONObject(text.toString());
        leave(phone.getJSONObject("secrets"), Phone.app().places().secrets);
        leave(phone.getJSONObject("files"), Phone.app().places().files);
    }

    private static void leave(JSONObject all, Kept place) throws Exception {
        for (Iterator<String> names = all.keys(); names.hasNext(); ) {
            String name = names.next();
            place.write(name, all.getString(name));
        }
    }
}
