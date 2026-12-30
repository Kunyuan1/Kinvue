package app.kinvue.caregiver;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.time.Instant;
import java.time.ZonedDateTime;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Once a day, at a time the caregiver chose, that it is time to look (KV-43). The phone's own
 * doing: nobody sends it, so nobody learns of it, and it cannot know what there is to see. It says
 * the same every day, since one that came only some days would have a meaning, and be waited for
 * as an alert is.
 *
 * <p>All but {@link #lookedAt} reads or writes what is kept, so it is asked on {@code Places.disk}.
 */
final class Reminder {

    /** What the alarm says to {@link ReminderReceiver}. */
    static final String NOW = "app.kinvue.caregiver.REMIND";
    private static final String AT = "reminder";
    /** When the next is to come, so that one the phone was off for is known to have been missed. */
    private static final String DUE = "reminder-due";
    private static final String CHANNEL = "daily";
    private static final int THE_ONE = 1;

    private final Context app;
    private final Kept own;
    private final AlarmManager alarms;
    private final NotificationManager notifications;
    /** The screens somebody is looking at, open: Android has two for a moment as it draws one anew. */
    private final Set<Object> looking = ConcurrentHashMap.newKeySet();

    Reminder(Context app, Kept own) {
        this.app = app;
        this.own = own;
        alarms = app.getSystemService(AlarmManager.class);
        notifications = app.getSystemService(NotificationManager.class);
    }

    /** The time it is set for, or null when it is off. */
    String at() throws IOException, GeneralSecurityException {
        return own.read(AT);
    }

    /** Whether Android would show it. The caregiver may have said no, to the app or to this. */
    boolean isAllowed() {
        NotificationChannel channel = notifications.getNotificationChannel(CHANNEL);
        boolean off = channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE;
        return notifications.areNotificationsEnabled() && !off;
    }

    void set(String at) throws IOException, GeneralSecurityException {
        DailyTime.of(at);
        own.write(AT, at);
        notifications.createNotificationChannel(
            new NotificationChannel(CHANNEL, app.getString(R.string.reminder_channel), NotificationManager.IMPORTANCE_DEFAULT)
        );
        arm();
    }

    void off() throws IOException {
        own.remove(AT);
        own.remove(DUE);
        alarms.cancel(alarm());
        notifications.cancel(THE_ONE);
    }

    /**
     * Has Android wake this for the next one. It keeps that through the app being closed, and not
     * through the phone being restarted or the app updated; and it keeps the moment, which is
     * another time of day once the zone or the clock is changed ({@link ReminderReceiver}).
     *
     * <p>From Android 12 an exact alarm is a permission for clocks and calendars, and this one may
     * come up to an hour late, and later while the phone saves battery. Before 12 that hour is not
     * promised, and one set a day ahead could come most of a day late; but there an exact one asks
     * for nothing (review of #350).
     *
     * <p>While Android would not show it, the phone is not woken for it. It is still set, for the
     * phone's settings may allow it without the app being opened.
     */
    void arm() throws IOException, GeneralSecurityException {
        String at = at();
        if (at == null) return;
        long next = DailyTime.of(at).after(ZonedDateTime.now()).toInstant().toEpochMilli();
        own.write(DUE, Long.toString(next));
        int how = isAllowed() ? AlarmManager.RTC_WAKEUP : AlarmManager.RTC;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) alarms.setExactAndAllowWhileIdle(how, next, alarm());
        else alarms.setAndAllowWhileIdle(how, next, alarm());
    }

    /**
     * Woken by its alarm, or by what may have lost it: gives the one that is due, if there is one,
     * and sets the next. That first, so one that could not be shown does not end the rest. Nothing
     * is due once it is off, or was moved to later as the alarm was on its way.
     */
    void woken(boolean byItsAlarm) throws IOException, GeneralSecurityException {
        String due = own.read(DUE);
        arm();
        Instant then = due == null ? null : Instant.ofEpochMilli(Long.parseLong(due));
        if (DailyTime.isToGive(then, Instant.now(), byItsAlarm)) show();
    }

    private void show() {
        if (!looking.isEmpty()) return;
        Intent open = new Intent(app, MainActivity.class)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        // No name, no count and no verdict: whoever is near the phone can read it (T6).
        notifications.notify(
            THE_ONE,
            new Notification.Builder(app, CHANNEL)
                .setSmallIcon(R.drawable.ic_reminder)
                .setContentTitle(app.getString(R.string.reminder_title))
                .setContentText(app.getString(R.string.reminder_text))
                .setCategory(Notification.CATEGORY_REMINDER)
                .setContentIntent(PendingIntent.getActivity(app, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setAutoCancel(true)
                .build()
        );
        // Opened between the two.
        if (!looking.isEmpty()) notifications.cancel(THE_ONE);
    }

    /**
     * Whether somebody has the app open at {@code screen}, which is all the reminder is for: one
     * there is goes, and one that comes meanwhile is not shown (review of #350).
     */
    void lookedAt(Object screen, boolean open) {
        if (!open) {
            looking.remove(screen);
            return;
        }
        looking.add(screen);
        notifications.cancel(THE_ONE);
    }

    private PendingIntent alarm() {
        Intent now = new Intent(app, ReminderReceiver.class).setAction(NOW);
        return PendingIntent.getBroadcast(app, 0, now, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
