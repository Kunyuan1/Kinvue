package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class PlacesTest {

    @Rule
    public final TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void areTheSameOnesForEveryScreenAndTakeTurns() throws Exception {
        Places first = Places.under(new File(temporary.getRoot(), "a"), (make) -> null);
        Places second = Places.under(new File(temporary.getRoot(), "a"), (make) -> null);
        assertTrue(first == second);
        List<Integer> ran = new ArrayList<>();
        first.disk.submit(() -> {
            Thread.sleep(50);
            return ran.add(1);
        });
        second.disk.submit(() -> ran.add(2)).get();
        assertEquals(List.of(1, 2), ran);
    }
}
