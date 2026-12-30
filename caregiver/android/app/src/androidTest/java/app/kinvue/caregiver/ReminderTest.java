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

    /** As its alarm does. */
    private static void goOff() {
        Phone.app().sendBroadcast(new Intent(Phone.app(), ReminderReceiver.class).setAction(Reminder.NOW));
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
        goOff();
        Phone.until("it is shown", () -> notice() != null);
        Notification notice = notice();
        assertEquals("Time to look at the check-ins", notice.extras.getString(Notification.EXTRA_TITLE));
        assertEquals("Your daily reminder. It comes every day, new check-in or not.", notice.extras.getString(Notification.EXTRA_TEXT));
        assertNotNull(notice.contentIntent);
        assertTrue("tomorrow’s is set", isArmed());
        reminder.seen();
        Phone.until("it is gone", () -> notice() == null);
    }

    @Test
    public void saysNothingOnceItIsOff() throws Exception {
        set("03:07");
        off();
        goOff();
        // Heard after it, so it has been dealt with.
        SystemClock.sleep(2_000);
        kept(() -> null);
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
