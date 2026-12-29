package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/**
 * What is kept outlives the app (KV-329). Two runs, and so two processes: Android ends an app
 * before it runs its tests. `emulator.sh` asks for one and then the other, and leaves this out of
 * the rest.
 */
public class RestartTest {

    @Test
    public void leaves() throws Exception {
        Phone.app().places().secrets.write("restart", "sealed before it");
        Phone.app().places().files.write("restart", "and beside it");
    }

    @Test
    public void finds() throws Exception {
        assertEquals("and beside it", Phone.app().places().files.read("restart"));
        assertEquals("sealed before it", Phone.app().places().secrets.read("restart"));
    }
}
