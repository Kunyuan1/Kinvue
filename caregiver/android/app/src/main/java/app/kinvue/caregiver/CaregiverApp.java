package app.kinvue.caregiver;

import android.app.Application;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.util.Log;

/**
 * What there is one of for as long as the app runs, and not for each screen (review of #328): the
 * lock, what hears the phone's screen go dark, the places things are kept, and the reminder. Android makes this
 * before any screen, and once. It closes a screen it wants the memory of and leaves the rest
 * running, so a lock that a screen had to close could be left open.
 */
public final class CaregiverApp extends Application {

    final AppLock lock = new AppLock(60_000);
    private Places places;
    private Reminder reminder;

    @Override
    public void onCreate() {
        super.onCreate();
        // Left out of every backup by Android itself, and out of reach of the page's own requests:
        // Capacitor serves it the ordinary folders at an address, whether or not this is locked.
        places = new Places(getNoBackupFilesDir(), new PhoneKey("kinvue.secrets"), new PhoneDisk());
        reminder = new Reminder(this, places.own);
        // Again each time the app starts: Android drops the alarms of one it was told to stop.
        places.disk.execute(() -> {
            try {
                reminder.arm();
            } catch (Exception e) {
                Log.w("Kinvue", "the daily reminder could not be set again", e);
            }
        });
        // Sent by Android alone. The screen held dark against an ear, in a call, is not this.
        registerReceiver(
            new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    lock.lock();
                }
            },
            new IntentFilter(Intent.ACTION_SCREEN_OFF)
        );
    }

    Places places() {
        return places;
    }

    Reminder reminder() {
        return reminder;
    }

    static CaregiverApp of(Context any) {
        return (CaregiverApp) any.getApplicationContext();
    }
}
