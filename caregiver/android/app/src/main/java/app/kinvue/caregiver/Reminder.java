package app.kinvue.caregiver;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.time.ZonedDateTime;

/**
 * Once a day, at a time the caregiver chose, that it is time to look (KV-43). The phone's own
 * doing: nobody sends it, so nobody learns of it, and it cannot know what there is to see. It says
 * the same every day, since one that came only some days would have a meaning, and be waited for
 * as an alert is.
 *
 * <p>All but {@link #seen} reads or writes what is kept, so it is asked on {@code Places.disk}.
 */
final class Reminder {

    /** What the alarm says to {@link ReminderReceiver}. */
    static final String NOW = "app.kinvue.caregiver.REMIND";
    private static final String AT = "reminder";
    private static final String CHANNEL = "daily";
    private static final int THE_ONE = 1;

    private final Context app;
    private final Kept own;
    private final AlarmManager alarms;
    private final NotificationManager notifications;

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
        alarms.cancel(alarm());
        seen();
    }

    /**
     * Has Android wake this for the next one. It keeps that through the app being closed, and not
     * through the phone being restarted, the app updated or its clock changed ({@link
     * ReminderReceiver}). An exact alarm is a permission for clocks and calendars: this one Android
     * may give up to an hour late, and later while it saves battery.
     */
    void arm() throws IOException, GeneralSecurityException {
        String at = at();
        if (at == null) return;
        long next = DailyTime.of(at).after(ZonedDateTime.now()).toInstant().toEpochMilli();
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, alarm());
    }

    /** Shows it, unless it was turned off as the alarm was on its way. */
    void show() throws IOException, GeneralSecurityException {
        if (at() == null) return;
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
    }

    /** The app is open, which is all it was for. */
    void seen() {
        notifications.cancel(THE_ONE);
    }

    private PendingIntent alarm() {
        Intent now = new Intent(app, ReminderReceiver.class).setAction(NOW);
        return PendingIntent.getBroadcast(app, 0, now, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
