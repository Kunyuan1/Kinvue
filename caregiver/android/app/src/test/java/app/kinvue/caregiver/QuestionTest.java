package app.kinvue.caregiver;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class QuestionTest {

    private final Question question = new Question();

    @Test
    public void isPutUpOnceAndAfterANoOnlyWhenPressed() {
        assertTrue(question.isDue());
        assertTrue(question.ask());
        question.putUp();
        assertFalse(question.isDue());
        assertFalse(question.ask());
        question.takenDown(false);
        assertFalse(question.isDue());
        assertTrue(question.ask());
    }

    @Test
    public void isAskedAgainOnComingBackFromSettingAScreenLock() {
        // Told there is none: nothing was put up.
        question.ask();
        assertFalse(question.isDue());
        question.left();
        assertTrue(question.isDue());
    }

    @Test
    public void isAskedAgainWhenThePhoneTookItDown() {
        // Leaving takes it down, and which is heard of first is Android's to choose.
        question.ask();
        question.putUp();
        question.left();
        assertFalse(question.isDue());
        question.takenDown(true);
        assertTrue(question.isDue());

        question.ask();
        question.putUp();
        question.takenDown(true);
        question.left();
        assertTrue(question.isDue());

        // Without the screen being left at all, as beside another app on a divided one.
        question.ask();
        question.putUp();
        question.takenDown(true);
        assertTrue(question.isDue());
    }

    @Test
    public void doesNotComeBackOverANoWhenItWasAScreenOfItsOwn() {
        // The phone's PIN can be a whole screen over this one, which is then left for it.
        question.ask();
        question.putUp();
        question.left();
        question.takenDown(false);
        assertFalse(question.isDue());
        // Leaving after that is leaving.
        question.left();
        assertTrue(question.isDue());
    }

    @Test
    public void isToBeTakenDownOnlyWhenTheAppItselfLeft() {
        question.ask();
        question.putUp();
        // For the phone's own screen for the PIN, or by Home: it is not told which.
        assertFalse(question.left());

        question.sentAway();
        assertTrue(question.left());
        question.takenDown(true);
        assertTrue(question.isDue());
        // Once, and not the next time.
        question.ask();
        question.putUp();
        assertFalse(question.left());

        // Nothing was up to take down, and what is asked for on coming back is not that visit's.
        question.takenDown(false);
        question.sentAway();
        assertFalse(question.left());
        question.ask();
        question.putUp();
        assertFalse(question.left());
        question.sentAway();
        question.takenDown(true);
        question.ask();
        question.putUp();
        assertFalse(question.left());
    }

    @Test
    public void isAskedAgainTheNextTimeItLocks() {
        question.ask();
        question.putUp();
        question.takenDown(false);
        question.left();
        assertTrue(question.isDue());
    }
}
