package app.kinvue.caregiver;

import android.app.Application;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;

/**
 * What there is one of for as long as the app runs, and not for each screen (review of #328): the
 * lock, what hears the phone's screen go dark, and the places things are kept. Android makes this
 * before any screen, and once. It closes a screen it wants the memory of and leaves the rest
 * running, so a lock that a screen had to close could be left open.
 */
public final class CaregiverApp extends Application {

    final AppLock lock = new AppLock(60_000);
    private Places places;

    @Override
    public void onCreate() {
        super.onCreate();
        // Left out of every backup by Android itself, and out of reach of the page's own requests:
        // Capacitor serves it the ordinary folders at an address, whether or not this is locked.
        places = new Places(getNoBackupFilesDir(), new PhoneKey("kinvue.secrets"), new PhoneDisk());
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

    static CaregiverApp of(Context any) {
        return (CaregiverApp) any.getApplicationContext();
    }
}
