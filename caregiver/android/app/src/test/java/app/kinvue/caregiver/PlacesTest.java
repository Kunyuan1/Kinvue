package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;

import java.util.ArrayList;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class PlacesTest {

    @Rule
    public final TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void takesWhatIsAskedOfThemInTurn() throws Exception {
        Places places = new Places(temporary.getRoot(), (make) -> null, (folder) -> {});
        List<Integer> ran = new ArrayList<>();
        places.disk.submit(() -> {
            Thread.sleep(50);
            return ran.add(1);
        });
        places.disk.submit(() -> ran.add(2)).get();
        assertEquals(List.of(1, 2), ran);
    }
}
