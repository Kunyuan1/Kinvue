package app.kinvue.caregiver;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * What Android wakes for the daily reminder (KV-43): its alarm, and whatever loses the alarm or
 * moves the time it stands for, which are a restart, an update, and the clock or its zone being
 * changed. Not open to other apps.
 */
public final class ReminderReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        CaregiverApp app = CaregiverApp.of(context);
        PendingResult done = goAsync();
        app.places().disk.execute(() -> {
            try {
                app.reminder().woken(Reminder.NOW.equals(intent.getAction()));
            } catch (Exception e) {
                Log.w("Kinvue", "the daily reminder could not be given or set again", e);
            } finally {
                done.finish();
            }
        });
    }
}
