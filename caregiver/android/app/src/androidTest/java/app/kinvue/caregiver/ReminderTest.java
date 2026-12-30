package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Intent;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.util.concurrent.Callable;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** The daily reminder, on Android's own alarms and notifications (KV-43). */
public class ReminderTest {

    /** One still to come, as Android lists it: it lists those gone off or cancelled too, without this. */
    private static final Pattern ARMED = Pattern.compile("Alarm\\{[^}]*\\}\\s+tag=\\S*" + Pattern.quote(Reminder.NOW));

    private final Reminder reminder = Phone.app().reminder();
    private final NotificationManager shown = Phone.app().getSystemService(NotificationManager.class);

    /** In turn with everything else kept, as the app asks it. */
    private static <T> T kept(Callable<T> work) throws Exception {
        return Phone.app().places().disk.submit(work).get();
    }

    private void off() throws Exception {
        kept(() -> {
            reminder.off();
            return null;
        });
    }

    private void set(String at) throws Exception {
        kept(() -> {
            reminder.set(at);
            return null;
        });
    }

    private Notification notice() {
        StatusBarNotification[] all = shown.getActiveNotifications();
        return all.length == 0 ? null : all[0].getNotification();
    }

    private static boolean isArmed() throws Exception {
        return ARMED.matcher(Phone.shell("dumpsys alarm")).find();
    }

    /** As its alarm does, or with another action as a restart does, which only Android can say. */
    private static void wake(String action) {
        Phone.app().sendBroadcast(new Intent(Phone.app(), ReminderReceiver.class).setAction(action));
    }

    /** Has the one that is set have been due already. */
    private static void wasDue(long minutesAgo) throws Exception {
        long due = System.currentTimeMillis() - minutesAgo * 60_000;
        kept(() -> {
            Phone.app().places().own.write("reminder-due", Long.toString(due));
            return null;
        });
    }

    /** Until a broadcast sent has been dealt with, which nothing says. */
    private static void dealtWith() throws Exception {
        SystemClock.sleep(2_000);
        kept(() -> null);
    }

    @Before
    public void allowIt() throws Exception {
        // Before 13 an app may, unless it is told not to.
        if (Build.VERSION.SDK_INT >= 33) Phone.shell("pm grant app.kinvue.caregiver android.permission.POST_NOTIFICATIONS");
        off();
        Phone.until("it may be shown", reminder::isAllowed);
    }

    @After
    public void turnItOff() throws Exception {
        off();
        reminder.lookedAt(this, false);
    }

    @Test
    public void isSetUntilItIsTurnedOff() throws Exception {
        assertNull(kept(reminder::at));
        assertFalse(isArmed());
        set("03:07");
        assertEquals("03:07", kept(reminder::at));
        assertTrue(isArmed());
        off();
        assertNull(kept(reminder::at));
        assertFalse(isArmed());
    }

    @Test
    public void saysTheSameWhateverThereIsAndGoesOnceTheAppIsOpened() throws Exception {
        set("03:07");
        wasDue(300);
        wake(Reminder.NOW);
        Phone.until("it is shown", () -> notice() != null);
        Notification notice = notice();
        assertEquals("Time to look at the check-ins", notice.extras.getString(Notification.EXTRA_TITLE));
        assertEquals("Your daily reminder. It comes every day, new check-in or not.", notice.extras.getString(Notification.EXTRA_TEXT));
        assertNotNull(notice.contentIntent);
        assertTrue("tomorrow’s is set", isArmed());
        reminder.lookedAt(this, true);
        Phone.until("it is gone", () -> notice() == null);
    }

    @Test
    public void isNotShownToSomebodyWithTheAppOpen() throws Exception {
        set("03:07");
        wasDue(1);
        reminder.lookedAt(this, true);
        wake(Reminder.NOW);
        dealtWith();
        assertNull(notice());
        // And that one is over: it does not come once they have gone.
        reminder.lookedAt(this, false);
        wake(Reminder.NOW);
        dealtWith();
        assertNull(notice());
    }

    /** The same by the app's own screen, which has to say so (review of #350). */
    @Test
    public void goesAsTheAppIsUnlockedAndDoesNotComeWhileItIsOpen() throws Exception {
        Phone.setPin();
        try {
            Phone.asleep();
            Phone.awake();
            set("03:07");
            wasDue(1);
            wake(Reminder.NOW);
            Phone.until("it is shown", () -> notice() != null);
            Phone.openTheApp();
            Phone.unlock();
            Phone.until("it is gone", () -> notice() == null);
            wasDue(1);
            wake(Reminder.NOW);
            dealtWith();
            assertNull(notice());
        } finally {
            if (Phone.isAsking()) Phone.refuse();
            Phone.closeTheApp();
            Phone.clearPin();
        }
    }

    @Test
    public void isMadeUpForAfterARestartWhileStillWorthIt() throws Exception {
        set("03:07");
        wasDue(300);
        wake("as a restart");
        dealtWith();
        assertNull("five hours late", notice());
        wasDue(5);
        wake("as a restart");
        Phone.until("it is shown", () -> notice() != null);
        assertTrue("tomorrow’s is set", isArmed());
    }

    /** Before 12 Android gives a day's alarm most of a day late, unless it is told not to. */
    @Test
    public void isNeverAllowedMoreThanAnHourLate() throws Exception {
        set(LocalTime.now().plusHours(12).format(DateTimeFormatter.ofPattern("HH:mm")));
        String all = Phone.shell("dumpsys alarm");
        Matcher armed = ARMED.matcher(all);
        assertTrue(armed.find());
        String it = all.substring(armed.start(), Math.min(all.length(), armed.end() + 500));
        Matcher window = Pattern.compile("window=(\\S+)").matcher(it);
        assertTrue(it, window.find());
        // As Android writes a length of time: 0, or +1h0m0s0ms.
        assertTrue(it, window.group(1).matches("0|\\+1h0m0s0ms|\\+\\d+(m|s|ms)\\S*"));
    }

    @Test
    public void saysNothingOnceItIsOff() throws Exception {
        set("03:07");
        off();
        wake(Reminder.NOW);
        dealtWith();
        assertNull(notice());
        assertFalse(isArmed());
    }

    /** The one that waits: Android may give an alarm a minute off most of another minute late. */
    @Test
    public void comesByItself() throws Exception {
        set(LocalTime.now().plusMinutes(1).format(DateTimeFormatter.ofPattern("HH:mm")));
        long end = SystemClock.elapsedRealtime() + 180_000;
        while (notice() == null) {
            assertTrue("it never came: " + Phone.went(), SystemClock.elapsedRealtime() < end);
            SystemClock.sleep(1_000);
        }
        assertTrue("tomorrow’s is set", isArmed());
    }
}
