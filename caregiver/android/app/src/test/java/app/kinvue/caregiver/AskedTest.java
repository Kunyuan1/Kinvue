package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class AskedTest {

    private int left = 0;
    private final Asked asked = new Asked(() -> left++);

    @Test
    public void staysWhenThePageWentBackAndTheWaitIsThenNothing() {
        asked.answered("false");
        asked.waitedLongEnough();
        assertEquals(0, left);
    }

    @Test
    public void leavesOnceWhenThePageHadNowhereToGo() {
        asked.answered("true");
        asked.waitedLongEnough();
        assertEquals(1, left);
    }

    @Test
    public void leavesWhenThePageIsNotOneThatAnswers() {
        asked.answered("null");
        assertEquals(1, left);
    }

    @Test
    public void leavesWhenThePageTakesTooLongAndDoesNotHearItAfter() {
        asked.waitedLongEnough();
        assertEquals(1, left);
        asked.answered("true");
        assertEquals(1, left);
    }
}
