package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.time.Instant;
import java.time.ZonedDateTime;
import org.junit.Test;

public class DailyTimeTest {

    private static String next(String at, String now) {
        return DailyTime.of(at).after(ZonedDateTime.parse(now)).toString();
    }

    @Test
    public void isTodaysUntilItHasComeAndThenTomorrows() {
        assertEquals("2026-12-30T18:00Z[Europe/London]", next("18:00", "2026-12-30T17:59:59Z[Europe/London]"));
        // At the very moment, and late as Android may give it.
        assertEquals("2026-12-31T18:00Z[Europe/London]", next("18:00", "2026-12-30T18:00:00Z[Europe/London]"));
        assertEquals("2026-12-31T18:00Z[Europe/London]", next("18:00", "2026-12-30T18:41:07Z[Europe/London]"));
        assertEquals("2027-01-01T00:00Z[Europe/London]", next("00:00", "2026-12-31T00:00:00Z[Europe/London]"));
    }

    @Test
    public void isTheSameTimeByTheClockWhenTheClocksChange() {
        assertEquals("2026-03-29T18:00+01:00[Europe/London]", next("18:00", "2026-03-28T18:00:00Z[Europe/London]"));
        // 01:30 is skipped: it is not lost, and is 01:30 again the day after.
        assertEquals("2026-03-29T02:30+01:00[Europe/London]", next("01:30", "2026-03-28T12:00:00Z[Europe/London]"));
        assertEquals("2026-03-30T01:30+01:00[Europe/London]", next("01:30", "2026-03-29T02:30:00+01:00[Europe/London]"));
        // 01:30 comes twice: only the first is given.
        assertEquals("2026-10-25T01:30+01:00[Europe/London]", next("01:30", "2026-10-24T12:00:00+01:00[Europe/London]"));
        assertEquals("2026-10-26T01:30Z[Europe/London]", next("01:30", "2026-10-25T01:30:00+01:00[Europe/London]"));
    }

    @Test
    public void isGivenLateByItsAlarmAndOnceMissedOnlyWhileStillWorthIt() {
        Instant due = Instant.parse("2026-12-30T18:00:00Z");
        // Not before: it was moved to later as an alarm was on its way, or is still to come.
        assertFalse(DailyTime.isToGive(due, due.minusMillis(1), true));
        assertFalse(DailyTime.isToGive(due, due.minusMillis(1), false));
        assertTrue(DailyTime.isToGive(due, due, true));
        assertTrue(DailyTime.isToGive(due, due.plusSeconds(300), false));
        assertTrue(DailyTime.isToGive(due, Instant.parse("2026-12-30T22:00:00Z"), false));
        assertFalse(DailyTime.isToGive(due, Instant.parse("2026-12-30T22:00:01Z"), false));
        assertTrue(DailyTime.isToGive(due, Instant.parse("2026-12-31T03:00:00Z"), true));
        assertFalse(DailyTime.isToGive(null, due, true));
    }

    @Test
    public void isNothingButATimeOfDay() {
        for (String other : new String[] { null, "", "6pm", "24:00", "18:60", "8:00", "18:00:00", " 18:00", "18:00\n" }) {
            assertThrows(other, IllegalArgumentException.class, () -> DailyTime.of(other));
        }
    }
}
