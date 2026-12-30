package app.kinvue.caregiver;

import java.time.LocalTime;
import java.time.ZonedDateTime;
import java.util.regex.Pattern;

/** A time of day, on whatever clock the phone keeps (KV-43). */
record DailyTime(LocalTime time) {

    /** As the page's own time field gives it. */
    private static final Pattern AS_GIVEN = Pattern.compile("([01]\\d|2[0-3]):[0-5]\\d");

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
