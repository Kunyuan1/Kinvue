package app.kinvue.caregiver;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZonedDateTime;
import java.util.regex.Pattern;

/** A time of day, on whatever clock the phone keeps (KV-43). */
record DailyTime(LocalTime time) {

    /** As the page's own time field gives it. */
    private static final Pattern AS_GIVEN = Pattern.compile("([01]\\d|2[0-3]):[0-5]\\d");

    /** How long after its time one that was missed is still worth giving: 18:00's, by 22:00. */
    private static final Duration WORTH_GIVING = Duration.ofHours(4);

    /**
     * Whether the one that was {@code due} is to be given now. Its own alarm gives it however late
     * Android was with that; anything else, as the phone starting, only while it is still worth it.
     */
    static boolean isToGive(Instant due, Instant now, boolean byItsAlarm) {
        if (due == null || now.isBefore(due)) return false;
        return byItsAlarm || !now.isAfter(due.plus(WORTH_GIVING));
    }

    static DailyTime of(String given) {
        if (given == null || !AS_GIVEN.matcher(given).matches()) {
            throw new IllegalArgumentException("not a time of day");
        }
        return new DailyTime(LocalTime.parse(given));
    }

    /**
     * The first one after {@code now}, and never {@code now} itself, or the one just given would be
     * given again. On the day the clocks go forward over it, it is as much later as they moved; on
     * the day they go back over it, it comes once.
     */
    ZonedDateTime after(ZonedDateTime now) {
        ZonedDateTime today = ZonedDateTime.of(now.toLocalDate(), time, now.getZone());
        return today.isAfter(now) ? today : ZonedDateTime.of(now.toLocalDate().plusDays(1), time, now.getZone());
    }
}
