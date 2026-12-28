package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;

import android.os.Process;
import org.junit.Test;

/**
 * What is kept outlives the app (KV-329). Two runs, the app ended between them: `emulator.sh` asks
 * for one and then the other, and leaves this out of the rest.
 */
public class RestartTest {

    @Test
    public void leaves() throws Exception {
        Phone.app().places().secrets.write("restart", "sealed before it");
        Phone.app().places().files.write("restart", String.valueOf(Process.myPid()));
    }

    @Test
    public void finds() throws Exception {
        assertNotEquals(String.valueOf(Process.myPid()), Phone.app().places().files.read("restart"));
        assertEquals("sealed before it", Phone.app().places().secrets.read("restart"));
    }
}
